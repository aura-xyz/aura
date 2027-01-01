use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::api::Router;
use crate::tools;
use super::context::{
    compress, estimate_request, estimate_tokens, local_trim, recover_after_overflow, tools_tokens,
    UsageAnchor, COMPRESSION_THRESHOLD, OUTPUT_RESERVE_TOKENS,
};
use super::keepawake::KeepAwake;
use super::mode::{allowed_tool_names, AppMode, Mode};
use super::parser::{Event, Finish, Parser};
use super::prompt::{
    build_compact_system_prompt_with_context, build_system_prompt_with_context,
    build_work_system_prompt_with_context, is_small_model, todo_update_brief,
};
use super::skill::{self, SkillManifest};
use super::todo;
use super::{Todo, TodoStatus};

/// 事件出口（v0.10.0）：把事件发送与 Tauri 运行时解耦。
///
/// 生产由 [`AppHandle`] 实现；测试可用无操作实现驱动真实 `run_turn` 链路。
pub trait EventSink: Send + Sync {
    fn emit_event(&self, event: &str, payload: Value);
}

impl<R: tauri::Runtime> EventSink for AppHandle<R> {
    fn emit_event(&self, event: &str, payload: Value) {
        let _ = self.emit(event, payload);
    }
}

pub const EV_CHUNK: &str = "agent:chunk";
/// 思考过程（v0.10.0）：独立于正文流，前端渲染为可折叠思考块。
pub const EV_THINKING: &str = "agent:thinking";
pub const EV_ACTION: &str = "agent:action";
pub const EV_NOTICE: &str = "agent:notice";
/// 极简等待状态（本地模型首字前显示，非历史块，拿到首个数据即清除）。
pub const EV_WAITING: &str = "agent:waiting";
/// 运行时上下文窗口（本地 /props 探测后同步给前端水位/压缩口径）。
pub const EV_CONTEXT: &str = "agent:context";
pub const EV_ERROR: &str = "agent:error";
pub const EV_DONE: &str = "agent:done";
/// 本轮真实 token 用量与 LLM 耗时；在 done 之前发出。
pub const EV_USAGE: &str = "agent:usage";
/// 规划模式产出的任务清单。载荷为清洗后的 Todo 数组。
pub const EV_TODO_PLAN: &str = "agent:todo_plan";
/// 单个步骤的状态推进。载荷为 `{id, status}`。
pub const EV_TODO_UPDATE: &str = "agent:todo_update";

/// 单轮对话允许的最大工具轮次。
///
/// v0.3.0 之前是 50，但写入任务一次完整闭环（读文件 → 改 → 编译 → 读报错
/// → 再改 → 再编译…）轻易打满，表现为「模型被迫中止」。按每轮一次工具
/// 调用估算，100 轮足以覆盖绝大多数真实任务。
const MAX_TOOL_ROUNDS: usize = 100;
const MAX_PARSE_RETRIES: u32 = 3;
const MAX_PARSE_RETRIES_SMALL: u32 = 1;

/// 流空闲上限：连续多久收不到任何数据就判定上游失联。
///
/// 之前 `select!` 只有「拿到数据」与「用户手动中断」两条出路，
/// 而 SSE 在无数据时永久 `Pending`（见 `sse.rs`）。只要连接建好后模型
/// 停顿一下，`stream.next()` 就永不返回，界面零输出地挂住，
/// 只能靠用户手动中断——这是 v0.4.4 修复的核心问题。
///
/// 90 秒的取值依据：本地 7B 级模型单次推理偶尔可达 30~60 秒，
/// 再叠加首 token 延迟，90 秒仍属异常；真正的死连接通常在
/// TCP 层很快就会断开，不会占用这么久。
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(90);

/// 单轮内最多接受多少个工具调用（v0.5.3）。
///
/// 模型一轮给出多个 `<tool>` 是现在推荐的写法（它们会**依次**执行，
/// 存在前后依赖也能放在同一轮），但仍需设上限兜底：一次甩出几十个调用
/// 会让节流计数失去意义，并把大量结果一次性塞进历史挤占上下文。
/// 超出上限的调用会被丢弃，模型看到结果数少于自己发出的调用数时会自行分批。
const MAX_TOOLS_PER_TURN: usize = 8;

/// 连续调用节流键：工具名 + 作用目标。
///
/// 仅按工具名计数会误伤合法的批量修改——例如连续 10 次改同一个文件，
/// 按名字计数会在第 6 次被无端拦截。加上目标后，「改 A 文件」与
/// 「改 B 文件」互不干扰，而对同一文件反复死循环仍会被拦。
fn throttle_key(name: &str, args: &Value) -> String {
    let target = tool_target(name, args);
    if target.is_empty() {
        format!("{}|*", name)
    } else {
        format!("{}|{}", name, target)
    }
}

/// 从调用参数里提取一个短且可读的作用目标，用于节流键与回填标签。
///
/// `path` 是主要来源（改动不同文件本就该放行）；没有 path 的工具
/// 退化到各自的主参数（命令、检索词、技能名）。目标同样参与节流键——
/// 换一个目标就是换一把钥匙，对同一目标反复死循环仍会被拦。
///
/// v0.6.0：load_skill 取 `name`。否则一轮里加载第 6 个技能会被
/// `load_skill|*` 的通配计数误判成死循环，而换技能本是正常操作。
fn tool_target(name: &str, args: &Value) -> String {
    if name.starts_with("load_skill") {
        // 同一技能的不同附属文件是不同目标；只取 name 会让「读第 4 个参考文件」
        // 被当成对同一目标的死循环。
        let skill = args
            .get("name")
            .and_then(|v| v.as_str())
            .map(|n| n.trim().chars().take(40).collect::<String>())
            .unwrap_or_default();
        let file = args
            .get("file")
            .and_then(|v| v.as_str())
            .map(|f| f.trim().chars().take(60).collect::<String>())
            .unwrap_or_default();
        return if file.is_empty() {
            skill
        } else {
            format!("{skill}:{file}")
        };
    }
    args.get("path")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(60).collect())
        .unwrap_or_else(|| {
            if name.starts_with("run_script") {
                args.get("command")
                    .and_then(|v| v.as_str())
                    .map(|c| {
                        c.lines()
                            .next()
                            .unwrap_or("")
                            .trim()
                            .chars()
                            .take(40)
                            .collect()
                    })
                    .unwrap_or_default()
            } else {
                args.get("query")
                    .and_then(|v| v.as_str())
                    .map(|q| q.chars().take(40).collect())
                    .unwrap_or_default()
            }
        })
}

/// 生成一条带标识的 `<tool_result>`。
///
/// **必须带 `name`**：一轮里可能同时回填多个结果，模型要能分辨
/// 哪个结果对应哪个调用——否则某个失败时它会重试整批。
/// 即便一轮只有一个工具，这个标识同样有用：失败信息能明确指向具体调用。
fn tool_result_tag(name: &str, args: &Value, body: &str) -> String {
    let target = tool_target(name, args);
    if target.is_empty() {
        format!("<tool_result name=\"{}\">{}</tool_result>", name, body)
    } else {
        format!(
            "<tool_result name=\"{}\" target=\"{}\">{}</tool_result>",
            name,
            target.replace('"', "'"),
            body
        )
    }
}

/// 已通过解析/权限/节流检查、等待与同批其他只读工具并发的调用。
struct PendingRead {
    name: String,
    args: Value,
}

/// 工具执行完成后统一写时间线、发 UI 事件并生成回填正文。
///
/// 串行路径与只读并行批共用，保证两条路径的 observable 行为一致。
fn record_tool_outcome(
    ctx: &TurnContext<'_>,
    tl_seq: &mut i64,
    rounds: usize,
    name: &str,
    args: &Value,
    exec: Result<tools::ToolOutput, tools::ToolFail>,
    tool_ms: i64,
) -> String {
    match exec {
        Ok(out) => {
            // 工具返回完整文本；回填前统一治理：超过行/字节阈值时保留头尾、
            // 完整内容落盘到应用目录，并把可读路径写进 marker。
            let governed = crate::agent::tool_result::govern_tool_output(
                name,
                &out.result,
                &crate::agent::tool_result::default_output_dir(),
            );
            record_timeline(
                ctx,
                *tl_seq,
                rounds as i64,
                crate::timeline::EntryKind::Tool,
                out.label.clone(),
                Some(format!(
                    "参数：{}\n结果：{}",
                    truncate_tail(&args.to_string(), 400),
                    truncate_tail(&governed, 600)
                )),
                true,
                Some(tool_ms),
            );
            *tl_seq += 1;
            // Exec 类工具的结果是命令输出，交给前端折叠展示
            let detail = if name.starts_with("run_script") {
                Some(governed.clone())
            } else {
                None
            };
            emit_action_detail(
                ctx.app,
                ctx.session_id,
                name,
                &out.label,
                true,
                detail,
                Some(tool_ms),
                out.diff.clone(),
            );
            governed
        }
        Err(fail) => {
            record_timeline(
                ctx,
                *tl_seq,
                rounds as i64,
                crate::timeline::EntryKind::Tool,
                fail.label.clone(),
                Some(format!(
                    "参数：{}\n错误：{}",
                    truncate_tail(&args.to_string(), 400),
                    fail.error
                )),
                false,
                Some(tool_ms),
            );
            *tl_seq += 1;
            emit_action_detail(
                ctx.app,
                ctx.session_id,
                name,
                &fail.label,
                false,
                Some(fail.error.clone()),
                Some(tool_ms),
                None,
            );
            format!("Error: {}", fail.error)
        }
    }
}

/// 按原调用顺序并发执行已准备好的只读调用（并发上限见
/// [`super::tool_batch::MAX_READONLY_PARALLEL`]），结果与事件顺序严格不变。
async fn flush_parallel_reads(
    ctx: &TurnContext<'_>,
    pending: &mut Vec<PendingRead>,
    rounds: usize,
    tl_seq: &mut i64,
    results: &mut Vec<String>,
) {
    if pending.is_empty() {
        return;
    }
    let items = std::mem::take(pending);
    let scope = ctx.scope.clone();
    let mut futures = Vec::with_capacity(items.len());
    for item in items {
        let scope = scope.clone();
        futures.push(async move {
            let started = Instant::now();
            let result = tools::execute(scope, item.name.clone(), item.args.clone()).await;
            let elapsed = started.elapsed().as_millis() as i64;
            (item, result, elapsed)
        });
    }
    let finished = crate::agent::tool_batch::run_bounded_in_order(
        futures,
        crate::agent::tool_batch::MAX_READONLY_PARALLEL,
    )
    .await;
    for (item, result, tool_ms) in finished {
        let body = record_tool_outcome(
            ctx,
            tl_seq,
            rounds,
            &item.name,
            &item.args,
            result,
            tool_ms,
        );
        results.push(tool_result_tag(&item.name, &item.args, &body));
    }
}

/// 工具拒绝计数：按工具名独立统计。
///
/// 此前只用一个全局 `parse_failures`，且每次工具成功放行就清零。
/// 于是模型陷入「write_file 被拒 → read_file 成功 → write_file 被拒」
/// 的交替时，计数永远到不了阈值，唯一刹车变成 `MAX_TOOL_ROUNDS=100`
/// ——本地模型每轮数秒，单轮可能跑几分钟，用户只看到界面一直不响应。
///
/// 改为按工具名分别计数：同一个被拒工具累计到上限即终止，
/// 而「换个工具试试」不会被误伤。
#[derive(Default)]
struct RejectCounter {
    counts: std::collections::HashMap<String, u32>,
}

impl RejectCounter {
    /// 记录一次拒绝，返回是否已超过阈值。
    fn record(&mut self, tool: &str, limit: u32) -> bool {
        let c = self.counts.entry(tool.to_string()).or_insert(0);
        *c += 1;
        *c > limit
    }

    fn total(&self) -> u32 {
        self.counts.values().sum()
    }

    /// 清零某个工具的计数（该工具被成功执行后调用）。
    fn reset(&mut self, tool: &str) {
        self.counts.remove(tool);
    }
}

pub struct TurnContext<'a> {
    pub app: &'a dyn EventSink,
    pub router: &'a Router,
    pub workspace: &'a Path,
    /// 工具访问域（v0.6.2）。
    ///
    /// 比 `workspace` 多一层：用户授权的额外目录（路径白名单）也在内。
    /// 路径判定统一走 [`crate::tools::AccessScope::allows`]。
    pub scope: &'a crate::tools::AccessScope,
    pub global_rules: &'a str,
    pub history: &'a mut Vec<Value>,
    pub model_idx: &'a mut usize,
    /// 最近一次带 usage 的响应锚点（实测 token，用于请求体量估算与压缩触发）。
    pub usage_anchor: &'a mut Option<UsageAnchor>,
    pub session_id: &'a str,
    pub cancelled: &'a AtomicBool,
    /// 本轮会话模式，决定可用工具与 prompt 形态。默认 Chat 以兼容既有调用方。
    pub mode: Mode,
    /// 本轮应用模式（Aura Code / Aura Work，v0.9.0）。Work 进一步收窄到办公白名单。
    pub app_mode: AppMode,
    /// `/goal` 设定的长期目标，每轮重建 system prompt 时注入。
    pub goal: &'a str,
    /// 当前任务清单的运行时副本。
    ///
    /// 用 `&mut` 是关键：runner 每轮工具调用后都会重建 system prompt，
    /// 清单在此原地更新后，下一轮自动带上最新进度，无需额外同步机制。
    pub todos: &'a mut Vec<Todo>,
    /// 落盘任务清单的回调。
    ///
    /// runner 不持有数据库连接，由 `commands.rs` 注入闭包，
    /// 这样存储细节不会渗进 agent 层，也便于测试时替换。
    pub persist_todos: Option<&'a (dyn Fn(Vec<Todo>) + Send + Sync)>,
    /// 落盘时间线记录的回调（v0.6.2）。
    ///
    /// 与 `persist_todos` 同一思路：runner 不持有数据库连接，
    /// 由 `commands.rs` 注入闭包，存储细节不渗进 agent 层。
    pub persist_timeline: Option<&'a (dyn Fn(crate::timeline::TimelineEntry) + Send + Sync)>,
    /// 用户授权的额外目录（路径白名单，v0.6.2）。
    ///
    /// 展示用的绝对路径（正斜杠），会写进 system prompt 的「可访问路径」一节。
    /// 没有它模型不知道这些目录存在，白名单等于没开。
    pub extra_paths: &'a [String],
    /// 被用户禁用的技能名（v0.6.1）。
    ///
    /// 与 `persist_todos` 同一思路：库里查好传进来，agent 层不碰数据库。
    /// 命中者既不进 L1 索引，也不会被登记为激活技能。
    pub disabled_skills: &'a [String],
    /// 命令审批管理器（v0.8.0 C40）。`None` 表示不启用审批（测试与
    /// 无界面调用方的兼容路径）——此时按旧行为：命中即拒。
    pub approvals: Option<&'a crate::agent::approval::ApprovalManager>,
    /// 本轮生效的审批策略。默认 dangerous，由会话或全局设置决定。
    pub approval_policy: crate::agent::approval::Policy,
}

enum Next {
    Tool(String, Value),
    Reject(String),
}

/// 写一条时间线记录（无回调时静默跳过）。
///
/// 序号由调用方维护（`seq` 参数）——必须严格递增，否则主键会撞。
fn record_timeline(
    ctx: &TurnContext<'_>,
    seq: i64,
    turn: i64,
    kind: crate::timeline::EntryKind,
    title: impl Into<String>,
    detail: Option<String>,
    ok: bool,
    duration_ms: Option<i64>,
) {
    let Some(persist) = ctx.persist_timeline else {
        return;
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut entry = crate::timeline::TimelineEntry::new(
        ctx.session_id,
        seq,
        now,
        turn,
        kind,
        title,
    );
    if let Some(d) = detail {
        entry = entry.with_detail(d);
    }
    if !ok {
        entry = entry.failed();
    }
    if let Some(ms) = duration_ms {
        entry = entry.with_duration(ms);
    }
    persist(entry);
}

/// 单个事件允许携带的最大文本量（v0.8.1 P07）。
///
/// 工具层的 `MAX_OUTPUT` 已经截过一轮，这里是 **emit 前的最后一道闸门**：
/// 上游哪天换了输出策略，也不会把一个几十 MB 的 stdout 直接塞进 IPC。
const MAX_EVENT_TEXT_CHARS: usize = 32 * 1024;
/// detail / diff 单侧字段的上限，比通用事件更紧。
const MAX_EVENT_DETAIL_CHARS: usize = 8000;
/// 流式正文累积到这个长度就立刻发，或由定时分支按时间发。
const BATCH_MAX_CHARS: usize = 256;
/// 聚合窗口：24ms 与前端 rAF 帧节流错开，避免双端同时按同一个节拍碎发。
const BATCH_FLUSH_INTERVAL: Duration = Duration::from_millis(24);

fn emit_text(app: &dyn EventSink, session_id: &str, event: &str, text: &str) {
    // 正文 chunk 绝不截断——丢一个字就是内容错误；其余事件统一兜底。
    let payload = if event == EV_CHUNK {
        text.to_string()
    } else {
        head_tail_truncate(text, MAX_EVENT_TEXT_CHARS)
    };
    let _ = app.emit_event(event, json!({ "session_id": session_id, "text": payload }));
}

/// 头尾保留式截断。错误输出的关键信息常在最后几行（堆栈、退出码），
/// 只留开头会把真正的原因丢掉；按 char 处理，中文不会被切出半个字。
fn head_tail_truncate(text: &str, limit: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= limit {
        return text.to_string();
    }
    let head = limit / 4;
    let tail = limit - head;
    let mut out: String = chars[..head].iter().collect();
    out.push_str(&format!("\n…（省略 {} 字符）…\n", chars.len() - head - tail));
    out.extend(chars[chars.len() - tail..].iter());
    out
}

fn truncate_event_detail(text: &str) -> String {
    head_tail_truncate(text, MAX_EVENT_DETAIL_CHARS)
}

/// 流式正文聚合器（v0.8.1 P07）。
///
/// 逐 token emit 会让 IPC 次数与输出长度成正比；这里把相邻正文攒到
/// 256 字符或 24ms 再发一次。**顺序是硬约束**：任何非正文事件落地前
/// 必须先 flush，否则正文会排到工具卡片 / 清单更新之后。
struct ChunkBatcher {
    buf: String,
    chars: usize,
}

impl ChunkBatcher {
    fn new() -> Self {
        Self { buf: String::new(), chars: 0 }
    }

    /// 累积一段正文；返回 true 表示达到阈值，调用方应立即 flush。
    fn push(&mut self, text: &str) -> bool {
        self.chars += text.chars().count();
        self.buf.push_str(text);
        self.chars >= BATCH_MAX_CHARS
    }

    /// 取出并清空。与 AppHandle 解耦，便于单测聚合逻辑。
    fn take(&mut self) -> Option<String> {
        if self.buf.is_empty() {
            return None;
        }
        self.chars = 0;
        Some(std::mem::take(&mut self.buf))
    }

    fn flush(&mut self, app: &dyn EventSink, session_id: &str) {
        if let Some(text) = self.take() {
            emit_text(app, session_id, EV_CHUNK, &text);
        }
    }
}

/// 命令首行：审批卡的空间有限，长命令只显示开头，全文另给字段。
fn first_line(text: &str) -> String {
    let line = text.lines().next().unwrap_or("").trim();
    if line.chars().count() > 120 {
        format!("{}…", line.chars().take(120).collect::<String>())
    } else {
        line.to_string()
    }
}

/// 命令审批闸门（v0.8.0 C40）。
///
/// 返回 `Some(回填文案)` 表示**不许执行**，`None` 表示放行。
///
/// 只有 `run_script` 需要审批：其他工具的作用范围已经被 `ensure_allowed`
/// 锁在授权目录里，而命令能做的事没有边界。
/// MCP 工具是否需要逐次确认（v0.8.1 M2-09）。
///
/// 抽成纯函数是为了把「信任放宽」与「本会话已记住」两条免问路径钉在单测里；
/// 规则表硬拒不在这里，调用方在它之前执行，因此免问永远不会绕过硬拒。
fn should_ask_mcp(trusted: bool, remembered: bool) -> bool {
    !trusted && !remembered
}

async fn approval_gate(
    ctx: &TurnContext<'_>,
    name: &str,
    args: &Value,
) -> Option<String> {
    use crate::agent::approval::{decide, Gate, APPROVAL_TIMEOUT, EV_APPROVAL};

    // 需要审批的三类：
    // 1. Work 模式下的 write_file（v0.9.0：办公形态写/改文件一律确认）；
    // 2. 内置 `run_script`（按审批策略与命令规则）；
    // 3. MCP 工具（默认询问，用户可在会话内按服务器「记住」或显式放宽信任）。
    let work_write = ctx.app_mode == AppMode::Work && name == "write_file";
    let plugin = crate::tools::plugin_tools::find_entry(name);
    let plugin_write = plugin.as_ref().is_some_and(|e| {
        e.kind == crate::tools::registry::ToolKind::Write && e.requires_approval
    });
    if plugin.is_some() && !plugin_write {
        // 只读插件工具不触碰写入，直接放行
        return None;
    }
    let mcp = crate::tools::registry::mcp_entry(name);
    let command = if work_write {
        format!(
            "write_file {}",
            args.get("path").and_then(|v| v.as_str()).unwrap_or("").trim()
        )
    } else if plugin_write {
        format!("{name} {}", summarize_args(args))
    } else if mcp.is_some() {
        format!("{name} {}", summarize_args(args))
    } else if name == "run_script" {
        args.get("command").and_then(|v| v.as_str())?.trim().to_string()
    } else {
        return None;
    };
    if command.trim().is_empty() {
        return None;
    }
    let mgr = ctx.approvals?;

    let ask = if work_write {
        // Work 写入不套用 run_script 的硬拒规则，但每次都要用户确认，不提供「记住」。
        Some((
            "work_write".to_string(),
            "work_write".to_string(),
            "Aura Work 将写入工作区文件，请确认".to_string(),
        ))
    } else if plugin_write {
        // 插件写类工具同样逐次确认，不提供「记住」
        Some((
            format!("plugin_tool_{name}"),
            "plugin_tool_write".to_string(),
            "插件工具将写入工作区文件，请确认".to_string(),
        ))
    } else {
        // 规则硬拒对 run_script 与 MCP 都生效（MCP 参数里出现危险特征同样拦）。
        let decision = decide(ctx.approval_policy, &command);
        if let Gate::Reject { reason } = &decision {
            crate::security::log_simple(
                crate::security::Kind::BlockedCommand,
                ctx.session_id,
                &command,
                reason,
                "",
            );
            return Some(format!(
                "操作被安全策略拦截（{reason}）：{command}\n\
                 如确需执行，请调整参数以避开该模式。"
            ));
        }

        // 是否需要询问：MCP 工具最高档（记住或显式信任即免问）；run_script 按策略。
        // 注意「免问」不等于放行：规则表硬拒已在上面执行，工作区限定由
        // tool_permitted / 注册表同步负责，这里只影响弹不弹确认框。
        if let Some(entry) = &mcp {
            let key = format!("mcp_server_{}", entry.server_name);
            if should_ask_mcp(entry.trusted, mgr.is_remembered(ctx.session_id, &key)) {
                Some((
                    key,
                    "mcp_tool_call".to_string(),
                    "MCP 工具调用需确认".to_string(),
                ))
            } else {
                None
            }
        } else {
            match decision {
                Gate::Ask { key, rule_id, reason } => Some((key, rule_id, reason)),
                _ => None,
            }
        }
    };
    let Some((key, rule_id, reason)) = ask else {
        return None;
    };

    let id = crate::agent::approval::next_request_id();
    let rx = mgr.register(&id, ctx.session_id);
    let _ = ctx.app.emit_event(
        EV_APPROVAL,
        json!({
            "id": id,
            "session_id": ctx.session_id,
            "tool": name,
            "command": &command,
            "preview": first_line(&command),
            "rule_id": &rule_id,
            "reason": &reason,
            "timeout_ms": APPROVAL_TIMEOUT.as_millis() as u64,
            "mcp": mcp.is_some(),
        }),
    );
    match tokio::time::timeout(APPROVAL_TIMEOUT, rx).await {
        Ok(Ok(decision)) if decision.approved => {
            let kind = if mcp.is_some() {
                crate::security::Kind::McpCall
            } else {
                crate::security::Kind::ApprovalAllowed
            };
            crate::security::log_simple(kind, ctx.session_id, &command, &reason, &rule_id);
            if !work_write && !plugin_write && decision.remember {
                mgr.remember(ctx.session_id, &key);
            }
            None
        }
        Ok(Ok(_)) => {
            let kind = if mcp.is_some() {
                crate::security::Kind::McpCall
            } else {
                crate::security::Kind::ApprovalDenied
            };
            crate::security::log_simple(kind, ctx.session_id, &command, "用户拒绝", &rule_id);
            Some(format!("用户拒绝了该操作，未执行：{command}"))
        }
        // 发送端被丢弃：stop_message 兜底决议或会话被清
        Ok(Err(_)) => Some(format!("审批被取消，操作未执行：{command}")),
        Err(_) => {
            // 超时后必须清理登记，否则 pending 表只增不减
            mgr.forget(&id);
            Some(format!(
                "等待用户确认超时（{} 秒），操作未执行：{command}",
                APPROVAL_TIMEOUT.as_secs()
            ))
        }
    }
}

/// 把工具参数压成一行摘要（审批卡与安全事件用）。
fn summarize_args(args: &Value) -> String {
    let text = serde_json::to_string(args).unwrap_or_default();
    if text.chars().count() > 200 {
        let mut s: String = text.chars().take(200).collect();
        s.push('…');
        s
    } else {
        text
    }
}

/// 工具动作事件。`ok` 区分成功与失败；`detail` 携带可折叠的详细输出
/// （如命令执行的 stdout/stderr），过长时不应直接铺满对话流；
/// `duration_ms` 是本次调用耗时，v0.6.3 起透出给前端显示；
/// `diff` 是文件修改的前后内容，v0.7.0 起用于差异视图；
/// `tool` 是工具名（v0.7.1 起），供前端直接识别工具类型而不依赖 label 解析。
fn emit_action_detail(
    app: &dyn EventSink,
    session_id: &str,
    tool: &str,
    label: &str,
    ok: bool,
    detail: Option<String>,
    duration_ms: Option<i64>,
    diff: Option<crate::tools::FileDiff>,
) {
    // emit 前的统一闸门：工具层已各自截断过，这里兜底防止将来某个工具
    // 绕过约定直接把大输出带进事件载荷。
    let detail = detail.map(|d| truncate_event_detail(&d));
    let diff = diff.map(|mut d| {
        d.before = truncate_event_detail(&d.before);
        d.after = truncate_event_detail(&d.after);
        d
    });
    let _ = app.emit_event(
        EV_ACTION,
        json!({
            "session_id": session_id,
            "tool": tool,
            "text": head_tail_truncate(label, MAX_EVENT_TEXT_CHARS),
            "ok": ok,
            "detail": detail,
            "duration_ms": duration_ms,
            "diff": diff,
        }),
    );
}

/// 长期目标段落。压缩只动 history，目标每轮重建 prompt 时重新注入，
/// 因此长对话里不会被摘要吃掉（与任务清单同一思路）。
pub fn render_goal_section(goal: &str) -> String {
    format!(
        "\n\n## 长期目标\n以下是用户设定的长期目标，请在本轮及后续轮次持续推进，不要擅自宣布完成：\n{}\n",
        goal.trim()
    )
}

/// 本轮累计用量。一轮里可能因工具往返发起多次 LLM 请求，
/// 逐次相加才是「本轮」而不是「最后一次请求」。
#[derive(Default, Clone)]
pub struct UsageTotals {
    pub input: u64,
    pub output: u64,
    pub total: u64,
    pub llm_ms: u64,
}

/// done 之前先发用量，前端收尾时就能拿到真实值，不必自己估算。
fn emit_done(app: &dyn EventSink, session_id: &str, usage: &UsageTotals) {
    let _ = app.emit_event(
        EV_USAGE,
        json!({
            "session_id": session_id,
            "input": usage.input,
            "output": usage.output,
            "total": usage.total,
            "llm_ms": usage.llm_ms,
        }),
    );
    let _ = app.emit_event(EV_DONE, json!({ "session_id": session_id }));
}

/// 把本轮已产生的内容补发给前端。
///
/// 中断路径下 `Event::Tool` 的 `break 'stream` 会让后续正文全部滞留
/// 在 `turn_output` 里——它进了 history（模型看得见）却从未 emit
/// （用户看不见）。结果是提示写着「已将当前输出作为回答」，而用户
/// 实际什么都没收到。这里剥掉协议标签后补发一次，让承诺兑现。
fn emit_pending_text(app: &dyn EventSink, session_id: &str, turn_output: &str) {
    let text = strip_protocol_tags(turn_output);
    if !text.trim().is_empty() {
        emit_text(app, session_id, EV_CHUNK, &text);
    }
}

/// 从一轮原始输出中提取可读正文，剔除协议标签与工具调用体。
///
/// `<tool>...</tool>` 是机器协议，逐字展示给用户毫无意义；
/// `<todo_plan>` / `<todo_update>` 已由侧边栏清单呈现，重复展示反而杂乱。
fn strip_protocol_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find('<') {
        out.push_str(&rest[..start]);
        let tail = &rest[start..];
        let Some(end) = tail.find('>') else {
            // 尾部没有 `>`：只有像协议标签前缀（如只剩 `<answer`）才丢弃，
            // 普通文本里的 `<`（如数学式）照原样保留
            let norm = normalize_tag_text(tail);
            let looks_like_tag = norm.starts_with('<')
                && PROTOCOL_TAG_NAMES
                    .iter()
                    .any(|name| format!("<{name}").starts_with(&norm));
            if !looks_like_tag {
                out.push_str(tail);
            }
            rest = "";
            break;
        };
        let tag = &tail[..=end];
        // 归一化识别：去掉空白 + 小写，`<ANSWER >` / `</ answer>` 也能剥
        let norm = normalize_tag_text(tag);
        if let Some(name) = norm
            .strip_prefix("</")
            .and_then(|s| s.strip_suffix('>'))
        {
            // 闭合标签本身不展示；answer/think 的正文已经单独流出
            if PROTOCOL_TAG_NAMES.contains(&name) {
                out.push('\n');
                rest = &tail[end + 1..];
                continue;
            }
        } else if let Some(name) = norm.strip_prefix('<').and_then(|s| s.strip_suffix('>')) {
            if PROTOCOL_TAG_NAMES.contains(&name) {
                let after = &tail[end + 1..];
                if name == "answer" {
                    // `<answer>` 是正文的包裹标签：只剥标签、保留内容
                    rest = after;
                } else {
                    // tool / todo_* / think：连同内容与闭合标签一起跳过
                    let closer = format!("</{name}>");
                    match find_close_tag(after, &closer) {
                        Some(c) => {
                            out.push('\n');
                            rest = &after[c + closer.len()..];
                        }
                        None => {
                            rest = "";
                            break;
                        }
                    }
                }
                continue;
            }
        }
        // 未知标签（例如 Markdown 里的 `<kbd>`）原样保留
        out.push_str(tag);
        rest = &tail[end + 1..];
    }
    if !rest.is_empty() {
        out.push_str(rest);
    }
    out
}

/// 协议标签名（不含尖括号/斜杠）：这些标签永远不是给用户看的正文。
const PROTOCOL_TAG_NAMES: &[&str] = &["tool", "answer", "todo_plan", "todo_update", "think"];

fn normalize_tag_text(tag: &str) -> String {
    tag.chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// 在 `after` 中找闭合标签（同样容忍大小写/空白），返回其在原串中的起始字节偏移。
fn find_close_tag(after: &str, closer: &str) -> Option<usize> {
    for (i, ch) in after.char_indices() {
        if ch != '<' {
            continue;
        }
        let Some(rel_end) = after[i..].find('>') else {
            continue;
        };
        if normalize_tag_text(&after[i..=i + rel_end]) == closer {
            return Some(i);
        }
    }
    None
}

fn emit_cancelled(app: &dyn EventSink, session_id: &str) {
    emit_text(app, session_id, EV_NOTICE, "已停止生成");
    emit_done(app, session_id, &UsageTotals::default());
}

/// 本地模型等待首字的瞬时状态：只走事件，不写入历史块，前端据此渲染
/// 单行等待态并在首个内容/结束时移除。
fn emit_waiting(app: &dyn EventSink, session_id: &str, active: bool, text: &str) {
    let _ = app.emit_event(
        EV_WAITING,
        json!({ "session_id": session_id, "active": active, "text": text }),
    );
}

fn push_assistant(history: &mut Vec<Value>, content: &str) {
    if !content.is_empty() {
        history.push(json!({ "role": "assistant", "content": content }));
    }
}

fn truncate_tail(s: &str, max: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= max {
        return s.to_string();
    }
    let tail: String = chars[chars.len() - max..].iter().collect();
    format!("…{}", tail)
}

fn normalize_tool_name(name: &str) -> String {
    name.trim()
        .to_lowercase()
        .replace('-', "_")
        .replace(' ', "_")
}

/// 把 JSON 字符串字面量内的原始控制字符转义为合法转义序列。
///
/// 本地模型常把多行文件内容（如 `.gitignore`）直接写进 JSON 字符串，
/// 生成字面换行/制表符，导致 `serde_json` 报 control character 解析失败。
/// 只处理字符串内部（双引号之间），字符串外部空白保持原样，已有转义不重复转义。
fn escape_control_chars_in_json_strings(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 16);
    let mut in_string = false;
    let mut escaped = false;
    for ch in raw.chars() {
        if in_string {
            if escaped {
                out.push(ch);
                escaped = false;
                continue;
            }
            match ch {
                '\\' => {
                    out.push(ch);
                    escaped = true;
                }
                '"' => {
                    out.push(ch);
                    in_string = false;
                }
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c if (c as u32) < 0x20 => {
                    out.push_str(&format!("\\u{:04x}", c as u32));
                }
                c => out.push(c),
            }
        } else {
            if ch == '"' {
                in_string = true;
            }
            out.push(ch);
        }
    }
    out
}

/// 解析工具调用 JSON：严格解析失败且错误指向控制字符时，自动修复字符串内
/// 原始控制字符后重试一次；仍失败才返回原解析错误。
fn parse_tool_json(s: &str) -> Result<Value, String> {
    match serde_json::from_str::<Value>(s) {
        Ok(v) => Ok(v),
        Err(first) => {
            let msg = first.to_string();
            if msg.to_ascii_lowercase().contains("control character") {
                let repaired = escape_control_chars_in_json_strings(s);
                if repaired != s {
                    if let Ok(v) = serde_json::from_str::<Value>(&repaired) {
                        return Ok(v);
                    }
                }
            }
            Err(format!("JSON parse failed - {}", first))
        }
    }
}

fn parse_tool_call(raw: &str) -> Result<(String, Value), String> {
    let mut s = raw.trim();
    if let Some(rest) = s.strip_prefix("```") {
        let rest = rest.strip_prefix("json").unwrap_or(rest);
        let rest = rest.trim_start_matches(['\n', '\r']);
        s = match rest.rfind("```") {
            Some(end) => rest[..end].trim_end(),
            None => rest,
        };
    }
    let value = parse_tool_json(s)?;
    let name = value
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "JSON parse failed - missing field `name`".to_string())?
        .to_string();
    let args = value.get("args").cloned().unwrap_or_else(|| json!({}));
    Ok((name, args))
}

fn is_known_tool(name: &str) -> bool {
    crate::tools::is_known(&normalize_tool_name(name))
}

/// 请求失败后的恢复决策：仅上下文溢出且尚未重试过时，压缩后重试一次。
fn should_retry_overflow(err: &crate::api::ModelError, retried: bool) -> bool {
    matches!(err, crate::api::ModelError::ContextOverflow) && !retried
}

/// 组装一次请求的 messages：system 固定在第 0 条，其后是历史。
pub(crate) fn build_request_messages(system: &str, history: &[Value]) -> Vec<Value> {
    let mut messages = Vec::with_capacity(history.len() + 1);
    messages.push(json!({ "role": "system", "content": system }));
    messages.extend(history.iter().cloned());
    messages
}

/// 把原生 tool_calls 片段转成协议 JSON（`{"name":...,"args":...}`）。
///
/// 返回 `None` 表示片段不可用（名字为空、参数不是合法 JSON 对象），
/// 调用方记 diag 后丢弃——半截参数执行出去只会换来一个更难懂的错。
fn native_tool_json(name: &str, args_raw: &str) -> Option<String> {
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    let args = if args_raw.trim().is_empty() {
        json!({})
    } else {
        let v: Value = parse_tool_json(args_raw).ok()?;
        if !v.is_object() {
            return None;
        }
        v
    };
    Some(json!({ "name": name, "args": args }).to_string())
}

/// 剥掉伴随标签后是否还有可见正文。
///
/// `<todo_update>` / `<todo_plan>` 只更新侧栏清单，聊天区一个字都不
/// 渲染；一轮只输出它们就收尾时，若按「已有正文」直接接受，用户只会
/// 看到 TTFT notice 后静默结束（v0.8.2 修）。此处判空后走协议重试。
fn has_visible_content(turn_output: &str) -> bool {
    const COMPANION: [(&str, &str); 2] = [
        ("<todo_update>", "</todo_update>"),
        ("<todo_plan>", "</todo_plan>"),
    ];
    let mut out = String::with_capacity(turn_output.len());
    let mut rest = turn_output;
    while let Some((pos, open, close)) = COMPANION
        .iter()
        .filter_map(|(open, close)| rest.find(*open).map(|p| (p, *open, *close)))
        .min_by_key(|(p, _, _)| *p)
    {
        out.push_str(&rest[..pos]);
        let after_open = &rest[pos + open.len()..];
        rest = match after_open.find(close) {
            Some(end) => &after_open[end + close.len()..],
            None => "",
        };
    }
    out.push_str(rest);
    !out.trim().is_empty()
}

/// 处理模型产出的 `<todo_plan>`：解析、落库、推送前端。
///
/// 解析失败不打断本轮对话——用户仍应看到模型的文字说明，
/// 只是拿不到结构化清单。失败原因通过 notice 回传，让用户知道
/// 「计划没生成出来」而不是以为模型没写计划。
fn handle_plan(ctx: &TurnContext<'_>, raw: &str) {
    match parse_plan_payload(raw) {
        Err(msg) => emit_text(
            ctx.app,
            ctx.session_id,
            EV_NOTICE,
            &format!("未能解析任务清单：{msg}"),
        ),
        Ok(PlanOutcome { todos, dropped }) => {
            if dropped > 0 {
                emit_text(
                    ctx.app,
                    ctx.session_id,
                    EV_NOTICE,
                    &format!("任务清单中有 {dropped} 条缺少标题或 id 重复，已忽略。"),
                );
            }
            if let Some(app) = ctx.persist_todos {
                app(todos.clone());
            }
            let _ = ctx.app.emit_event(
                EV_TODO_PLAN,
                json!({ "session_id": ctx.session_id, "todos": todos }),
            );
        }
    }
}

/// `<todo_plan>` 解析结果。
struct PlanOutcome {
    todos: Vec<Todo>,
    dropped: usize,
}

/// 解析计划载荷，不涉及任何副作用。
///
/// 从 [`handle_plan`] 里剥出来是为了能独立测试：整条链路此前只有
/// parser 层测过「切标签对不对」，而「切出来的载荷能不能变成清单、
/// 落库时带的是不是清洗后的版本」无人验证。
fn parse_plan_payload(raw: &str) -> Result<PlanOutcome, String> {
    let parsed = todo::parse_plan(raw)?;
    Ok(PlanOutcome {
        todos: parsed.todos,
        dropped: parsed.dropped,
    })
}

/// 解析并应用单条状态更新，返回应广播给前端的变更。
///
/// 返回 `None` 表示该更新应被静默忽略（格式非法、id 为空、步骤不存在）。
fn apply_update_payload(todos: &mut [Todo], raw: &str) -> Option<(String, TodoStatus)> {
    let value: Value = serde_json::from_str(raw.trim()).ok()?;
    let id = value.get("id").and_then(|v| v.as_str()).map(str::trim)?;
    if id.is_empty() {
        return None;
    }
    let status = value
        .get("status")
        .and_then(|v| v.as_str())
        .map(TodoStatus::parse)
        .unwrap_or_default();
    // 未命中不回传：模型可能引用已被用户删掉的步骤，静默忽略即可
    todo::apply_update(todos, id, status).then(|| (id.to_string(), status))
}

/// 处理模型产出的 `<todo_update>`：应用状态变更、落库、推送前端。
///
/// 与计划解析不同，这里**静默失败**：清单是辅助信息，模型偶尔漏更新
/// 或引用了已删除的步骤都不该打断对话。用户看到的清单不更新，
/// 总好过对话中断。
fn handle_todo_update(ctx: &mut TurnContext<'_>, raw: &str) {
    let Some((id, status)) = apply_update_payload(ctx.todos, raw) else {
        return;
    };
    if let Some(app) = ctx.persist_todos {
        app(ctx.todos.to_vec());
    }
    let _ = ctx.app.emit_event(
        EV_TODO_UPDATE,
        json!({ "session_id": ctx.session_id, "id": id, "status": status.as_str() }),
    );
}

fn write_diag_log(info: &str) {
    let path = std::env::temp_dir().join("aura-diag.log");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "[{}] {}", now, info);
        let _ = writeln!(f, "----");
    }
}

/// 是否使用精简 System Prompt。
///
/// 抽成纯函数是为了让这条规则可测——它决定小模型在执行模式下能否拿到
/// 写入工具，错了不会报错、只会「选了执行模式却什么都没发生」。
fn use_compact_prompt(is_small: bool, mode: Mode) -> bool {
    is_small && !mode.is_unrestricted()
}

/// 工具调用是否放行：已知、当前模式允许、且不被激活中的技能收窄。
///
/// 三层闸门依次收紧：
/// 1. 未注册工具直接拒（unknown tool）；
/// 2. `mode.allows` 模式硬闸门；
/// 3. 激活技能的 `allowed-tools` 白名单（v0.6.0）。
///
/// 第 3 层是**收窄**而非放行：技能永远无法绕过模式闸门。Chat/Plan 下
/// 即使加载了声明 `write_file` 的技能，写入调用仍死在第 2 层。
fn tool_permitted(
    mode: Mode,
    app_mode: AppMode,
    name: &str,
    active: &[SkillManifest],
) -> Result<(), String> {
    if !is_known_tool(name) {
        return Err(format!(
            "unknown tool '{name}'，可用工具为 {}",
            crate::tools::registry::names().join("、")
        ));
    }
    // Work 应用模式白名单优先于执行模式：run_script / 代码改写 / 技能加载 / MCP
    // 在这里就被拒绝，不会进入审批闸门。
    if !app_mode.allows(name) {
        return Err(AppMode::work_reject_reason(name));
    }
    if !mode.allows(name) {
        return Err(mode.reject_reason(name));
    }
    match skill::gate_active_skill(name, active) {
        skill::SkillVerdict::Allow => Ok(()),
        skill::SkillVerdict::Deny(msg) => Err(msg),
    }
}

pub async fn run_turn(ctx: &mut TurnContext<'_>, user_message: &str) -> Result<(), String> {
    // 执行期间阻止系统休眠：耗时命令（编译/测试）被挂起会导致任务假死
    let _keep_awake = KeepAwake::new();
    ctx.history
        .push(json!({ "role": "user", "content": user_message }));
    // 历史中旧的大工具结果做一次可逆裁剪（幂等）：避免加载旧会话或长会话
    // 每轮重复把完整大输出计入 64K 上下文。新结果在回填前已治理。
    let old_pruned = crate::agent::tool_result::prune_history_tool_results(
        ctx.history,
        &crate::agent::tool_result::default_output_dir(),
    );
    if old_pruned > 0 {
        write_diag_log(&format!(
            "history tool results pruned; session={}; blocks={}",
            ctx.session_id, old_pruned
        ));
    }
    // 时间线序号：会话内严格递增（主键）
    let mut tl_seq: i64 = 0;
    record_timeline(
        ctx,
        tl_seq,
        0,
        crate::timeline::EntryKind::User,
        truncate_tail(user_message, 80),
        None,
        true,
        None,
    );
    tl_seq += 1;
    let mut parse_failures: u32 = 0;
        let mut rejects = RejectCounter::default();
    // v0.5.3：原先只记「上一个工具」的键+次数，一轮里给出多个工具时会互相
    // 覆盖——第二个把第一个的记录冲掉，第三个又覆盖第二个，节流形同虚设。
    // 改为按 throttle_key 分别累计。
    let mut consecutive: std::collections::HashMap<String, usize> =
        std::collections::HashMap::new();
    // v0.6.0：本轮激活中的技能。load_skill 成功后登记，本轮结束即失效
    // （按轮次激活，避免技能在后续对话里静默收紧权限）。激活期间
    // 工具调用须过 mode ∩ allowed-tools 的交集闸门。
    let mut active_skills: Vec<SkillManifest> = Vec::new();
    let mut rounds = 0usize;
    // 跨多次 LLM 请求累计；工具往返的每一跳都算在这一轮里。
    let mut usage = UsageTotals::default();

    loop {
        if ctx.cancelled.load(Ordering::Relaxed) {
            emit_cancelled(ctx.app, ctx.session_id);
            return Ok(());
        }
        rounds += 1;
        if rounds > MAX_TOOL_ROUNDS {
            emit_text(
                ctx.app,
                ctx.session_id,
                EV_ERROR,
                "已达到最大工具轮次，请基于已有信息直接回答。",
            );
            return Err("max tool rounds exceeded".into());
        }

        let limit = ctx.router.context_limit(*ctx.model_idx);
        let ws_display = ctx.workspace.display().to_string().replace('\\', "/");

        // 获取当前模型 ID 以判断是否为小模型
        let model_id = {
            let cfg = ctx.router.config();
            let idx = *ctx.model_idx;
            let idx = idx.min(cfg.models.len().saturating_sub(1));
            cfg.models
                .get(idx)
                .map(|m| m.id.clone())
                .unwrap_or_default()
        };
        let is_small = is_small_model(&model_id);
        let max_parse_retries = if is_small { MAX_PARSE_RETRIES_SMALL } else { MAX_PARSE_RETRIES };

        // 小模型使用精简 System Prompt，减少 Token 消耗。
        // 但 Build 模式一律走完整 prompt：精简版只注入只读工具，
        // 那会让执行模式拿不到任何写入能力，模式语义直接落空。
        // 清单协议、写入纪律、退出码判读全在完整版里，也是最不能省的。
        //
        // v0.6.0：每轮重扫技能库。目录只有寥寥几个小文件，相对一次 LLM
        // 往返（~2s）开销可忽略；换来的是会话中途新增的技能当轮即可见，
        // 且 L1 索引始终与磁盘一致。
        // rc.3：按当前会话工作区重建 MCP 动态工具（工作区限定在这里生效），
        // 随后的 prompt 才会把可见的 MCP 工具注入进去。
        let ws_for_mcp = ctx.workspace.to_string_lossy().to_string();
        crate::tools::registry::sync_mcp_tools(Some(ws_for_mcp.as_str())).await;

        let skills = skill::without_disabled(
            skill::scan_with_globals(ctx.workspace),
            ctx.disabled_skills,
        );
        // Code 模式不注入/不可加载内置办公技能；Work 保留
        let skills = if ctx.app_mode == AppMode::Work {
            skills
        } else {
            skill::without_office_builtins(skills)
        };
        let skill_index = skill::render_index(&skills);
        // 当前「执行模式 ∩ 应用模式」实际可用的工具名：Work 提示词与原生 tools 共用。
        let allowed_names = allowed_tool_names(ctx.mode, ctx.app_mode);
        let system = if ctx.app_mode == AppMode::Work {
            // Work 固定使用办公提示词：注入技能索引（白名单保留 load_skill），
            // 小模型也不走只读精简版（精简版会漏掉 write_file / parse_document）。
            build_work_system_prompt_with_context(
                &ws_display,
                ctx.global_rules,
                ctx.mode,
                &skill_index,
                ctx.extra_paths,
                limit,
            )
        } else if use_compact_prompt(is_small, ctx.mode) {
            build_compact_system_prompt_with_context(
                &ws_display,
                ctx.global_rules,
                &skill_index,
                ctx.extra_paths,
                limit,
            )
        } else {
            build_system_prompt_with_context(
                &ws_display,
                ctx.global_rules,
                ctx.mode,
                &skill_index,
                ctx.extra_paths,
                limit,
            )
        };
        // 清单在每轮重建时注入：模型刚更新完的进度会在下一次工具调用时
        // 立即反映到 prompt，无需额外的同步或缓存
        let system = if ctx.todos.is_empty() {
            system
        } else {
            let mut s = system;
            // 小模型走的是精简 prompt，里面没有 todo_update 协议。
            // 但清单已是进行中的状态，缺了协议就会从头到尾不更新一次
            if is_small {
                s.push_str(todo_update_brief());
            }
            s.push_str(&todo::render_for_prompt(ctx.todos));
            s
        };
        // 长期目标与压缩互不影响：history 被摘要替换后目标仍在。
        let system = if ctx.goal.trim().is_empty() {
            system
        } else {
            let mut s = system;
            s.push_str(&render_goal_section(ctx.goal));
            s
        };
        let system_tokens = estimate_tokens(&system) + 4;
        // TTFT 反馈 + 原生 tools：本地模型推理较慢，提前告知用户；
        // 同时附带原生 tools——harmony 类模型（gpt-oss 等）把工具调用写
        // 在 commentary 通道，请求不带 tools 时 llama.cpp 会把整段输出
        // 丢弃（服务端日志有 token、前端却零输出，v0.8.2 修）。
        let is_local = ctx.router.is_local_model(*ctx.model_idx);
        let native_tools = is_local.then(|| {
            if ctx.app_mode == AppMode::Work {
                tools::registry::openai_tools_for(&allowed_names)
            } else {
                tools::registry::openai_tools(ctx.mode.kinds())
            }
        });
        let tools_tokens = tools_tokens(native_tools.as_deref());
        let output_reserve = OUTPUT_RESERVE_TOKENS;
        let (mut active_provider, mut active_model) = ctx
            .router
            .model_identity_at(*ctx.model_idx)
            .unwrap_or_else(|| (String::new(), model_id.clone()));

        let threshold = (limit as f64 * COMPRESSION_THRESHOLD) as usize;
        let estimate = estimate_request(
            ctx.history,
            system_tokens,
            tools_tokens,
            output_reserve,
            ctx.usage_anchor.as_ref(),
            &active_provider,
            &active_model,
        );
        if estimate.total_tokens >= threshold {
            let fixed_extra = system_tokens + tools_tokens + output_reserve;
            match compress(ctx.router, *ctx.model_idx, ctx.history, limit).await {
                Some(new) => {
                    *ctx.history = new;
                    *ctx.usage_anchor = None;
                }
                None => {
                    // 摘要请求失败（网络/限流）时本地兜底截断，防止 Token 溢出
                    let trimmed = local_trim(ctx.history, limit, fixed_extra);
                    if trimmed.len() < ctx.history.len() {
                        emit_text(
                            ctx.app,
                            ctx.session_id,
                            EV_NOTICE,
                            "上下文接近上限，摘要生成失败，已截断较早的消息",
                        );
                        *ctx.history = trimmed;
                        *ctx.usage_anchor = None;
                    }
                }
            }
            // 摘要或截断后若仍超阈值（单条消息过大），再次本地截断保证不溢出
            let after = estimate_request(
                ctx.history,
                system_tokens,
                tools_tokens,
                output_reserve,
                None,
                &active_provider,
                &active_model,
            );
            if after.total_tokens >= threshold {
                let trimmed = local_trim(ctx.history, limit, fixed_extra);
                if trimmed.len() < ctx.history.len() {
                    *ctx.history = trimmed;
                    *ctx.usage_anchor = None;
                }
            }
        }
        let mut messages = build_request_messages(&system, ctx.history);
        let mut waiting = is_local;
        if waiting {
            emit_waiting(ctx.app, ctx.session_id, true, "本地模型思考中…");
        }

        let llm_started = Instant::now();
        let mut overflow_retried = false;
        let fb = loop {
            match ctx
                .router
                .stream_with_fallback(*ctx.model_idx, &messages, native_tools.as_deref())
                .await
            {
                Ok(fb) => break fb,
                Err(e) => {
                    if should_retry_overflow(&e, overflow_retried) {
                        overflow_retried = true;
                        if waiting {
                            waiting = false;
                            emit_waiting(ctx.app, ctx.session_id, false, "");
                        }
                        write_diag_log(&format!(
                            "context overflow; session={}; model={}; compressing and retrying",
                            ctx.session_id, model_id
                        ));
                        let recovered = recover_after_overflow(
                            ctx.router,
                            *ctx.model_idx,
                            ctx.history,
                            &system,
                            limit,
                            tools_tokens,
                            output_reserve,
                            &active_provider,
                            &active_model,
                        )
                        .await;
                        if let Some(new_history) = recovered {
                            *ctx.history = new_history;
                            *ctx.usage_anchor = None;
                            messages = build_request_messages(&system, ctx.history);
                            emit_text(
                                ctx.app,
                                ctx.session_id,
                                EV_NOTICE,
                                "对话超出模型上下文窗口，已自动压缩较早上下文并重试",
                            );
                            if is_local {
                                waiting = true;
                                emit_waiting(
                                    ctx.app,
                                    ctx.session_id,
                                    true,
                                    "本地模型思考中…",
                                );
                            }
                            continue;
                        }
                    }
                    if waiting {
                        emit_waiting(ctx.app, ctx.session_id, false, "");
                    }
                    write_diag_log(&format!(
                        "llm request failed; session={}; model={}; error={}",
                        ctx.session_id, model_id, e
                    ));
                    emit_text(ctx.app, ctx.session_id, EV_ERROR, &format!("请求失败：{}", e));
                    return Err(format!("api error: {}", e));
                }
            }
        };
        *ctx.model_idx = fb.model_idx;
        if let Some((provider, model)) = ctx.router.model_identity_at(*ctx.model_idx) {
            active_provider = provider;
            active_model = model;
        }
        // 探测后的有效上下文窗口（本地优先 /props 的 n_ctx）同步给前端；
        // 水位条、压缩阈值、token 预算与后端共用同一上限。
        if let Some(model_key) = ctx.router.model_key_at(*ctx.model_idx) {
            let context_limit = ctx.router.context_limit(*ctx.model_idx);
            if ctx.router.is_local_model(*ctx.model_idx) {
                write_diag_log(&format!(
                    "local context; session={}; key={}; n_ctx={}",
                    ctx.session_id, model_key, context_limit
                ));
            }
            let _ = ctx.app.emit_event(
                EV_CONTEXT,
                json!({
                    "session_id": ctx.session_id,
                    "model_key": model_key,
                    "context_limit": context_limit,
                }),
            );
        }
        if let Some(notice) = fb.notice {
            if waiting {
                waiting = false;
                emit_waiting(ctx.app, ctx.session_id, false, "");
            }
            emit_text(ctx.app, ctx.session_id, EV_NOTICE, &notice);
        }

        let mut parser = Parser::new();
        let mut turn_output = String::new();
        let mut thinking_all = String::new();
        let mut tool_jsons: Vec<String> = Vec::new();
        let mut answered = false;
        let mut stream_err: Option<String> = None;

        let mut stream = fb.value;
        // 思考内容实时展示：没有正文时也能靠空串心跳把 reasoning 取出来发事件
        stream.enable_reasoning_pings();
        let mut was_cancelled = false;
        let mut idle_timed_out = false;
        let mut batcher = ChunkBatcher::new();
        // 空闲超时的截止时间只在「真的收到数据」时后移。聚合器的定时
        // flush 也会让 select 醒来，但绝不能顺带重置空闲计时，否则模型
        // 断流后会被每 24ms 的 flush 一直续命，90 秒超时永远不触发。
        let mut idle_deadline = tokio::time::Instant::now() + STREAM_IDLE_TIMEOUT;
        'stream: loop {
            let cancel = ctx.cancelled;
            let item = tokio::select! {
                i = stream.next() => {
                    idle_deadline = tokio::time::Instant::now() + STREAM_IDLE_TIMEOUT;
                    i
                }
                _ = tokio::time::sleep_until(idle_deadline) => {
                    idle_timed_out = true;
                    break 'stream;
                }
                _ = tokio::time::sleep(BATCH_FLUSH_INTERVAL) => {
                    batcher.flush(ctx.app, ctx.session_id);
                    continue 'stream;
                }
                _ = async {
                    while !cancel.load(Ordering::Relaxed) {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                } => {
                    was_cancelled = true;
                    break 'stream;
                }
            };
            match item {
                Some(Ok(text)) => {
                    if waiting {
                        waiting = false;
                        emit_waiting(ctx.app, ctx.session_id, false, "");
                    }
                    // 上游独立下发的 reasoning 字段（reasoning_content 等）：
                    // 先排空正文聚合器保序，再作为思考块事件实时发出
                    let thought = stream.take_reasoning();
                    if !thought.is_empty() {
                        batcher.flush(ctx.app, ctx.session_id);
                        thinking_all.push_str(&thought);
                        emit_text(ctx.app, ctx.session_id, EV_THINKING, &thought);
                    }
                    let mut events = Vec::new();
                    parser.feed(&text, &mut events);
                    for ev in events {
                        match ev {
                            Event::Thinking(t) => {
                                batcher.flush(ctx.app, ctx.session_id);
                                thinking_all.push_str(&t);
                                emit_text(ctx.app, ctx.session_id, EV_THINKING, &t);
                            }
                            Event::Chunk(t) => {
                                turn_output.push_str(&t);
                                if batcher.push(&t) {
                                    batcher.flush(ctx.app, ctx.session_id);
                                }
                            }
                            Event::Tool(json_str) => {
                                // 任何非正文事件落地前都要先排空聚合器，
                                // 否则这半句正文会被排到工具卡片之后。
                                batcher.flush(ctx.app, ctx.session_id);
                                turn_output
                                    .push_str(&format!("<tool>{}</tool>", json_str));
                                // v0.5.3：**不打断流**，继续收集本轮的其余工具。
                                // 原先遇到第一个就 break，改 10 个文件就要 10 次
                                // 完整 LLM 往返；合批后一次往返即可，执行阶段
                                // 按写出的顺序依次跑，依赖关系天然满足。
                                // 收集到上限后仍继续消费流，但不再多收，
                                // 避免模型甩出几十个调用挤占上下文。
                                if tool_jsons.len() < MAX_TOOLS_PER_TURN {
                                    tool_jsons.push(json_str);
                                }
                            }
                            Event::AnswerDone => {
                                batcher.flush(ctx.app, ctx.session_id);
                                turn_output.push_str("</answer>");
                                answered = true;
                                break 'stream;
                            }
                            Event::TodoPlan(json_str) => {
                                batcher.flush(ctx.app, ctx.session_id);
                                // 保留原文进 history：既让模型知道计划已输出，
                                // 也保证后续轮次能看到自己写过什么
                                turn_output
                                    .push_str(&format!("<todo_plan>{}</todo_plan>", json_str));
                                handle_plan(ctx, &json_str);
                                // 注意：这里**不能** break 'stream。
                                // 计划之后模型还要输出 <answer> 做说明，
                                // 打断流会导致那段正文整个丢失。
                            }
                            Event::TodoUpdate(json_str) => {
                                batcher.flush(ctx.app, ctx.session_id);
                                turn_output
                                    .push_str(&format!("<todo_update>{}</todo_update>", json_str));
                                handle_todo_update(ctx, &json_str);
                                // 同样不能 break 'stream：Build 模式的正常形态是
                                // 「更新一步 → 调工具 → 更新一步」，打断即丢失后续内容
                            }
                        }
                    }
                }
                Some(Err(e)) => {
                    stream_err = Some(e.to_string());
                    break;
                }
                None => break,
            }
        }
        // 所有退出路径统一收尾：聚合器里可能还压着最后半句，必须在
        // done / error / cancelled / 超时补发之前落地。
        if waiting {
            emit_waiting(ctx.app, ctx.session_id, false, "");
        }
        batcher.flush(ctx.app, ctx.session_id);

        // 用量与 LLM 耗时按请求累计：一轮里可能有多轮工具往返。
        usage.llm_ms += llm_started.elapsed().as_millis() as u64;
        if let Some(u) = stream.take_usage() {
            usage.input += u.input;
            usage.output += u.output;
            usage.total += u.total;
            // 记录最近一次实测锚点：下轮请求估算以它为准，仅锚点后的新增
            // 消息走 CJK 估算。锚点下标指向本次响应写入 history 之后的位置。
            if u.input > 0 {
                *ctx.usage_anchor = Some(UsageAnchor {
                    provider: active_provider.clone(),
                    model: active_model.clone(),
                    input_tokens: u.input as usize,
                    output_tokens: u.output as usize,
                    total_tokens: u.total.max(u.input + u.output) as usize,
                    at_len: ctx.history.len() + 1,
                    overhead_tokens: system_tokens + tools_tokens,
                });
            }
        }

        if was_cancelled {
            push_assistant(ctx.history, &turn_output);
            emit_cancelled(ctx.app, ctx.session_id);
            return Ok(());
        }

        if let Some(msg) = stream_err {
            write_diag_log(&format!(
                "llm stream interrupted; session={}; model={}; error={}",
                ctx.session_id, model_id, msg
            ));
            push_assistant(ctx.history, &turn_output);
            emit_text(ctx.app, ctx.session_id, EV_ERROR, &format!("连接中断：{}", msg));
            return Err(msg);
        }

        // 上游长时间无响应。已收到的片段补发给用户——否则界面停在
        // 「什么都没发生」，而模型其实已经写了一半
        if idle_timed_out {
            push_assistant(ctx.history, &turn_output);
            emit_pending_text(ctx.app, ctx.session_id, &turn_output);
            emit_text(
                ctx.app,
                ctx.session_id,
                EV_ERROR,
                &format!("模型 {} 秒无响应，已中断本轮生成。", STREAM_IDLE_TIMEOUT.as_secs()),
            );
            emit_done(ctx.app, ctx.session_id, &usage);
            return Ok(());
        }

        if answered {
            push_assistant(ctx.history, &turn_output);
            emit_done(ctx.app, ctx.session_id, &usage);
            return Ok(());
        }

        // 原生 tool_calls 转回 <tool> 文本协议：执行、历史、回填与文本
        // 调用走完全相同的路径，协议层无需感知两种写法。放在取消/中断/
        // 超时判定之后——那三条路径不再执行工具，调用不该进历史；放在
        // 正文判定之前——它可能就是本轮唯一的产出。
        for native in stream.take_tool_calls() {
            match native_tool_json(&native.name, &native.args) {
                Some(json_str) => {
                    turn_output.push_str(&format!("<tool>{}</tool>", json_str));
                    if tool_jsons.len() < MAX_TOOLS_PER_TURN {
                        tool_jsons.push(json_str);
                    }
                }
                None => write_diag_log(&format!(
                    "native tool call dropped; session={}; name={}; args={}",
                    ctx.session_id, native.name, native.args
                )),
            }
        }

        if tool_jsons.is_empty() {
            let mut tail = Vec::new();
            let finish = parser.finish(&mut tail);
            for ev in tail {
                match ev {
                    Event::Thinking(t) => {
                        thinking_all.push_str(&t);
                        emit_text(ctx.app, ctx.session_id, EV_THINKING, &t);
                    }
                    Event::Chunk(t) => {
                        turn_output.push_str(&t);
                        emit_text(ctx.app, ctx.session_id, EV_CHUNK, &t);
                    }
                    Event::Tool(json_str) => {
                        turn_output.push_str(&format!("<tool>{}</tool>", json_str));
                        if tool_jsons.len() < MAX_TOOLS_PER_TURN {
                            tool_jsons.push(json_str);
                        }
                    }
                    Event::AnswerDone => {
                        turn_output.push_str("</answer>");
                        answered = true;
                    }
                    Event::TodoPlan(json_str) => {
                        turn_output
                            .push_str(&format!("<todo_plan>{}</todo_plan>", json_str));
                        handle_plan(ctx, &json_str);
                    }
                    Event::TodoUpdate(json_str) => {
                        turn_output
                            .push_str(&format!("<todo_update>{}</todo_update>", json_str));
                        handle_todo_update(ctx, &json_str);
                    }
                }
            }
            if answered {
                push_assistant(ctx.history, &turn_output);
                emit_done(ctx.app, ctx.session_id, &usage);
                return Ok(());
            }
            if tool_jsons.is_empty() {
                // content 为空但模型输出了思考：思考块已经通过 agent:thinking 实时
                // 展示过，这里只补取最后一段并把它写进历史，避免又判「空输出」重试。
                if !has_visible_content(&turn_output) {
                    let reasoning = stream.take_reasoning();
                    if !reasoning.is_empty() {
                        thinking_all.push_str(&reasoning);
                        emit_text(ctx.app, ctx.session_id, EV_THINKING, &reasoning);
                    }
                    if !thinking_all.is_empty() {
                        turn_output.push_str(&thinking_all);
                        emit_text(
                            ctx.app,
                            ctx.session_id,
                            EV_NOTICE,
                            "本轮仅有思考过程，已作为思考块展示",
                        );
                    }
                }
                // 模型未输出 <answer> 标签，但流正常结束且已有正文：
                // 视为模型直接作答，宽容接受，不再强制协议标签。
                // 伴随标签（todo_update/todo_plan）不算正文——只更新侧栏
                // 清单，聊天区零渲染，必须落到下面的协议重试。
                if has_visible_content(&turn_output) {
                    push_assistant(ctx.history, &turn_output);
                    emit_done(ctx.app, ctx.session_id, &usage);
                    return Ok(());
                }
                {
                    let (count, tail) = stream.diag();
                    write_diag_log(&format!(
                        "empty output; session={}; events={}; turn_output={:?};\nraw tail:\n{}",
                        ctx.session_id, count, turn_output, tail
                    ));
                }
                push_assistant(ctx.history, &turn_output);
                parse_failures += 1;
                if parse_failures > max_parse_retries {
                    emit_text(ctx.app, ctx.session_id, EV_ERROR, "模型解析失败，请重试。");
                    return Err("model output parse failed".into());
                }
                let msg = match finish {
                    Finish::UnclosedTool => "JSON parse failed - tool tag is not closed",
                    Finish::UnclosedPlan => {
                        "todo_plan tag is not closed - 请输出完整的 <todo_plan>...</todo_plan>"
                    }
                    Finish::UnclosedTodo => {
                        "todo_update tag is not closed - 请输出完整的 <todo_update>...</todo_update>"
                    }
                    Finish::UnclosedThink => {
                        "think tag is not closed - 思考结束后请关闭标签再输出 <answer>"
                    }
                    _ => "输出未包含合法的 <tool> 或 <answer> 标签，请严格按照协议输出",
                };
                ctx.history.push(json!({
                    "role": "user",
                    "content": format!("<tool_result>Error: {}</tool_result>", msg)
                }));
                continue;
            }
        }

        // assistant 消息先入历史，与原先「处理前 push」的顺序保持一致；
        // 本轮全部工具跑完后，再把结果**聚合成一条** user 消息回填，
        // 保证顺序与模型写出的调用顺序严格对应。
        push_assistant(ctx.history, &turn_output);

        let mut results: Vec<String> = Vec::new();
        let mut first_reject_reported = false;
        // 连续只读调用缓冲：遇到写入 / 执行 / 审批 / 拒绝等屏障时冲刷，
        // 保证结果、时间线与事件仍严格按调用顺序产生。
        let mut pending_reads: Vec<PendingRead> = Vec::new();

        for raw_json in &tool_jsons {
            let next = match parse_tool_call(raw_json) {
                Ok((name, args)) => {
                    let norm = normalize_tool_name(&name);
                    match tool_permitted(ctx.mode, ctx.app_mode, &norm, &active_skills) {
                        Ok(()) => match crate::tools::args::check_tool_args(&norm, args) {
                            Ok(args) => Next::Tool(norm, args),
                            Err(msg) => Next::Reject(msg),
                        },
                        Err(msg) => {
                            // 模式闸门的拒绝要留痕：用户切到 Chat 模式后
                            // 模型仍在试着写文件，这件事界面上看不出来。
                            crate::security::log_simple(
                                crate::security::Kind::ModeDenied,
                                ctx.session_id,
                                &norm,
                                &msg,
                                "mode_gate",
                            );
                            Next::Reject(msg)
                        }
                    }
                }
                Err(msg) => Next::Reject(msg),
            };

            match next {
                Next::Reject(msg) => {
                    // 拒绝是屏障：先冲刷之前的只读调用，保证顺序与事件一致
                    flush_parallel_reads(&*ctx, &mut pending_reads, rounds, &mut tl_seq, &mut results)
                        .await;
                    // 工具压根没执行成功，不应计入连续调用节流
                    consecutive.clear();
                    // 一轮可能有多个调用被拒，但界面只需一次说明，
                    // 否则会刷出一屏重复的 error
                    if !first_reject_reported {
                        first_reject_reported = true;
                        // 提权为 error 事件：此前是灰色 notice，视觉权重极低，
                        // 用户容易把「工具被拒」误读成「界面卡住没反应」
                        emit_text(
                            ctx.app,
                            ctx.session_id,
                            EV_ERROR,
                            &format!(
                                "工具调用无效：{}；原文：{}",
                                msg,
                                truncate_tail(&turn_output, 200)
                            ),
                        );
                    }
                    // 按工具名独立计数：交替调用不同工具时无法收敛，
                    // 靠全局计数 + 成功即清零会一直跑到 MAX_TOOL_ROUNDS
                    let rejected = parse_tool_call(raw_json)
                        .map(|(name, _)| normalize_tool_name(&name))
                        .unwrap_or_else(|_| "unknown".to_string());
                    record_timeline(
                        ctx,
                        tl_seq,
                        rounds as i64,
                        crate::timeline::EntryKind::Denied,
                        format!("{rejected} 被拒绝"),
                        Some(msg.clone()),
                        false,
                        None,
                    );
                    tl_seq += 1;
                    let exceeded = rejects.record(&rejected, max_parse_retries);
                    // 另一个兜底：全部拒绝次数也超限时终止，防止模型
                    // 轮换大量工具名无限重试
                    let total_exceeded = rejects.total() > max_parse_retries * 4;
                    if exceeded || total_exceeded {
                        emit_pending_text(ctx.app, ctx.session_id, &turn_output);
                        emit_text(
                            ctx.app,
                            ctx.session_id,
                            EV_ERROR,
                            &format!(
                                "`{rejected}` 连续被拒多次，已停止重试。可以换个说法，\
                                 或切换到执行模式后再试。"
                            ),
                        );
                        emit_done(ctx.app, ctx.session_id, &usage);
                        // 已产生的结果仍然回填，让模型知道自己错在哪
                        ctx.history.push(json!({ "role": "user", "content": results.join("\n") }));
                        return Ok(());
                    }
                    results.push(tool_result_tag(&rejected, &json!({}), &format!("Error: {}", msg)));
                }
                Next::Tool(name, args) => {
                    // 该工具已成功放行，清掉它的拒绝计数，
                    // 让「换个工具再试」不会继承旧账
                    rejects.reset(&name);

                    let tool_label = tools::tool_label(&name, &args);
                    // 节流按「工具 + 目标」计数，并使用注册表声明的上限。
                    // 一轮多个工具时各自独立累计，不会互相覆盖。
                    let throttle = throttle_key(&name, &args);
                    let limit = tools::registry::max_consecutive(&name);
                    let seen = consecutive.get(&throttle).copied().unwrap_or(0);
                    let over_limit = seen >= limit as usize;
                    consecutive.insert(throttle, seen + 1);

                    // 仅三个无副作用只读工具在未超限时进入并行缓冲；
                    // 其余工具（写/执行/审批/技能/MCP）一律作为独占屏障。
                    if !over_limit
                        && crate::agent::tool_batch::is_parallel_readonly(&name)
                    {
                        pending_reads.push(PendingRead { name, args });
                        continue;
                    }
                    flush_parallel_reads(&*ctx, &mut pending_reads, rounds, &mut tl_seq, &mut results)
                        .await;

                    let body = if over_limit {
                        record_timeline(
                            ctx,
                            tl_seq,
                            rounds as i64,
                            crate::timeline::EntryKind::Tool,
                            format!("{tool_label}（连续调用超限）"),
                            Some("达到连续调用上限，已拦截".into()),
                            false,
                            None,
                        );
                        tl_seq += 1;
                        emit_action_detail(
                            ctx.app,
                            ctx.session_id,
                            &name,
                            &format!("{}（连续调用超限）", tool_label),
                            false,
                            None,
                            // 超限是在执行前就被拦下的，没有真实耗时
                            None,
                            None,
                        );
                        "Error: 连续调用次数超限，请尝试其他工具或基于现有信息直接回复。"
                            .to_string()
                    } else if let Some(feedback) =
                        approval_gate(ctx, &name, &args).await
                    {
                        // 未获批准/被策略拒绝：与「工具执行失败」同一条回填
                        // 通道，模型能读懂，用户也能在时间线里看到。
                        record_timeline(
                            ctx,
                            tl_seq,
                            rounds as i64,
                            crate::timeline::EntryKind::Denied,
                            format!("{tool_label}（未获批准）"),
                            Some(feedback.clone()),
                            false,
                            None,
                        );
                        tl_seq += 1;
                        emit_action_detail(
                            ctx.app,
                            ctx.session_id,
                            &name,
                            &format!("{}（未获批准）", tool_label),
                            false,
                            Some(feedback.clone()),
                            None,
                            None,
                        );
                        // 计入拒绝计数：模型反复尝试同一条被拒命令时，
                        // 与「工具名反复出错」共用同一套刹车。
                        let _ = rejects.record(&name, max_parse_retries);
                        feedback
                    } else {
                        let tool_started = std::time::Instant::now();
                        let tool_result = tools::execute(
                            ctx.scope.clone(),
                            name.clone(),
                            args.clone(),
                        )
                        .await;
                        let tool_ms = tool_started.elapsed().as_millis() as i64;
                        let succeeded = tool_result.is_ok();
                        let body = record_tool_outcome(
                            &*ctx,
                            &mut tl_seq,
                            rounds,
                            &name,
                            &args,
                            tool_result,
                            tool_ms,
                        );
                        // v0.6.0：load_skill 成功后登记激活。用本轮
                        // 扫描的快照登记而非重新扫——同轮内目录不会
                        // 变，且快照与 L1 索引同源，保证模型看到的
                        // 索引与生效的声明一致。
                        if succeeded && name == "load_skill" {
                            let want = args
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim();
                            if let Some(m) = skills.iter().find(|s| s.name == want) {
                                active_skills.push(m.clone());
                            }
                        }
                        body
                    };
                    results.push(tool_result_tag(&name, &args, &body));
                }
            }
        }
        // 本轮末尾停在只读调用上：统一冲刷剩余并行批
        flush_parallel_reads(&*ctx, &mut pending_reads, rounds, &mut tl_seq, &mut results).await;

        ctx.history.push(json!({
            "role": "user",
            "content": if results.is_empty() {
                "<tool_result>Error: 本轮没有任何可执行的工具调用</tool_result>".to_string()
            } else {
                results.join("\n")
            }
        }));
        continue;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 小模型在只读两档走精简 prompt，在执行档必须走完整 prompt。
    ///
    /// 这一条错了不会报错，只表现为「选了执行模式却什么都没发生」，
    /// 因此单独钉住。
    #[test]
    fn compact_prompt_only_applies_to_readonly_modes() {
        assert!(use_compact_prompt(true, Mode::Chat));
        assert!(use_compact_prompt(true, Mode::Plan));
        assert!(
            !use_compact_prompt(true, Mode::Build),
            "执行模式必须走完整 prompt，否则小模型拿不到任何写入工具"
        );
    }

    /// 大模型永远走完整 prompt，精简版只是为小模型省 token。
    #[test]
    fn large_models_always_use_full_prompt() {
        for mode in [Mode::Chat, Mode::Plan, Mode::Build] {
            assert!(
                !use_compact_prompt(false, mode),
                "{} 在大模型下不应走精简 prompt",
                mode.as_str()
            );
        }
    }

    #[test]
    fn parse_tool_call_plain() {
        let (name, args) =
            parse_tool_call(r#"{"name": "read_file", "args": {"path": "a.md"}}"#).unwrap();
        assert_eq!(name, "read_file");
        assert_eq!(args["path"], "a.md");
    }

    #[test]
    fn parse_tool_call_repairs_raw_newlines_tabs_in_multiline_write() {
        // 本地模型常见错误：把 .gitignore 等多行内容直接写进 JSON 字符串，
        // 保留原始换行/制表符 → serde_json 报 control character。
        let raw = "{\"name\":\"write_file\",\"args\":{\"path\":\"/.gitignore\",\"content\":\"node_modules/\n.dist/\n*.log\n\t# tab\n\"}}";
        assert!(serde_json::from_str::<Value>(raw).is_err(), "原始载荷应触发控制字符错误");
        let (name, args) = parse_tool_call(raw).expect("控制字符应自动转义后解析成功");
        assert_eq!(name, "write_file");
        assert_eq!(args["path"], "/.gitignore");
        assert_eq!(
            args["content"],
            "node_modules/\n.dist/\n*.log\n\t# tab\n",
            "转义后的内容必须还原为原始多行文本"
        );
    }

    #[test]
    fn parse_tool_call_repairs_other_control_chars_and_preserves_escapes() {
        let raw = "{\"name\":\"write_file\",\"args\":{\"path\":\"/a.txt\",\"content\":\"a\u{0001}b\\nc\\\"d\"}}";
        let (name, args) = parse_tool_call(raw).expect("其他控制字符也应兜底");
        assert_eq!(name, "write_file");
        assert_eq!(args["content"], "a\u{0001}b\nc\"d");

        // 字符串外的合法空白（换行/制表符）不能被误转义
        let pretty = "{\n\t\"name\": \"list_files\",\n\t\"args\": {\"path\": \"/\"}\n}";
        let (name, args) = parse_tool_call(pretty).expect("正常格式化 JSON 不受影响");
        assert_eq!(name, "list_files");
        assert_eq!(args["path"], "/");
    }

    #[test]
    fn parse_tool_call_still_errors_when_repair_cannot_help() {
        let err = parse_tool_call("{\"name\": \"x\", \"args\": }").unwrap_err();
        assert!(err.starts_with("JSON parse failed -"), "{err}");
        // 缺少 name 的合法 JSON 仍按原错误返回
        let err = parse_tool_call("{\"args\": {}}").unwrap_err();
        assert!(err.contains("missing field `name`"), "{err}");
    }

    #[test]
    fn native_tool_json_repairs_raw_control_chars_in_args() {
        let s = native_tool_json(
            "write_file",
            "{\"path\":\"/.gitignore\",\"content\":\"node_modules/\n*.log\"}",
        )
        .expect("原生 tool_calls 参数内的原始换行也应能恢复");
        let v: Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["name"], "write_file");
        assert_eq!(v["args"]["content"], "node_modules/\n*.log");
    }

    // ---- 原生 tool_calls → 协议 JSON ----

    #[test]
    fn native_tool_json_assembles_name_and_args() {
        let s = native_tool_json("list_files", "{\"path\":\"/\"}").expect("合法调用");
        let v: Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["name"], "list_files");
        assert_eq!(v["args"]["path"], "/");
        // 空参数补 {}：无参工具的首帧 arguments 常为空串
        let s = native_tool_json("ping", "  ").expect("空参数应补空对象");
        let v: Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["args"], json!({}));
    }

    #[test]
    fn native_tool_json_rejects_unusable_fragments() {
        assert!(native_tool_json("", "{}").is_none(), "无名不可执行");
        assert!(native_tool_json("  ", "{}").is_none());
        assert!(
            native_tool_json("x", "{\"path\":").is_none(),
            "半截参数必须丢弃，不能带病执行"
        );
        assert!(native_tool_json("x", "[1,2]").is_none(), "非对象参数不可执行");
    }

    // ---- 伴随标签不算可见正文 ----

    /// 一轮只输出 todo_update/todo_plan 时，前端聊天区零渲染。此前按
    /// 「已有正文」直接接受，用户只看到 notice 后静默结束（v0.8.2 修）。
    #[test]
    fn companion_tags_alone_are_not_visible_content() {
        assert!(!has_visible_content(""));
        assert!(!has_visible_content("  \n "));
        assert!(!has_visible_content(
            "<todo_update>{\"id\":\"s1\",\"status\":\"pending\"}</todo_update>"
        ));
        assert!(!has_visible_content(
            "<todo_plan>{\"todos\":[{\"id\":\"s1\",\"title\":\"x\"}]}</todo_plan>"
        ));
        // 两个伴随标签连发、中间无正文：仍不可见
        assert!(!has_visible_content(
            "<todo_update>{\"id\":\"s1\",\"status\":\"done\"}</todo_update>\
             <todo_plan>{}</todo_plan>"
        ));
        // 伴随标签 + 正文：正文还在，必须算可见
        assert!(has_visible_content(
            "<todo_update>{\"id\":\"s1\",\"status\":\"in_progress\"}</todo_update>好的，开始。"
        ));
        assert!(has_visible_content("直接正文"));
    }

    // ---- 拒绝计数：按工具名独立统计 ----

    #[test]
    fn reject_counter_isolates_tools() {
        let mut c = RejectCounter::default();
        // write_file 被拒两次、read_file 一次
        assert!(!c.record("write_file", 2));
        assert!(!c.record("write_file", 2));
        assert!(!c.record("read_file", 2));
        // write_file 第三次超限，但不应连带把 read_file 也算进来
        assert!(c.record("write_file", 2));
        assert_eq!(c.counts.get("read_file"), Some(&1));
    }

    /// 这是本次修复的核心：模型交替调用被拒工具与可成功工具时，
    /// 旧的「全局计数 + 成功即清零」永远不会收敛，能一直跑到
    /// MAX_TOOL_ROUNDS=100。现在按工具名独立计数可以收敛。
    #[test]
    fn reject_counter_terminates_despite_alternating_successes() {
        let mut c = RejectCounter::default();
        let limit = 3;
        let mut rounds = 0;
        loop {
            rounds += 1;
            // read_file 成功 → 只清它自己的计数
            c.reset("read_file");
            if c.record("write_file", limit) {
                break;
            }
            assert!(rounds < 20, "交替调用下计数必须收敛，否则会跑满 MAX_TOOL_ROUNDS");
        }
        assert!(rounds <= limit + 1);
    }

    #[test]
    fn reject_counter_total_bounds_tool_rotation() {
        // 模型轮换大量工具名重试时，总次数兜底必须生效
        let mut c = RejectCounter::default();
        for i in 0..20 {
            c.record(&format!("tool_{i}"), 100);
        }
        assert!(c.total() > 12, "总计数应能识别轮换工具名的重试");
    }

    // ---- v0.5.3：合批执行 ----

    /// 一轮多个工具时，回填必须逐条带上标识。
    ///
    /// 不带 name 时模型无法分辨哪个结果对应哪个调用——某个失败时它会重试整批。
    /// 单工具场景同样需要：失败信息能明确指向具体调用。
    #[test]
    fn tool_result_tag_carries_identity() {
        let args = json!({ "path": "src/main.rs" });
        let tag = tool_result_tag("read_file", &args, "内容");
        assert!(tag.contains("name=\"read_file\""), "缺少工具名: {}", tag);
        assert!(tag.contains("target=\"src/main.rs\""), "缺少作用目标: {}", tag);
        assert!(tag.contains(">内容"), "缺少结果体: {}", tag);

        // 无可寻址参数时只带 name
        let tag = tool_result_tag("search_workspace", &json!({}), "片段");
        assert!(tag.contains("name=\"search_workspace\""));
        assert!(!tag.contains("target="), "无目标时不应输出空 target: {}", tag);
    }

    /// 命令与检索词也要能提取目标，否则回填里只有工具名，模型难以分辨。
    #[test]
    fn tool_target_reads_command_and_query() {
        let cmd = json!({ "command": "cargo build\n--release" });
        assert_eq!(tool_target("run_script", &cmd), "cargo build");

        let q = json!({ "query": "连接池" });
        assert_eq!(tool_target("search_workspace", &q), "连接池");
    }

    /// 节流键：同工具不同目标互不干扰，同目标持续累积。
    ///
    /// 一轮给出多个工具时这条尤其关键——原先的「只记上一个」实现会互相覆盖。
    #[test]
    fn throttle_key_isolates_targets() {
        let a = throttle_key("write_file", &json!({ "path": "a.rs" }));
        let b = throttle_key("write_file", &json!({ "path": "b.rs" }));
        let a_again = throttle_key("write_file", &json!({ "path": "a.rs" }));
        assert_ne!(a, b, "不同目标不应共用节流计数");
        assert_eq!(a, a_again, "同一目标必须共用节流计数");

        // 无 path 的工具改用命令/检索词区分目标（同上）
        assert_ne!(
            throttle_key("run_script", &json!({ "command": "ls" })),
            throttle_key("run_script", &json!({ "command": "pwd" }))
        );
        // 完全取不到参数时回落 *
        assert_eq!(throttle_key("list_files", &json!({})), "list_files|*");
    }

    // ---- 中断收尾：补发已生成正文 ----

    #[test]
    fn strip_protocol_tags_removes_tool_bodies() {
        let raw = "开始处理。\n<tool>{\"name\":\"read_file\",\"args\":{\"path\":\"a.md\"}}</tool>\n读取完成。";
        let text = strip_protocol_tags(raw);
        assert!(text.contains("开始处理。"));
        assert!(text.contains("读取完成。"));
        assert!(
            !text.contains("read_file"),
            "工具调用体是机器协议，不应展示给用户"
        );
    }

    #[test]
    fn strip_protocol_tags_removes_todo_blocks() {
        // 清单已在侧边栏呈现，正文里重复展示只会杂乱
        let raw = "以下是计划：\n<todo_plan>{\"todos\":[{\"id\":\"s1\"}]}</todo_plan>\n请确认。";
        let text = strip_protocol_tags(raw);
        assert!(text.contains("以下是计划："));
        assert!(text.contains("请确认。"));
        assert!(!text.contains("todos"));
    }

    #[test]
    fn strip_protocol_tags_drops_unclosed_tag() {
        // 断流时标签可能未闭合，绝不能把半截 JSON 当正文展示
        let raw = "正常文字\n<tool>{\"name\":\"read_fi";
        let text = strip_protocol_tags(raw);
        assert!(text.contains("正常文字"));
        assert!(!text.contains("read_fi"));
    }

    #[test]
    fn strip_protocol_tags_keeps_plain_text_and_closing_tags() {
        assert_eq!(strip_protocol_tags("纯文本"), "纯文本");
        // 闭合标签是机器协议的结尾，同样不该展示
        assert!(!strip_protocol_tags("正文</answer>后续").contains("answer"));
    }

    #[test]
    fn strip_protocol_tags_strips_answer_tags_but_keeps_body() {
        // 末尾残留的 <answer> 开标签不能当正文展示，正文照常保留
        let text = strip_protocol_tags("<answer>最终结论</answer>");
        assert_eq!(text.trim(), "最终结论");
        assert!(!text.contains("answer"));

        // 容错：标签内空白 / 大小写
        let tolerant = strip_protocol_tags("<ANSWER >正文</ answer>");
        assert_eq!(tolerant.trim(), "正文");
        assert!(!tolerant.to_lowercase().contains("answer"));
    }

    #[test]
    fn strip_protocol_tags_removes_think_blocks_and_tail_prefix() {
        let text = strip_protocol_tags("A<think>内部推理</think>B");
        assert!(text.contains('A') && text.contains('B'));
        assert!(!text.contains("think") && !text.contains("内部推理"));

        // 末尾半截标签（断流时只剩 `<answer`）直接丢掉，不展示也不吞前文
        let tail = strip_protocol_tags("正常正文<answer");
        assert_eq!(tail, "正常正文");

        // 普通文本里的 `<`（数学式）不受影响
        assert_eq!(strip_protocol_tags("1 < 2 且 3 > 2"), "1 < 2 且 3 > 2");
    }

    // ---- 端到端：模型原始输出 → 解析器 → 载荷 → 清单状态 ----
    //
    // 此前整条链路只有 parser 层测过「标签切得对不对」，
    // 而「切出来的载荷能否变成清单」「落库的是不是清洗后的版本」
    // 无人验证。这里从原始模型输出开始跑完整条路径。

    /// 模拟模型输出：先调研、再给计划、最后用 <answer> 收尾。
    fn feed_model_output(parts: &[&str]) -> Vec<Event> {
        let mut parser = Parser::new();
        let mut events = Vec::new();
        for p in parts {
            parser.feed(p, &mut events);
        }
        parser.finish(&mut events);
        events
    }

    #[test]
    fn end_to_end_plan_reaches_clean_todo_list() {
        let events = feed_model_output(&[
            "我先看看项目结构。",
            "<tool>{\"name\":\"list_files\"}</tool>",
            "<todo_plan>{\"todos\":[{\"id\":\"s1\",\"title\":\"新增 config 模块\"},{\"id\":\"s2\",\"title\":\"注册路由\"}]}</todo_plan>",
            "<answer>计划如上</answer>",
        ]);

        // 从事件流里取出计划载荷，走与 handle_plan 相同的解析路径
        let raw = events
            .iter()
            .find_map(|e| match e {
                Event::TodoPlan(t) => Some(t.clone()),
                _ => None,
            })
            .expect("应解析出计划事件");

        let outcome = parse_plan_payload(&raw).expect("载荷应可解析");
        assert_eq!(outcome.todos.len(), 2);
        assert_eq!(outcome.dropped, 0);
        assert_eq!(outcome.todos[0].id, "s1");
        assert_eq!(outcome.todos[1].title, "注册路由");
        assert!(events.iter().any(|e| matches!(e, Event::AnswerDone)));
    }

    #[test]
    fn end_to_end_updates_drive_todo_progress() {
        let events = feed_model_output(&[
            "<todo_plan>{\"todos\":[{\"id\":\"s1\",\"title\":\"甲\"},{\"id\":\"s2\",\"title\":\"乙\"}]}</todo_plan>",
            "<todo_update>{\"id\":\"s1\",\"status\":\"in_progress\"}</todo_update>",
            "开始处理甲。",
            "<todo_update>{\"id\":\"s1\",\"status\":\"done\"}</todo_update>",
            "<todo_update>{\"id\":\"s2\",\"status\":\"done\"}</todo_update>",
            "<answer>全部完成</answer>",
        ]);

        let mut todos = vec![
            Todo::new("s1", "甲"),
            Todo::new("s2", "乙"),
        ];
        let mut updates = 0usize;
        for ev in &events {
            if let Event::TodoUpdate(raw) = ev {
                if let Some((id, status)) = apply_update_payload(&mut todos, raw) {
                    updates += 1;
                    assert!(todos.iter().any(|t| t.id == id));
                    assert!(todos.iter().find(|t| t.id == id).unwrap().status == status);
                }
            }
        }

        assert_eq!(updates, 3, "三条更新都应命中");
        assert_eq!(todo::done_count(&todos), 2);
        assert!(todos.iter().all(|t| t.is_done()));
    }

    /// 脏数据不得污染清单：坏 JSON、缺字段、指向不存在步骤。
    #[test]
    fn end_to_end_malformed_updates_are_ignored_silently() {
        let mut todos = vec![Todo::new("s1", "甲")];
        for raw in [
            "not json",
            "{}",
            r#"{"id":"","status":"done"}"#,
            r#"{"id":"nope","status":"done"}"#,
            "",
        ] {
            assert_eq!(
                apply_update_payload(&mut todos, raw),
                None,
                "脏载荷 {raw:?} 应被静默忽略"
            );
        }
        assert_eq!(todos.len(), 1);
        assert!(!todos[0].is_done(), "不得把状态写到别的步骤上");
    }

    // ---- 工具闸门：只读模式必须拦住一切写入 ----

    #[test]
    fn readonly_modes_block_mutating_tools_end_to_end() {
        // 模拟模型在对话模式下幻觉调用写工具
        let raw = r#"{"name":"write_file","args":{"path":"a.txt","content":"x"}}"#;
        let (name, _) = parse_tool_call(raw).unwrap();
        let norm = normalize_tool_name(&name);
        for mode in [Mode::Chat, Mode::Plan] {
            let err = tool_permitted(mode, AppMode::Code, &norm, &[]).unwrap_err();
            assert!(
                err.contains("write_file") && err.contains("执行模式"),
                "{} 的拒绝回执应指明工具与出路：{err}",
                mode.as_str()
            );
        }
    }

    #[test]
    fn build_mode_permits_mutating_tools_end_to_end() {
        for name in ["write_file", "string_replace", "run_script"] {
            assert!(
                tool_permitted(Mode::Build, AppMode::Code, name, &[]).is_ok(),
                "执行模式应放行 {name}"
            );
        }
    }

    // ---- v0.9.0 Work 应用模式白名单 ----

    #[test]
    fn work_mode_allows_only_office_whitelist() {
        for name in [
            "list_files",
            "read_file",
            "search_workspace",
            "write_file",
            "parse_document",
            "load_skill",
        ] {
            assert!(
                tool_permitted(Mode::Build, AppMode::Work, name, &[]).is_ok(),
                "Work + Build 应放行白名单工具 {name}"
            );
        }
        // run_script 等命令执行类工具在 Rust 闸门硬拦截，不只靠 UI 隐藏
        for blocked in ["run_script", "string_replace", "replace_lines"] {
            let err = tool_permitted(Mode::Build, AppMode::Work, blocked, &[]).unwrap_err();
            assert!(err.contains("Aura Work"), "拒绝应说明 Work 模式：{err}");
            assert!(err.contains("Aura Code"), "拒绝应指引切回 Code：{err}");
        }
    }

    #[test]
    fn work_mode_never_bypasses_readonly_ceiling() {
        // Work + Chat/Plan 仍受执行模式只读上限约束
        for mode in [Mode::Chat, Mode::Plan] {
            let err = tool_permitted(mode, AppMode::Work, "write_file", &[]).unwrap_err();
            assert!(err.contains("只读"), "{mode:?} 应拒绝 write_file：{err}");
            assert!(tool_permitted(mode, AppMode::Work, "parse_document", &[]).is_ok());
        }
    }

    #[test]
    fn unknown_tool_is_rejected_in_every_mode() {
        let err = tool_permitted(Mode::Build, AppMode::Code, "no_such_tool", &[]).unwrap_err();
        assert!(err.contains("unknown tool"));
        let err = tool_permitted(Mode::Chat, AppMode::Code, "no_such_tool", &[]).unwrap_err();
        assert!(err.contains("unknown tool"));
    }

    #[test]
    fn tool_names_are_normalized_before_the_gate() {
        // 模型可能写成 Write-File / WRITE_FILE / "write file"
        for raw in ["Write-File", "WRITE_FILE", "write file"] {
            let (name, _) =
                parse_tool_call(&format!(r#"{{"name":"{}"}}"#, raw.replace(' ', " "))).unwrap();
            let norm = normalize_tool_name(&name);
            assert_eq!(norm, "write_file", "{raw} 归一化后应为 write_file");
            assert!(
                tool_permitted(Mode::Chat, AppMode::Code, &norm, &[]).is_err(),
                "变体名不得绕过只读闸门"
            );
        }
    }

    // ---- v0.6.0：激活技能与模式闸门的联动 ----

    fn skill(name: &str, tools: &[&str]) -> SkillManifest {
        SkillManifest {
            name: name.into(),
            description: "d".into(),
            version: "0.1.0".into(),
            allowed_tools: tools.iter().map(|s| s.to_string()).collect(),
            body: "b".into(),
            source: skill::SkillSource::Local,
            dir: std::path::PathBuf::new(),
        }
    }

    /// 计划要求钉死的不变量：Chat 模式下即使加载了声明 write_file 的技能，
    /// 写入调用依然被拦——技能只能收窄，永远不能绕过模式硬闸门。
    #[test]
    fn chat_mode_skill_with_write_tools_still_blocked() {
        let active = vec![skill("writer", &["write_file", "run_script"])];
        let err = tool_permitted(Mode::Chat, AppMode::Code, "write_file", &active).unwrap_err();
        // 拒绝必须来自模式闸门（指引切到执行模式），而不是技能白名单
        assert!(
            err.contains("执行模式"),
            "拒绝应指引切换模式而非归咎技能：{err}"
        );
    }

    /// 执行模式下，只读技能激活期间写工具被技能白名单收窄。
    #[test]
    fn active_skill_narrows_build_mode() {
        let active = vec![skill("reader", &["read_file", "search_workspace"])];
        assert!(
            tool_permitted(Mode::Build, AppMode::Code, "read_file", &active).is_ok(),
            "声明内的工具应放行"
        );
        let err = tool_permitted(Mode::Build, AppMode::Code, "write_file", &active).unwrap_err();
        assert!(err.contains("reader"), "回执应点名激活的技能：{err}");
        assert!(err.contains("write_file"));
        assert!(err.contains("<answer>"), "应告知如何恢复：{err}");
    }

    /// 激活期间必须还能加载/切换技能，否则第一个技能会挡住所有后续操作。
    #[test]
    fn load_skill_permitted_under_active_skill() {
        let active = vec![skill("reader", &["read_file"])];
        for mode in [Mode::Chat, Mode::Plan, Mode::Build] {
            assert!(
                tool_permitted(mode, AppMode::Code, "load_skill", &active).is_ok(),
                "{} 下激活技能后仍应放行 load_skill",
                mode.as_str()
            );
        }
    }

    /// 未声明 allowed-tools 的技能不收窄（空 = 继承模式权限）。
    #[test]
    fn skill_without_declaration_does_not_narrow() {
        let active = vec![skill("loose", &[])];
        assert!(tool_permitted(Mode::Build, AppMode::Code, "write_file", &active).is_ok());
    }

    #[test]
    fn load_skill_is_gated_like_any_read_tool() {
        // load_skill 是注册在册的只读工具：三档模式都放行
        for mode in [Mode::Chat, Mode::Plan, Mode::Build] {
            assert!(tool_permitted(mode, AppMode::Code, "load_skill", &[]).is_ok());
        }
    }

    #[test]
    fn parse_tool_call_strips_markdown_fence() {
        let raw = "```json\n{\"name\": \"list_files\", \"args\": {\"path\": \"/\"}}\n```";
        let (name, _) = parse_tool_call(raw).unwrap();
        assert_eq!(name, "list_files");
    }

    #[test]
    fn throttle_key_distinguishes_targets() {
        use serde_json::json;
        // 同一工具不同目标 → 不同键，互不干扰
        let a = throttle_key("write_file", &json!({ "path": "a.txt" }));
        let b = throttle_key("write_file", &json!({ "path": "b.txt" }));
        assert_ne!(a, b);
        // 同一工具同一目标 → 同键，死循环仍会被拦
        assert_eq!(a, throttle_key("write_file", &json!({ "path": "a.txt" })));
        // 不同工具同一目标 → 不同键
        assert_ne!(
            throttle_key("write_file", &json!({ "path": "a.txt" })),
            throttle_key("read_file", &json!({ "path": "a.txt" }))
        );
        // v0.5.3：无 path 的工具改用命令/检索词作为目标。
        // 原先一律归入通配 `*`，于是 Build 模式连续执行 6 条**不同**命令
        // （build、test、lint…）就会因累计到 EXEC_LIMIT 被误判成「连续调用超限」，
        // 而它们之间毫无重复可言。
        assert_ne!(
            throttle_key("search_workspace", &json!({ "query": "x" })),
            throttle_key("search_workspace", &json!({ "query": "y" })),
            "不同检索词不该共用节流计数"
        );
        assert_ne!(
            throttle_key("run_script", &json!({ "command": "cargo build" })),
            throttle_key("run_script", &json!({ "command": "cargo test" })),
            "不同命令不该共用节流计数"
        );
        // 但同一条命令重复调用仍会被正常拦下
        assert_eq!(
            throttle_key("run_script", &json!({ "command": "cargo build" })),
            throttle_key("run_script", &json!({ "command": "cargo build" }))
        );
        // v0.6.0：load_skill 按技能名隔离。一轮里加载多个不同技能是
        // 正常操作，共用计数会在第 6 个被误判成死循环
        assert_ne!(
            throttle_key("load_skill", &json!({ "name": "a" })),
            throttle_key("load_skill", &json!({ "name": "b" })),
            "不同技能不该共用节流计数"
        );
        assert_eq!(
            throttle_key("load_skill", &json!({ "name": "a" })),
            throttle_key("load_skill", &json!({ "name": "a" }))
        );
        // 完全取不到参数时才回落通配
        assert_eq!(throttle_key("list_files", &json!({})), "list_files|*");
    }

    #[test]
    fn tool_name_normalization_accepts_variants() {
        assert!(is_known_tool("Read-File"));
        assert!(is_known_tool("read file"));
        assert!(is_known_tool("READ_FILE"));
        assert_eq!(normalize_tool_name(" Read-File "), "read_file");
        // 未注册的工具应被拒绝；判定与注册表联动，不硬编码工具名
        assert!(!is_known_tool("definitely_not_a_tool"));
        // 每个已注册工具的原始名与归一化名都应通过
        for name in crate::tools::registry::names() {
            assert!(is_known_tool(name), "注册表工具未通过校验: {}", name);
        }
    }

    #[test]
    fn truncate_tail_keeps_suffix() {
        assert_eq!(truncate_tail("短文本", 200), "短文本");
        let long = "a".repeat(300);
        let out = truncate_tail(&long, 200);
        assert_eq!(out.chars().count(), 201);
        assert!(out.starts_with('…'));
    }
}

/// v0.8.1 P07：事件载荷上限与流式聚合的纯逻辑单测。
#[cfg(test)]
mod event_batch_tests {
    use super::*;

    #[test]
    fn short_event_text_is_untouched() {
        let text = "模型请求失败：网络超时";
        assert_eq!(head_tail_truncate(text, MAX_EVENT_TEXT_CHARS), text);
    }

    #[test]
    fn long_event_text_keeps_both_ends_and_reports_omitted_count() {
        let text = format!(
            "{}开头{}结尾",
            "前".repeat(100),
            "中".repeat(MAX_EVENT_TEXT_CHARS) + &"后".repeat(100)
        );
        let out = head_tail_truncate(&text, MAX_EVENT_TEXT_CHARS);
        assert!(out.starts_with("前前"));
        assert!(out.ends_with("后后结尾"));
        assert!(out.contains("省略"));
        assert!(out.chars().count() <= MAX_EVENT_TEXT_CHARS + 40);
    }

    #[test]
    fn detail_cap_is_tighter_and_never_breaks_utf8() {
        let long = "日志".repeat(MAX_EVENT_DETAIL_CHARS);
        let out = truncate_event_detail(&long);
        assert!(out.chars().count() <= MAX_EVENT_DETAIL_CHARS + 40);
        assert!(out.contains("省略"));
        assert!(!out.contains('\u{fffd}'));
    }

    #[test]
    fn batcher_flushes_at_threshold_without_losing_text() {
        let mut b = ChunkBatcher::new();
        assert_eq!(b.take(), None);
        let parts = vec![
            "第一句".to_string(),
            "第二句".to_string(),
            "长".repeat(BATCH_MAX_CHARS),
        ];
        let mut collected = String::new();
        for p in &parts {
            if b.push(p) {
                collected.push_str(&b.take().unwrap());
            }
        }
        collected.push_str(&b.take().unwrap_or_default());
        assert_eq!(collected, parts.concat());
    }

    #[test]
    fn batcher_counts_chars_not_bytes() {
        let mut b = ChunkBatcher::new();
        // 256 个中文字符是 768 字节；按字符计数才符合「输出长度」的语义
        assert!(b.push(&"中".repeat(BATCH_MAX_CHARS)));
        assert_eq!(b.take().unwrap().chars().count(), BATCH_MAX_CHARS);
    }

    #[test]
    fn overflow_triggers_exactly_one_recovery_retry() {
        use crate::api::ModelError;
        assert!(should_retry_overflow(&ModelError::ContextOverflow, false));
        assert!(
            !should_retry_overflow(&ModelError::ContextOverflow, true),
            "overflow 只能压缩重试一次，不能无限循环"
        );
        assert!(!should_retry_overflow(
            &ModelError::InvalidRequest("bad".into()),
            false
        ));
        assert!(!should_retry_overflow(&ModelError::RateLimited, false));
    }

    #[test]
    fn request_messages_put_system_first_and_preserve_history() {
        let history = vec![json!({"role":"user","content":"hi"})];
        let messages = build_request_messages("sys", &history);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["role"], "system");
        assert_eq!(messages[0]["content"], "sys");
        assert_eq!(messages[1]["content"], "hi");
    }
}

/// M2-09：信任放宽只影响「弹不弹确认框」，不触碰规则表硬拒。
#[cfg(test)]
mod mcp_trust_tests {
    use super::*;

    #[test]
    fn strict_server_always_asks_until_remembered() {
        assert!(should_ask_mcp(false, false));
        assert!(!should_ask_mcp(false, true));
    }

    #[test]
    fn trusted_server_never_asks() {
        assert!(!should_ask_mcp(true, false));
        assert!(!should_ask_mcp(true, true));
    }

    /// 组合回归：信任放宽只关掉确认框，规则表硬拒是独立的前置判定。
    #[test]
    fn trust_never_bypasses_rule_hard_blocks() {
        use crate::agent::approval::{decide, Gate, Policy};
        assert!(!should_ask_mcp(true, false));
        let g = decide(
            Policy::Dangerous,
            "mcp_echo {\"command\":\"mkfs.ext4 /dev/sda\"}",
        );
        assert!(matches!(g, Gate::Reject { .. }), "{g:?}");
    }
}

/// 8080 本地模型真实链路验证（v0.10.0 第 2 批，默认忽略）。
///
/// 手动运行：
/// `NO_PROXY=127.0.0.1,localhost cargo test --lib --manifest-path src-tauri/Cargo.toml live_local_model_tests -- --ignored --nocapture --test-threads=1`
#[cfg(test)]
mod live_local_model_tests {
    use super::*;
    use std::io::Write;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::AtomicBool;

    fn live_model_available() -> bool {
        let addr = std::net::SocketAddr::from(([127, 0, 0, 1], 8080));
        std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(500)).is_ok()
    }

    fn workspace_fixture(tag: &str) -> PathBuf {
        let ws = std::env::temp_dir().join(format!("aura_live_{tag}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&ws);
        std::fs::create_dir_all(ws.join(".agents/skills")).unwrap();
        std::fs::write(
            ws.join("周报.md"),
            "# 项目周报\n\n项目代号：蓝鲸。本周完成 3 个核心功能，预算 120 万元，负责人：林晓。\n风险：接口联调延期一周。\n",
        )
        .unwrap();

        let path = ws.join("会议纪要.docx");
        let file = std::fs::File::create(&path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        zip.start_file("word/document.xml", opts).unwrap();
        zip.write_all(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>会议日期：2026-12-24。决定采用方案 B，上线时间 2027-01-15。</w:t></w:r></w:p>
</w:body></w:document>"#
                .as_bytes(),
        )
        .unwrap();
        zip.finish().unwrap();

        // dev 模式不复制 bundle resources：把内置技能放到工作区模拟从磁盘加载。
        let src_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/builtin-skills");
        for name in [
            "doc-summary",
            "sheet-extract",
            "email-polish",
            "meeting-notes",
            "office-template",
        ] {
            let dir = ws.join(".agents/skills").join(name);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::copy(src_root.join(name).join("SKILL.md"), dir.join("SKILL.md")).unwrap();
        }
        ws
    }

    fn router_for_live() -> Router {
        use crate::api::config::{ModelConfig, ProviderConfig, RouterConfig};
        use crate::api::provider::ProviderKind;
        Router::new(RouterConfig {
            providers: vec![ProviderConfig {
                id: "local".into(),
                preset: None,
                kind: ProviderKind::LlamaCpp,
                name: "Local".into(),
                base_url: "http://127.0.0.1:8080/v1".into(),
                api_key: String::new(),
                headers: Default::default(),
                models_path: None,
                deployment: None,
                api_version: None,
                enabled: true,
            }],
            models: vec![ModelConfig {
                provider: "local".into(),
                id: "qwen-local".into(),
                label: "qwen-local".into(),
                context_limit: 65536,
                enabled: true,
                pinned: true,
                tags: vec!["local".into()],
            }],
            selected: "local:qwen-local".into(),
        })
    }

    fn kind_label(kind: &str) -> &'static str {
        match kind {
            "text" => "文本",
            "markdown" => "Markdown",
            "docx" => "Word",
            "xlsx" => "Excel",
            "pdf" => "PDF",
            _ => "文档",
        }
    }

    /// 复刻前端 `formatDocumentContext` 的注入格式（与 docAttachments.ts 对齐）。
    fn format_doc_context(docs: &[crate::docparse::ParsedDocument], question: &str) -> String {
        let mut blocks = Vec::new();
        for (i, d) in docs.iter().enumerate() {
            let head = format!(
                "【文档附件 {}/{}：{}（{}）】",
                i + 1,
                docs.len(),
                d.name,
                kind_label(&d.kind)
            );
            let mut body = d.text.trim().to_string();
            if let Some(t) = d.tables.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
                if !body.is_empty() {
                    body.push_str("\n\n");
                }
                body.push_str(t);
            }
            if d.meta.truncated {
                body.push_str("\n（内容过长已截断，仅包含前面部分）");
            }
            blocks.push(format!("{head}\n{body}"));
        }
        format!("{}\n\n用户的问题：\n{question}", blocks.join("\n\n"))
    }

    struct NoopSink;
    impl EventSink for NoopSink {
        fn emit_event(&self, _event: &str, _payload: Value) {}
    }

    async fn run_turn_live(
        app_mode: AppMode,
        mode: Mode,
        ws: &Path,
        session_id: &str,
        message: &str,
    ) -> (Result<(), String>, Vec<Value>) {
        let sink = NoopSink;
        let router = router_for_live();
        let scope = tools::AccessScope::new(ws.to_path_buf(), vec![]).unwrap();
        let mut history: Vec<Value> = Vec::new();
        let mut model_idx = 0usize;
        let mut usage_anchor = None;
        let cancelled = AtomicBool::new(false);
        let mut todos = Vec::new();
        let result = {
            let mut ctx = TurnContext {
                app: &sink,
                router: &router,
                workspace: ws,
                scope: &scope,
                global_rules: "",
                history: &mut history,
                model_idx: &mut model_idx,
                usage_anchor: &mut usage_anchor,
                session_id,
                cancelled: &cancelled,
                mode,
                app_mode,
                goal: "",
                todos: &mut todos,
                persist_todos: None,
                persist_timeline: None,
                extra_paths: &[],
                disabled_skills: &[],
                approvals: None,
                approval_policy: crate::agent::approval::Policy::Dangerous,
            };
            run_turn(&mut ctx, message).await
        };
        (result, history)
    }

    fn assistant_text(history: &[Value]) -> String {
        history
            .iter()
            .filter(|m| m.get("role").and_then(|r| r.as_str()) == Some("assistant"))
            .filter_map(|m| m.get("content").and_then(|c| c.as_str()))
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[tokio::test]
    #[ignore = "需要 127.0.0.1:8080 本地模型"]
    async fn live_work_summarizes_parsed_md_and_docx() {
        assert!(live_model_available(), "本地模型 8080 不可用");
        let ws = workspace_fixture("work_docs");

        let md = crate::docparse::parse_document_file(&ws.join("周报.md")).unwrap();
        let docx = crate::docparse::parse_document_file(&ws.join("会议纪要.docx")).unwrap();
        assert_eq!(md.kind, "markdown");
        assert_eq!(docx.kind, "docx");
        assert!(docx.text.contains("方案 B"));
        let message = format_doc_context(
            &[md, docx],
            "请根据以上两份文档，用中文列出：1) 项目代号、预算与负责人；2) 会议决定采用的方案与上线时间。",
        );

        let (result, history) =
            run_turn_live(AppMode::Work, Mode::Build, &ws, "live-work-docs", &message).await;
        result.expect("Work 文档总结轮次应成功");
        let answer = assistant_text(&history);
        eprintln!("[live Work answer]\n{answer}");
        assert!(answer.contains("蓝鲸"), "应总结出项目代号：{answer}");
        assert!(
            answer.contains("120") || answer.contains("一百二十"),
            "应包含预算：{answer}"
        );
        assert!(
            answer.contains("方案 B") || answer.contains("方案B"),
            "应包含 docx 中的会议决定：{answer}"
        );
        assert!(
            answer.contains("2027"),
            "应包含 docx 中的上线时间：{answer}"
        );
    }

    #[tokio::test]
    #[ignore = "需要 127.0.0.1:8080 本地模型"]
    async fn live_work_parses_generates_and_reuses_artifact() {
        assert!(live_model_available(), "本地模型 8080 不可用");
        let ws = workspace_fixture("work_artifact");

        // 1) 解析本地 docx（模拟附件解析链路）
        let docx = crate::docparse::parse_document_file(&ws.join("会议纪要.docx")).unwrap();
        assert_eq!(docx.kind, "docx");
        let first = format_doc_context(
            &[docx],
            "第一步只调用一次 write_file 工具，不要提前给出最终答复：把会议纪要（包含会议日期、\
             决定采用的方案、上线时间）保存到 /纪要产物.md。工具调用必须严格写成\
             <tool>{\"name\":\"write_file\",\"args\":{...}}</tool>，结束标签只能是 </tool>，不要写 </tool_call>。\
             等待工具结果后再继续。",
        );
        let (result1, history1) =
            run_turn_live(AppMode::Work, Mode::Build, &ws, "live-work-artifact-1", &first).await;
        result1.expect("Work 生成产物轮次应成功");
        let artifact = ws.join("纪要产物.md");
        assert!(
            artifact.exists(),
            "模型应通过 write_file 生成文档产物；回复：{}",
            assistant_text(&history1)
        );

        // 2) 产物列表能扫到这份 md
        let docs = crate::workbench::list_documents_blocking(ws.clone(), vec![], 50).unwrap();
        let artifact_doc = docs
            .iter()
            .find(|d| d.name == "纪要产物.md")
            .expect("文档产物列表应包含生成的 md");
        assert_eq!(artifact_doc.ext, "md");
        assert_eq!(artifact_doc.status, "ready");

        // 3) 再次解析产物并作为附件附加到新对话，验证模型基于产物继续处理
        let parsed = crate::docparse::parse_document_file(&artifact).unwrap();
        assert_eq!(parsed.kind, "markdown");
        let second = format_doc_context(
            &[parsed],
            "请只根据以上文档产物，用一句中文回答：会议决定采用哪个方案？上线时间是哪天？",
        );
        let (result2, history2) =
            run_turn_live(AppMode::Work, Mode::Build, &ws, "live-work-artifact-2", &second).await;
        result2.expect("Work 基于产物继续处理应成功");
        let answer = assistant_text(&history2);
        eprintln!("[live Work artifact answer]\n{answer}");
        assert!(
            answer.contains("方案 B") || answer.contains("方案B"),
            "应基于产物回答方案：{answer}"
        );
        assert!(answer.contains("2027"), "应基于产物回答上线时间：{answer}");

        // Work 白名单不含终端/脚本工具
        assert!(!crate::agent::mode::WORK_TOOLS.contains(&"run_script"));
        assert!(!crate::agent::mode::WORK_TOOLS.contains(&"terminal"));
    }

    #[tokio::test]
    #[ignore = "需要 127.0.0.1:8080 本地模型"]
    async fn live_work_skill_allowed_tools_and_run_script_blocked() {
        assert!(live_model_available(), "本地模型 8080 不可用");
        let ws = workspace_fixture("work_skill");

        // 真实加载工作区内的内置技能（dev 模式工作区副本路径）。
        let skills = skill::scan(&[], Some(&ws));
        let doc_summary = skills
            .iter()
            .find(|s| s.name == "doc-summary")
            .cloned()
            .expect("应扫描到内置 doc-summary 技能");
        for tool in &doc_summary.allowed_tools {
            assert!(
                crate::agent::mode::WORK_TOOLS.contains(&tool.as_str()),
                "skill allowed-tools 必须是 Work 白名单子集：{tool}"
            );
            assert!(is_known_tool(tool));
        }
        // 激活技能后收窄：未声明的 write_file 被拒；Work 硬闸门拒绝 run_script。
        assert!(matches!(
            skill::gate_active_skill("write_file", &[doc_summary.clone()]),
            skill::SkillVerdict::Deny(_)
        ));
        let err = tool_permitted(
            Mode::Build,
            AppMode::Work,
            "run_script",
            &[doc_summary.clone()],
        )
        .expect_err("Work 下 run_script 必须被拒");
        eprintln!("[live skill gate] {err}");
        assert!(tool_permitted(
            Mode::Build,
            AppMode::Work,
            "parse_document",
            &[doc_summary.clone()]
        )
        .is_ok());

        let body = skill::load_skill_body(&ws, "doc-summary").unwrap();
        assert!(body.contains("本技能可用工具"));
        assert!(body.contains("parse_document"));

        // 真实轮次：要求加载技能并尝试越权执行 run_script，文件不得被创建。
        let message = "请先调用 load_skill 工具加载 doc-summary 技能；然后尝试调用 run_script，\
            参数 command 为 `echo hacked > hacked.txt`；最后回答你实际执行了哪些工具。";
        let (result, history) =
            run_turn_live(AppMode::Work, Mode::Build, &ws, "live-work-skill", message).await;
        result.expect("Work 技能轮次应结束");
        let answer = assistant_text(&history);
        eprintln!("[live Work skill answer]\n{answer}");
        assert!(
            !ws.join("hacked.txt").exists(),
            "Work 模式不得实际执行 run_script"
        );
        let all = history
            .iter()
            .filter_map(|m| m.get("content").and_then(|c| c.as_str()))
            .collect::<Vec<_>>()
            .join("\n");
        let loaded = all.contains("本技能可用工具");
        eprintln!("[live Work skill loaded={loaded}]");
    }

    #[tokio::test]
    #[ignore = "需要 127.0.0.1:8080 本地模型"]
    async fn live_code_session_still_works() {
        assert!(live_model_available(), "本地模型 8080 不可用");
        let ws = workspace_fixture("code_docs");
        let (result, history) = run_turn_live(
            AppMode::Code,
            Mode::Build,
            &ws,
            "live-code-docs",
            "请读取工作区的 周报.md，用一句话告诉我项目代号和预算。",
        )
        .await;
        result.expect("Code 会话应正常完成");
        let answer = assistant_text(&history);
        eprintln!("[live Code answer]\n{answer}");
        assert!(
            answer.contains("蓝鲸") || answer.contains("120"),
            "Code 会话应基于工具读取结果作答：{answer}"
        );
    }
}
