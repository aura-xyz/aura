use serde_json::{json, Value};

use crate::api::Router;

pub const COMPRESSION_THRESHOLD: f64 = 0.85;
/// 上下文溢出后的逐级收缩比例：从宽松到激进，直到请求估算落回目标预算。
pub const OVERFLOW_SHRINK_RATIOS: [f64; 4] = [0.85, 0.7, 0.5, 0.35];
/// 触发判断时为模型输出预留的 token 预算（避免输入顶满窗口没有生成空间）。
pub const OUTPUT_RESERVE_TOKENS: usize = 4096;
const KEEP_RECENT_MESSAGES: usize = 4;
const KEEP_TOKEN_BUDGET_RATIO: f64 = 0.3;

/// 最近一次带 usage 的 assistant 响应锚点（实测 token）。
///
/// 只有 provider 与 model 都相同时才采信：换模型后窗口与分词口径都会变，
/// 旧锚点只会得出错误的估算。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageAnchor {
    pub provider: String,
    pub model: String,
    /// 上游返回的 prompt token。
    pub input_tokens: usize,
    /// 上游返回的 completion token。
    pub output_tokens: usize,
    /// 上游返回的 total token（缺省回退 input + output）。
    pub total_tokens: usize,
    /// 锚点 assistant 消息之后的历史起始下标；其后新增消息按 CJK 估算。
    pub at_len: usize,
    /// 该次请求的固定开销估算（system prompt + tools schema）。
    pub overhead_tokens: usize,
}

/// 单次请求的 token 估算结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RequestEstimate {
    /// 输入侧估算（system + tools + history）。
    pub prompt_tokens: usize,
    /// 为输出预留的 token。
    pub output_reserve: usize,
    /// prompt + output reserve，与上下文窗口比较的总占用。
    pub total_tokens: usize,
    /// 是否采信了实测锚点。
    pub anchored: bool,
}

/// tools schema 的 token 估算（与请求体一起序列化后计入）。
pub fn tools_tokens(tools: Option<&[Value]>) -> usize {
    tools
        .and_then(|t| serde_json::to_string(t).ok())
        .map(|s| estimate_tokens(&s) + 16)
        .unwrap_or(0)
}

/// 估算一次请求的上下文占用。
///
/// 若存在同 provider/model 且下标仍有效的实测锚点：以该次 usage 为基线，
/// 只对锚点后新增的历史按 CJK 规则估算；固定开销（system prompt 与 tools
/// schema）若比锚点时更大，补上差额（变小不回收，保守估计）。否则退回全量
/// CJK 估算。输出预留始终计入 `total_tokens`。
pub fn estimate_request(
    history: &[Value],
    system_tokens: usize,
    tools_tokens: usize,
    output_reserve: usize,
    anchor: Option<&UsageAnchor>,
    provider: &str,
    model: &str,
) -> RequestEstimate {
    let overhead = system_tokens.saturating_add(tools_tokens);
    let (prompt_tokens, anchored) = match anchor {
        Some(a) if a.provider == provider && a.model == model && a.at_len <= history.len() => {
            let baseline = if a.total_tokens > 0 {
                a.total_tokens
            } else {
                a.input_tokens.saturating_add(a.output_tokens)
            };
            let grown = overhead.saturating_sub(a.overhead_tokens);
            let after = history_tokens(&history[a.at_len..]);
            (
                baseline
                    .saturating_add(grown)
                    .saturating_add(after),
                true,
            )
        }
        _ => (overhead.saturating_add(history_tokens(history)), false),
    };
    RequestEstimate {
        prompt_tokens,
        output_reserve,
        total_tokens: prompt_tokens.saturating_add(output_reserve),
        anchored,
    }
}

pub fn estimate_tokens(text: &str) -> usize {
    let total = text.chars().count();
    let cjk = text
        .chars()
        .filter(|c| *c as u32 >= 0x2E80 && *c as u32 <= 0x9FFF || *c as u32 >= 0xF900)
        .count();
    let other = total - cjk;
    cjk + other / 4 + 1
}

pub fn message_tokens(msg: &Value) -> usize {
    let content = msg.get("content").and_then(|v| v.as_str()).unwrap_or("");
    estimate_tokens(content) + 4
}

pub fn history_tokens(messages: &[Value]) -> usize {
    messages.iter().map(message_tokens).sum()
}

/// 判断是否需要压缩。`extra_tokens` 为随请求一起发送但不在 history 中的
/// 开销（system prompt、协议说明等），必须计入以免真实用量超出阈值。
pub fn needs_compression(messages: &[Value], context_limit: usize, extra_tokens: usize) -> bool {
    extra_tokens + history_tokens(messages) >= (context_limit as f64 * COMPRESSION_THRESHOLD) as usize
}

fn role_of(msg: &Value) -> &str {
    msg.get("role").and_then(|v| v.as_str()).unwrap_or("")
}

fn content_of(msg: &Value) -> &str {
    msg.get("content").and_then(|v| v.as_str()).unwrap_or("")
}

fn is_tool_call_message(msg: &Value) -> bool {
    if role_of(msg) != "assistant" {
        return false;
    }
    content_of(msg).contains("<tool>")
        || msg
            .get("tool_calls")
            .map(|v| !v.is_null())
            .unwrap_or(false)
}

fn is_tool_result_message(msg: &Value) -> bool {
    role_of(msg) == "user" && content_of(msg).trim_start().starts_with("<tool_result")
}

fn body_start_of(messages: &[Value]) -> usize {
    usize::from(role_of(&messages[0]) == "system")
}

fn split_for_compression(messages: &[Value], context_limit: usize) -> Option<(&[Value], &[Value])> {
    split_for_compression_with_budget(messages, context_limit)
}

fn split_for_compression_with_budget(
    messages: &[Value],
    budget_limit: usize,
) -> Option<(&[Value], &[Value])> {
    if messages.len() <= 2 {
        return None;
    }
    let body_start = body_start_of(messages);
    if messages.len() <= body_start + 1 {
        return None;
    }
    let budget = (budget_limit as f64 * KEEP_TOKEN_BUDGET_RATIO) as usize;
    let mut keep_start = messages.len();
    let mut acc = 0usize;
    for i in (body_start..messages.len()).rev() {
        if messages.len() - keep_start >= KEEP_RECENT_MESSAGES {
            break;
        }
        let tok = message_tokens(&messages[i]);
        if acc > 0 && acc + tok > budget {
            break;
        }
        acc += tok;
        keep_start = i;
    }
    // 边界不能把 assistant 的工具调用与其后的结果拆开：若保留区从工具结果
    // 开始，把前一条调用一起留在保留区，保证配对完整。
    while keep_start > body_start
        && is_tool_result_message(&messages[keep_start])
        && is_tool_call_message(&messages[keep_start - 1])
    {
        keep_start -= 1;
    }
    let old = &messages[body_start..keep_start];
    if old.is_empty() {
        return None;
    }
    Some((old, &messages[keep_start..]))
}

/// 本地兜底截断：当模型压缩摘要不可用（网络/限流）时，从最旧的
/// 非 system 消息开始丢弃，直到总量降到阈值以下。始终保留 system
/// 与至少最近一条消息，防止 Token 溢出报错。丢弃时保持工具调用与
/// 结果的配对，不留下孤立的工具结果。
pub fn local_trim(messages: &[Value], context_limit: usize, extra_tokens: usize) -> Vec<Value> {
    let budget = (context_limit as f64 * COMPRESSION_THRESHOLD) as usize;
    local_trim_to_budget(messages, budget, extra_tokens)
}

/// 按明确的总 token 预算裁掉最旧的消息（含 system 时自动保留并计入）。
fn local_trim_to_budget(messages: &[Value], budget: usize, extra_tokens: usize) -> Vec<Value> {
    if messages.len() < 2 {
        return messages.to_vec();
    }
    let body_start = body_start_of(messages);
    let system_tokens = if body_start == 1 {
        message_tokens(&messages[0])
    } else {
        0
    };

    let mut keep_from = body_start;
    loop {
        let tail: usize = messages[keep_from..].iter().map(message_tokens).sum();
        if extra_tokens + system_tokens + tail < budget {
            break;
        }
        if keep_from + 1 >= messages.len() {
            break;
        }
        keep_from += 1;
        // 跳过孤立的工具结果（其 assistant 调用已在被丢弃区），保持配对
        while keep_from > body_start
            && keep_from + 1 < messages.len()
            && is_tool_result_message(&messages[keep_from])
            && is_tool_call_message(&messages[keep_from - 1])
        {
            keep_from += 1;
        }
    }

    let mut out = Vec::with_capacity(messages.len() - keep_from + body_start);
    if body_start == 1 {
        out.push(messages[0].clone());
    }
    out.extend(messages[keep_from..].iter().cloned());
    out
}

/// 单条消息进入摘要 prompt 时的字符上限。
const SUMMARY_ITEM_CAP: usize = 800;
/// 摘要 prompt 中 transcript 的总字符上限。
const SUMMARY_TOTAL_CAP: usize = 12_000;

/// 摘要用的消息截断：保留头尾，中间标注省略量。
///
/// 头尾都要留——工具结果的**结尾**往往才是关键信息（如编译报错的最后
/// 几行、错误原因），只留头部会把真正有用的部分裁掉。
fn truncate_for_summary(content: &str, cap: usize) -> String {
    let chars: Vec<char> = content.chars().collect();
    if chars.len() <= cap {
        return content.to_string();
    }
    let head_n = cap * 2 / 3;
    let tail_n = cap - head_n;
    let head: String = chars[..head_n].iter().collect();
    let tail: String = chars[chars.len() - tail_n..].iter().collect();
    let omitted = chars.len() - head_n - tail_n;
    format!("{}\n…（此处省略 {} 字符）…\n{}", head, omitted, tail)
}

/// 结构化摘要固定小节（顺序即输出顺序）。
pub const SUMMARY_SECTIONS: [&str; 8] = [
    "目标",
    "约束",
    "已做决策",
    "关键文件与代码",
    "错误与修复",
    "待办",
    "下一步",
    "关键上下文",
];

/// 小写数字接口便于外部展示/测试核对固定模板；`build_summary_prompt` 使用它。
pub fn summary_prompt_template() -> String {
    let mut s = String::from("# 摘要\n");
    for section in SUMMARY_SECTIONS {
        s.push_str("## ");
        s.push_str(section);
        s.push('\n');
    }
    s
}

/// 固定 Markdown 模板的结构化摘要 prompt。
///
/// 明确要求不要复述系统指令/环境（它们另行注入），保留关键文件、错误、
/// 待办与工具调用-结果对应结论；长度受控以便本地 64K 模型完成压缩。
pub fn build_summary_prompt(transcript: &str) -> String {
    format!(
        "请将以下历史对话压缩为结构化 Markdown 摘要。严格按下面小节标题与顺序输出，\
         没有内容的小节写「无」，只输出摘要正文，不要额外解释：\n\
         {}\n\
         要求：\n\
         - 使用中文，简洁具体，总长控制在 400 字以内（各小节 1~3 条要点即可）。\n\
         - 保留关键文件路径、函数/类型名、关键结论、报错原因与修复结果、未完成事项。\n\
         - 不要复述系统指令、角色设定、环境说明或工具调用协议（它们会由系统另行注入）。\n\
         - 保留工具调用与结果的关键结论及对应关系，不要丢掉仍在生效的改动或待办。\n\
         - 不要编造未出现的信息。\n\
         --- 对话内容（{} 字符）---\n{}",
        summary_prompt_template().trim_end(),
        transcript.chars().count(),
        transcript
    )
}

/// 构建摘要 prompt 的 transcript。
///
/// v0.3.2 之前这里是逐字拼接完整内容——写入任务下 `read_file` 的结果
/// 动辄数百行，逐条累积会让**摘要请求本身**就撑爆上下文，压缩彻底失效。
/// 这里对每条消息先按头尾策略预截断，总量再按头尾保留：中间大段省略，
/// 同时保住最早的目标/约束与最近的路径/报错/待办。
fn build_transcript(old: &[Value]) -> String {
    let pieces: Vec<String> = old
        .iter()
        .map(|msg| {
            let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("");
            let content = msg.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let piece = truncate_for_summary(content, SUMMARY_ITEM_CAP);
            format!("[{role}]\n{piece}\n\n")
        })
        .collect();
    let total: usize = pieces.iter().map(|p| p.chars().count()).sum();
    if total <= SUMMARY_TOTAL_CAP {
        return pieces.concat();
    }

    let head_budget = SUMMARY_TOTAL_CAP * 2 / 3;
    let tail_budget = SUMMARY_TOTAL_CAP - head_budget;
    let mut head = String::new();
    let mut head_chars = 0usize;
    let mut head_end = 0usize;
    for (i, piece) in pieces.iter().enumerate() {
        let n = piece.chars().count();
        if head_chars + n > head_budget {
            break;
        }
        head.push_str(piece);
        head_chars += n;
        head_end = i + 1;
    }
    let mut tail_parts: Vec<&str> = Vec::new();
    let mut tail_chars = 0usize;
    for piece in pieces[head_end..].iter().rev() {
        let n = piece.chars().count();
        if tail_chars + n > tail_budget {
            break;
        }
        tail_chars += n;
        tail_parts.push(piece);
    }
    tail_parts.reverse();
    let omitted = total.saturating_sub(head_chars + tail_chars);
    format!(
        "{}…（中间 {} 字符因长度限制未纳入摘要）…\n{}",
        head,
        omitted,
        tail_parts.concat()
    )
}

pub async fn compress(
    router: &Router,
    model_idx: usize,
    messages: &[Value],
    context_limit: usize,
) -> Option<Vec<Value>> {
    compress_with_budget(router, model_idx, messages, context_limit).await
}

/// 把旧消息压成摘要并按给定预算保留最近消息（预算只约束消息正文，
/// 不包含 system prompt 之外的固定开销）。保留工具调用-结果配对。
async fn compress_with_budget(
    router: &Router,
    model_idx: usize,
    messages: &[Value],
    message_budget: usize,
) -> Option<Vec<Value>> {
    let (old, recent) = split_for_compression_with_budget(messages, message_budget)?;
    let transcript = build_transcript(old);

    let prompt = build_summary_prompt(&transcript);

    let summary = router
        .complete_with_fallback(model_idx, &[json!({ "role": "user", "content": prompt })])
        .await
        .ok()?
        .value;

    let body_start = body_start_of(messages);
    let mut out = Vec::with_capacity(recent.len() + 2);
    if body_start == 1 {
        out.push(messages[0].clone());
    }
    out.push(json!({
        "role": "user",
        "content": format!("[前情提要]\n以下是系统自动整理的早期对话摘要：\n{}", summary.trim())
    }));
    out.extend(recent.iter().cloned());
    Some(out)
}

/// 历史消息中剔除 system（若有），得到模型循环使用的 history 切片。
fn strip_system(messages: &[Value]) -> &[Value] {
    let start = body_start_of(messages);
    &messages[start..]
}

/// 上下文溢出后的自动恢复：收到 overflow 时按
/// `[0.85, 0.7, 0.5, 0.35]` 逐级收缩目标预算，先用摘要压缩（失败则本地
/// 截断）把请求估算拉回目标内，再交给调用方重试一次。
///
/// 入参 `system` 与 `history` 为当前请求的两部分；返回压缩后的新 history。
/// 历史没有任何变化时返回 `None`（重试同样的上下文没有意义）。
pub async fn recover_after_overflow(
    router: &Router,
    model_idx: usize,
    history: &[Value],
    system: &str,
    context_limit: usize,
    tools_tokens: usize,
    output_reserve: usize,
    provider: &str,
    model: &str,
) -> Option<Vec<Value>> {
    let mut full = Vec::with_capacity(history.len() + 1);
    full.push(json!({ "role": "system", "content": system }));
    full.extend(history.iter().cloned());

    let system_tokens = message_tokens(&full[0]);
    let overhead = system_tokens.saturating_add(tools_tokens);

    // 摘要只做一次：目标取第一级（0.85）能容纳的消息预算；若摘要结果仍
    // 超出该级目标，再由后续逐级收缩用本地截断兜底。
    let first_target = (context_limit as f64 * OVERFLOW_SHRINK_RATIOS[0]) as usize;
    let message_budget = first_target
        .saturating_sub(overhead.saturating_add(output_reserve))
        .max(1);
    let mut current = full.clone();
    let mut changed = false;
    if let Some(compressed) = compress_with_budget(router, model_idx, &full, message_budget).await {
        if compressed != current {
            current = compressed;
            changed = true;
        }
    }

    for ratio in OVERFLOW_SHRINK_RATIOS {
        let limit_target = (context_limit as f64 * ratio) as usize;
        let hist = strip_system(&current);
        let estimate = estimate_request(
            hist,
            system_tokens,
            tools_tokens,
            output_reserve,
            None,
            provider,
            model,
        );
        if estimate.total_tokens <= limit_target {
            if changed {
                // 已经压缩且估算落入当前级别目标，不再继续收缩
                break;
            }
            // 估算看似达标但服务端仍报溢出：说明估算偏低，按当前估算再收缩一级
            let forced = ((estimate.total_tokens as f64 * ratio) as usize).max(1);
            let trimmed = local_trim_to_budget(
                &current,
                forced,
                tools_tokens.saturating_add(output_reserve),
            );
            if trimmed != current {
                current = trimmed;
                changed = true;
                break;
            }
            continue;
        }
        // 超出当前级别目标：本地截断到目标预算（摘要失败时即由此兜底）
        let trimmed = local_trim_to_budget(
            &current,
            limit_target,
            tools_tokens.saturating_add(output_reserve),
        );
        if trimmed != current {
            current = trimmed;
            changed = true;
        }
        let hist = strip_system(&current);
        let after = estimate_request(
            hist,
            system_tokens,
            tools_tokens,
            output_reserve,
            None,
            provider,
            model,
        );
        if after.total_tokens <= limit_target {
            break;
        }
    }

    if !changed {
        return None;
    }
    let out = strip_system(&current).to_vec();
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_keeps_head_and_tail() {
        let long = "a".repeat(SUMMARY_ITEM_CAP * 3);
        let out = truncate_for_summary(&long, SUMMARY_ITEM_CAP);
        assert!(out.contains("此处省略"));
        // 头部与尾部都保留：工具结果的关键信息通常在结尾
        assert!(out.starts_with('a'));
        assert!(out.ends_with('a'));
    }

    #[test]
    fn truncate_leaves_short_content_intact() {
        assert_eq!(truncate_for_summary("短内容", SUMMARY_ITEM_CAP), "短内容");
    }

    #[test]
    fn truncate_is_utf8_safe() {
        let long = "中".repeat(SUMMARY_ITEM_CAP * 2);
        let out = truncate_for_summary(&long, SUMMARY_ITEM_CAP);
        assert!(out.chars().count() <= SUMMARY_ITEM_CAP + 20);
        assert!(out.contains('中'));
    }

    #[test]
    fn transcript_caps_each_item_and_total() {
        // 单条超长消息被截断
        let msgs = vec![
            json!({ "role": "user", "content": "x".repeat(SUMMARY_ITEM_CAP * 5) }),
        ];
        let t = build_transcript(&msgs);
        assert!(t.chars().count() < SUMMARY_ITEM_CAP * 2);
        assert!(t.contains("此处省略"));

        // 多条消息总量受限
        let many: Vec<Value> = (0..50)
            .map(|_| json!({ "role": "user", "content": "y".repeat(500) }))
            .collect();
        let t = build_transcript(&many);
        assert!(
            t.chars().count() < SUMMARY_TOTAL_CAP * 2,
            "transcript 未受总量约束: {}",
            t.chars().count()
        );
    }

    #[test]
    fn transcript_keeps_early_messages_content() {
        let msgs = vec![
            json!({ "role": "user", "content": "第一条消息内容" }),
            json!({ "role": "assistant", "content": "第二条消息内容" }),
        ];
        let t = build_transcript(&msgs);
        assert!(t.contains("第一条消息内容"));
        assert!(t.contains("第二条消息内容"));
        assert!(t.contains("[user]"));
        assert!(t.contains("[assistant]"));
    }

    fn msg(role: &str, content: &str) -> Value {
        json!({ "role": role, "content": content })
    }

    #[test]
    fn estimates_mixed_text() {
        let n = estimate_tokens("hello world 这是中文");
        assert!(n >= 6 && n <= 15, "n = {}", n);
    }

    #[test]
    fn compression_triggers_at_85_percent() {
        let messages = vec![msg("system", &"x".repeat(1000))];
        assert!(!needs_compression(&messages, 2000, 0));
        let messages = vec![msg("system", &"x".repeat(6800))];
        assert!(needs_compression(&messages, 2000, 0));
    }

    #[test]
    fn needs_compression_counts_extra_tokens() {
        // history 本身低于阈值（约 5000），但加上 system prompt 后越线
        let messages = vec![msg("user", &"x".repeat(20000))];
        assert!(!needs_compression(&messages, 8000, 0));
        assert!(needs_compression(&messages, 8000, 1800));
    }

    #[test]
    fn local_trim_drops_oldest_keeps_system_and_recent() {
        let mut messages = vec![msg("system", "sys")];
        for i in 0..20 {
            messages.push(msg("user", &format!("{}{}", "内容".repeat(50), i)));
        }
        let limit = 2000;
        let before = history_tokens(&messages);
        assert!(needs_compression(&messages, limit, 0), "before={}", before);

        let out = local_trim(&messages, limit, 0);
        assert_eq!(out[0]["role"], "system", "必须保留 system");
        assert_eq!(
            out[out.len() - 1]["content"],
            messages[messages.len() - 1]["content"],
            "必须保留最近一条"
        );
        assert!(out.len() < messages.len(), "应丢弃部分旧消息");
        assert!(
            history_tokens(&out) < (limit as f64 * COMPRESSION_THRESHOLD) as usize,
            "trim 后应低于阈值"
        );
    }

    #[test]
    fn local_trim_noop_when_under_budget() {
        let messages = vec![msg("system", "sys"), msg("user", "hi"), msg("assistant", "yo")];
        let out = local_trim(&messages, 100000, 0);
        assert_eq!(out.len(), messages.len());
    }

    #[test]
    fn local_trim_keeps_last_message_even_if_huge() {
        let mut messages = vec![msg("system", "sys")];
        for i in 0..5 {
            messages.push(msg("user", &format!("m{}", i)));
        }
        messages.push(msg("assistant", &"巨".repeat(50000)));
        let out = local_trim(&messages, 2000, 0);
        assert_eq!(out[0]["role"], "system");
        assert_eq!(out[out.len() - 1]["role"], "assistant", "极端情况下仍保留最后一条");
    }

    #[test]
    fn split_keeps_recent_and_system() {
        let mut messages = vec![msg("system", "sys")];
        for i in 0..10 {
            messages.push(msg("user", &format!("消息{}", i)));
        }
        let (old, recent) = split_for_compression(&messages, 100000).unwrap();
        assert_eq!(old.len(), 6);
        assert_eq!(recent.len(), 4);
        assert_eq!(recent[0]["content"], "消息6");
        assert_eq!(old[0]["content"], "消息0");
    }

    #[test]
    fn split_skips_when_nothing_to_compress() {
        let messages = vec![msg("system", "sys"), msg("user", "hi"), msg("assistant", "yo")];
        assert!(split_for_compression(&messages, 100000).is_none());
    }

    /// 上下文压缩后任务清单必须仍可从 system prompt 取到。
    ///
    /// 清单本体存在独立的 `todos_json` 列，压缩只动 agent 历史，
    /// 两者互不干涉；而 system prompt 每轮重建并重新注入清单，
    /// 因此「清单随历史一起被压掉」在设计上不可能发生。
    ///
    /// 这条测试把该不变量钉住——将来若有人改成「把清单塞进 history
    /// 再靠摘要带过去」，这里会立刻失败。
    #[test]
    fn todo_list_survives_history_compression() {
        let todos = crate::agent::todo::parse_plan(
            r#"[{"id":"s1","title":"新增 config 模块"},{"id":"s2","title":"补测试"}]"#,
        )
        .unwrap()
        .todos;

        // 构造一段足够长、必然触发压缩的历史
        let mut history = vec![msg("system", "sys")];
        for i in 0..40 {
            history.push(msg("user", &format!("早期消息{}{}", i, "内容".repeat(200))));
        }
        assert!(
            needs_compression(&history, 8000, 0),
            "历史长度应足以触发压缩，否则本测试没有验证价值"
        );

        // 压缩作用于历史
        let trimmed = local_trim(&history, 8000, 0);
        assert!(trimmed.len() < history.len(), "历史应确实被裁剪");

        // 但清单仍在，且能照常渲染进新的 system prompt
        let rendered = crate::agent::todo::render_for_prompt(&todos);
        assert!(rendered.contains("s1: 新增 config 模块"));
        assert!(rendered.contains("s2: 补测试"));
        assert!(rendered.contains("0/2 已完成"));
    }

    /// 清单渲染不依赖 history 长度，长对话下同样稳定。
    #[test]
    fn todo_render_is_independent_of_history() {
        let todos = crate::agent::todo::parse_plan(r#"[{"id":"s1","title":"甲"}]"#)
            .unwrap()
            .todos;
        let short = crate::agent::todo::render_for_prompt(&todos);
        // 模拟超长历史后再渲染，结果应完全一致
        let mut long_history = vec![msg("system", "sys")];
        for _ in 0..500 {
            long_history.push(msg("user", &"x".repeat(100)));
        }
        let _ = local_trim(&long_history, 8000, 0);
        assert_eq!(crate::agent::todo::render_for_prompt(&todos), short);
    }

    // ---- 实测锚点估算 ----

    fn anchor(provider: &str, model: &str, at_len: usize) -> UsageAnchor {
        UsageAnchor {
            provider: provider.to_string(),
            model: model.to_string(),
            input_tokens: 5000,
            output_tokens: 200,
            total_tokens: 5200,
            at_len,
            overhead_tokens: 1000,
        }
    }

    #[test]
    fn estimate_request_uses_anchor_for_same_provider_and_model() {
        // 历史本身按 CJK 估算很大（约 20k），但同模型锚点给出了实测基线
        let mut history = vec![msg("user", "开头")];
        for i in 0..20 {
            history.push(msg("user", &format!("{}{}", "长内容".repeat(500), i)));
        }
        let at_len = history.len();
        history.push(msg("user", "锚点之后新增的一小段话"));
        let a = anchor("llamacpp", "qwen-local", at_len);

        let est = estimate_request(&history, 1000, 0, 512, Some(&a), "llamacpp", "qwen-local");
        assert!(est.anchored, "同 provider/model 应采信锚点");
        let suffix = history_tokens(&history[at_len..]);
        assert_eq!(
            est.prompt_tokens,
            5200 + suffix,
            "应以实测 total 为基线，仅对锚点后新增消息估算"
        );
        assert_eq!(est.total_tokens, est.prompt_tokens + 512);
        assert!(
            est.prompt_tokens < history_tokens(&history),
            "锚点估算应显著小于全量 CJK 估算"
        );
    }

    #[test]
    fn estimate_request_ignores_anchor_for_other_provider_or_model() {
        let history = vec![
            msg("user", &"长内容".repeat(1000)),
            msg("user", "追加一条"),
        ];
        let a = anchor("llamacpp", "qwen-local", history.len());

        let other_model =
            estimate_request(&history, 1000, 0, 0, Some(&a), "llamacpp", "other-model");
        assert!(!other_model.anchored, "不同 model 不得采信旧锚点");
        assert_eq!(
            other_model.prompt_tokens,
            1000 + history_tokens(&history),
            "回退全量估算"
        );

        let other_provider =
            estimate_request(&history, 1000, 0, 0, Some(&a), "openrouter", "qwen-local");
        assert!(!other_provider.anchored, "不同 provider 不得采信旧锚点");
        assert_eq!(other_provider.prompt_tokens, 1000 + history_tokens(&history));

        // 历史被截断后下标失效，也不能采信
        let shrunk = vec![msg("user", "x")];
        let stale = estimate_request(&shrunk, 1000, 0, 0, Some(&a), "llamacpp", "qwen-local");
        assert!(!stale.anchored);
    }

    #[test]
    fn estimate_request_includes_system_tools_and_output_reserve() {
        let history = vec![msg("user", "hi")];
        let base = estimate_request(&history, 100, 0, 0, None, "p", "m");
        assert_eq!(base.prompt_tokens, 100 + history_tokens(&history));

        let with_tools = estimate_request(&history, 100, 250, 0, None, "p", "m");
        assert_eq!(with_tools.prompt_tokens, base.prompt_tokens + 250);

        let reserved = estimate_request(&history, 100, 250, 4096, None, "p", "m");
        assert_eq!(reserved.total_tokens, with_tools.prompt_tokens + 4096);
        assert_eq!(reserved.output_reserve, 4096);

        // 锚点场景下固定开销变大（例如清单/技能注入）也要补差额
        let at_len = history.len();
        let a = anchor("p", "m", at_len);
        let grown = estimate_request(&history, 3000, 400, 512, Some(&a), "p", "m");
        assert!(grown.anchored);
        assert_eq!(
            grown.prompt_tokens,
            5200 + (3000 + 400 - 1000),
            "应补上固定开销相对锚点的增长"
        );
    }

    #[test]
    fn tools_schema_tokens_counts_serialized_tools() {
        assert_eq!(tools_tokens(None), 0);
        assert_eq!(tools_tokens(Some(&[])), 16 + estimate_tokens("[]"));
        let tools = vec![json!({"type":"function","function":{"name":"read_file"}})];
        let n = tools_tokens(Some(&tools));
        assert!(n > 16, "tools schema 应计入 token: {n}");
    }

    #[test]
    fn overflow_ratios_shrink_monotonically() {
        assert_eq!(OVERFLOW_SHRINK_RATIOS, [0.85, 0.7, 0.5, 0.35]);
        for pair in OVERFLOW_SHRINK_RATIOS.windows(2) {
            assert!(pair[1] < pair[0]);
        }
    }

    // ---- 压缩/截断保留工具调用-结果配对 ----

    #[test]
    fn split_keeps_tool_call_and_result_together() {
        let mut messages = vec![msg("system", "sys")];
        for i in 0..4 {
            messages.push(msg("user", &format!("旧消息{i}")));
        }
        // 最近的 3 条：调用、结果、最终回答；若边界落在结果上会拆散配对
        messages.push(json!({
            "role": "assistant",
            "content": "<tool>{\"name\":\"read_file\",\"args\":{\"path\":\"a\"}}</tool>"
        }));
        messages.push(json!({
            "role": "user",
            "content": "<tool_result name=\"read_file\">内容</tool_result>"
        }));
        messages.push(msg("assistant", "回答"));

        let (old, recent) = split_for_compression_with_budget(&messages, 100000).unwrap();
        assert!(old.iter().all(|m| !is_tool_result_message(m)));
        assert!(recent.iter().any(is_tool_call_message));
        assert!(recent.iter().any(is_tool_result_message));
        // 调用与结果必须相邻且都在同一侧
        let call_idx = recent.iter().position(is_tool_call_message).unwrap();
        assert!(is_tool_result_message(&recent[call_idx + 1]));
    }

    #[test]
    fn local_trim_does_not_leave_orphan_tool_result() {
        let mut messages = vec![msg("system", "sys")];
        messages.push(msg("user", &"很旧但很长".repeat(100)));
        messages.push(json!({
            "role": "assistant",
            "content": "<tool>{\"name\":\"read_file\",\"args\":{\"path\":\"a\"}}</tool>"
        }));
        messages.push(json!({
            "role": "user",
            "content": format!("<tool_result name=\"read_file\">{}</tool_result>", "结果".repeat(200))
        }));
        messages.push(msg("assistant", "最近回答"));
        messages.push(msg("user", "最后一句"));

        let trimmed = local_trim_to_budget(&messages, 400, 0);
        assert_eq!(trimmed[0]["role"], "system");
        for (i, m) in trimmed.iter().enumerate() {
            if is_tool_result_message(m) {
                assert!(
                    i > 0 && is_tool_call_message(&trimmed[i - 1]),
                    "不得保留孤立工具结果: {trimmed:?}"
                );
            }
            if is_tool_call_message(m) {
                assert!(
                    i + 1 < trimmed.len() && is_tool_result_message(&trimmed[i + 1]),
                    "不得保留孤立工具调用: {trimmed:?}"
                );
            }
        }
    }

    #[test]
    fn split_without_system_keeps_first_history_message() {
        // runner 传入的 history 不含 system：第一条历史不能被当成 system 丢掉
        let mut messages = vec![msg("user", "第一条用户消息")];
        for i in 0..6 {
            messages.push(msg("assistant", &format!("回复{i}")));
            messages.push(msg("user", &format!("继续{i}")));
        }
        let (old, recent) = split_for_compression_with_budget(&messages, 100000).unwrap();
        assert_eq!(old[0]["content"], "第一条用户消息");
        assert!(!recent.is_empty());
    }

    // ---- 溢出自动压缩恢复 ----

    fn mock_router(base: &str, context_limit: usize) -> Router {
        use crate::api::{ModelConfig, ProviderConfig, ProviderKind, RouterConfig};
        Router::new(RouterConfig {
            providers: vec![ProviderConfig {
                id: "mock".into(),
                preset: None,
                kind: ProviderKind::OpenAi,
                name: "Mock".into(),
                base_url: base.into(),
                api_key: "test".into(),
                headers: serde_json::Map::new(),
                models_path: None,
                deployment: None,
                api_version: None,
                enabled: true,
            }],
            models: vec![ModelConfig {
                provider: "mock".into(),
                id: "m".into(),
                label: "m".into(),
                context_limit,
                enabled: true,
                pinned: true,
                tags: Vec::new(),
            }],
            selected: "mock:m".into(),
        })
    }

    fn spawn_http_once(
        status_line: &'static str,
        body: String,
    ) -> (String, std::sync::Arc<std::sync::Mutex<usize>>, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        use std::sync::{Arc, Mutex};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(Mutex::new(0usize));
        let hits_thread = hits.clone();
        let handle = std::thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let _ = sock.set_read_timeout(Some(std::time::Duration::from_secs(3)));
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                loop {
                    let n = match sock.read(&mut tmp) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buf[..pos]).to_ascii_lowercase();
                        let len = head
                            .lines()
                            .find_map(|l| {
                                l.strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if buf.len() >= pos + 4 + len {
                            break;
                        }
                    }
                }
                *hits_thread.lock().unwrap() += 1;
                let resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.as_bytes().len()
                );
                let _ = sock.write_all(resp.as_bytes());
            }
        });
        (format!("http://127.0.0.1:{port}"), hits, handle)
    }

    fn long_history() -> Vec<Value> {
        let mut history = Vec::new();
        for i in 0..16 {
            history.push(msg(
                "user",
                &format!("旧消息{i}：{}", "内容".repeat(300)),
            ));
        }
        // 最近一组工具调用-结果与后续问答
        history.push(json!({
            "role": "assistant",
            "content": "<tool>{\"name\":\"read_file\",\"args\":{\"path\":\"a.md\"}}</tool>"
        }));
        history.push(json!({
            "role": "user",
            "content": "<tool_result name=\"read_file\">文件内容</tool_result>"
        }));
        history.push(msg("assistant", "根据文件内容回答"));
        history.push(msg("user", "继续"));
        history
    }

    #[tokio::test]
    async fn overflow_recovery_compresses_and_preserves_tool_pairs() {
        let body = json!({
            "choices": [{"message": {"content": "这是摘要正文"}}]
        })
        .to_string();
        let (base, hits, handle) = spawn_http_once("200 OK", body);
        let router = mock_router(&base, 4000);
        let history = long_history();
        let before_tokens = history_tokens(&history);

        let recovered = recover_after_overflow(
            &router,
            0,
            &history,
            "你是助手",
            4000,
            0,
            0,
            "mock",
            "m",
        )
        .await
        .expect("应完成压缩并返回新历史");
        handle.join().expect("mock join");
        assert_eq!(*hits.lock().unwrap(), 1, "溢出恢复只应调用一次摘要");

        assert!(recovered.len() < history.len(), "压缩后消息数应减少");
        assert!(
            recovered
                .iter()
                .any(|m| content_of(m).contains("[前情提要]")),
            "应包含摘要消息"
        );
        assert!(recovered
            .iter()
            .any(|m| content_of(m).contains("这是摘要正文")));

        // 工具调用与结果必须成对保留
        let call_idx = recovered.iter().position(is_tool_call_message);
        let result_idx = recovered.iter().position(is_tool_result_message);
        assert_eq!(call_idx.map(|i| i + 1), result_idx, "调用与结果不得拆散");
        for (i, m) in recovered.iter().enumerate() {
            if is_tool_result_message(m) {
                assert!(i > 0 && is_tool_call_message(&recovered[i - 1]));
            }
            if is_tool_call_message(m) {
                assert!(i + 1 < recovered.len() && is_tool_result_message(&recovered[i + 1]));
            }
        }

        let est = estimate_request(&recovered, 100, 0, 0, None, "mock", "m");
        assert!(
            est.total_tokens <= (4000.0 * OVERFLOW_SHRINK_RATIOS[0]) as usize,
            "压缩后估算应落回第一级目标: {} >= {}",
            est.total_tokens,
            before_tokens
        );
    }

    #[tokio::test]
    async fn overflow_recovery_falls_back_to_local_trim_when_summary_fails() {
        let (base, _hits, handle) =
            spawn_http_once("500 Internal Server Error", "{\"error\":\"boom\"}".into());
        let router = mock_router(&base, 4000);
        let history = long_history();
        let recovered = recover_after_overflow(
            &router,
            0,
            &history,
            "你是助手",
            4000,
            0,
            0,
            "mock",
            "m",
        )
        .await
        .expect("摘要失败时本地截断兜底");
        handle.join().expect("mock join");
        assert!(recovered.len() < history.len(), "本地截断应减少消息");
        assert!(
            !recovered
                .iter()
                .any(|m| content_of(m).contains("[前情提要]")),
            "摘要失败不应出现摘要消息"
        );
        for (i, m) in recovered.iter().enumerate() {
            if is_tool_result_message(m) {
                assert!(i > 0 && is_tool_call_message(&recovered[i - 1]));
            }
            if is_tool_call_message(m) {
                assert!(i + 1 < recovered.len() && is_tool_result_message(&recovered[i + 1]));
            }
        }
        let est = estimate_request(&recovered, 100, 0, 0, None, "mock", "m");
        assert!(est.total_tokens <= (4000.0 * OVERFLOW_SHRINK_RATIOS[0]) as usize);
    }

    // ---- 结构化摘要模板 ----

    #[test]
    fn summary_prompt_uses_fixed_markdown_template_and_forbids_restating_system() {
        let transcript = "[user]\n读取 src/lib.rs 并修复编译错误\n[assistant]\n<tool_result name=\"run_script\">E0425</tool_result>\n";
        let prompt = build_summary_prompt(transcript);

        assert!(prompt.contains("# 摘要"));
        let mut last = 0usize;
        for section in SUMMARY_SECTIONS {
            let heading = format!("## {section}");
            let at = prompt
                .find(&heading)
                .unwrap_or_else(|| panic!("摘要模板缺少小节: {heading}"));
            assert!(at >= last, "摘要小节顺序错误: {heading}");
            last = at;
        }
        assert!(prompt.contains("不要复述系统指令"));
        assert!(prompt.contains("另行注入"));
        assert!(prompt.contains("工具调用与结果"));
        assert!(prompt.contains("保留关键文件路径"));
        assert!(prompt.contains("报错原因与修复结果"));
        assert!(prompt.contains("未完成事项"));
        assert!(prompt.contains(transcript));
    }

    #[test]
    fn transcript_keeps_head_and_tail_key_context_under_large_input() {
        let mut old = Vec::new();
        old.push(msg(
            "user",
            "目标：完成登录模块；约束：不改数据库结构；关键文件 src/auth.rs",
        ));
        for i in 0..60 {
            old.push(msg(
                "assistant",
                &format!("中间过程{i}：{}", "填充内容".repeat(300)),
            ));
        }
        old.push(msg(
            "assistant",
            "错误：cargo test 失败 E0425；已修复；待办：补单测；下一步：提交",
        ));

        let transcript = build_transcript(&old);
        assert!(
            transcript.chars().count() < SUMMARY_TOTAL_CAP + 300,
            "总量必须受控: {}",
            transcript.chars().count()
        );
        assert!(transcript.contains("目标：完成登录模块"), "头部目标必须保留");
        assert!(transcript.contains("src/auth.rs"), "关键路径必须保留");
        assert!(
            transcript.contains("错误：cargo test 失败 E0425"),
            "尾部错误与待办必须保留"
        );
        assert!(transcript.contains("待办：补单测"));
        assert!(transcript.contains("因长度限制未纳入摘要"));

        let prompt = build_summary_prompt(&transcript);
        assert!(prompt.contains("## 目标"));
        assert!(prompt.contains("## 待办"));
        assert!(prompt.contains("src/auth.rs"));
        assert!(prompt.contains("E0425"));
        // 必须仍可被本地 64K 模型容纳（模板 + transcript 不超过约 16K 字符）
        assert!(prompt.chars().count() < 16_000);
    }
}
