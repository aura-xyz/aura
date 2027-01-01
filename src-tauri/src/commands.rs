use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use rusqlite::Connection;
use serde_json::Value;
use tauri::{AppHandle, Manager, State};
use tokio::sync::Mutex as AsyncMutex;

use crate::agent::mode::{AppMode, Mode};
use crate::agent::runner::{run_turn, TurnContext};
use crate::agent::todo;
use crate::agent::Todo;
use crate::api::config::{load_config, normalize, save_config};
use crate::api::{ProviderConfig, Router};
use crate::db;
use crate::providers::github::{
    normalize_repo, official_source, repo_label, RegistrySource, OFFICIAL_NAME,
};
use crate::providers::registry::ProviderRegistry;
use crate::providers::ListQuery;

pub struct Session {
    pub history: Vec<Value>,
    pub model_idx: usize,
    /// 最近一次带 usage 的响应锚点（实测 token，估算与压缩触发用）。
    pub usage_anchor: Option<crate::agent::context::UsageAnchor>,
}

impl Session {
    fn new(model_idx: usize) -> Self {
        Self {
            history: Vec::new(),
            model_idx,
            usage_anchor: None,
        }
    }
}

pub struct AppState {
    pub router: Router,
    pub sessions: AsyncMutex<HashMap<String, Session>>,
    pub workspace: Mutex<PathBuf>,
    pub global_rules: Mutex<String>,
    /// 取消标志本身是全局的（同时只跑一个流），但**归属**由
    /// [`Self::running`] 校验。没有它的话，切到别的会话点「停止」
    /// 会把这边正在跑的任务停掉，而用户以为停的是当前会话。
    pub cancelled: AtomicBool,
    /// 当前正在执行的会话 id。Aura 同时只允许一个流。
    running: AsyncMutex<Option<String>>,
    pub db: Mutex<Connection>,
    /// 自动更新的句柄。检查阶段拿到，安装阶段复用——
    /// 重新查一次清单就多一次网络往返，也多一个让「安装」平白失败的理由。
    pub updater: Mutex<Option<tauri_plugin_updater::Update>>,
    /// 清单下发的镜像前缀（v0.7.2-rc.2）。检查更新时拉一次，下载时复用，
    /// 避免同一次更新读两遍清单。
    pub update_mirrors: Mutex<Vec<String>>,
    /// 命令审批的管理器（v0.8.0 C40）。挂在全局是必须的：
    /// 决议来自另一条命令（`resolve_approval`），与等待方不在同一个栈上。
    pub approvals: crate::agent::approval::ApprovalManager,
}

/// Windows 上 `canonicalize()` 会返回 `\\?\` 扩展前缀路径，若与
/// `current_dir()` 等普通路径混用，同一目录会产生两种工作区键，
/// 导致侧边栏出现重复分组、会话错挂。统一剥离前缀并转为 `/` 分隔。
pub fn strip_extended_prefix(s: &str) -> String {
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{}", rest)
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        s.to_string()
    }
}

pub fn normalize_workspace_path(p: &std::path::Path) -> String {
    strip_extended_prefix(&p.display().to_string()).replace('\\', "/")
}

pub(crate) fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
}

impl AppState {
    pub fn new(env_api_key: Option<String>, db: Connection) -> Self {
        // 启动时清理空会话：保证每个工作区最多只留一个「未发送消息」的空对话，
        // 且不会因历史脏行在侧边栏出现空白工作区分组
        if let Ok(n) = db::purge_empty_sessions(&db) {
            if n > 0 {
                // 落盘而不是 eprintln：GUI 进程没有控制台，那些行没人看得到。
                // 这是改过数据库的启动动作，值得留痕。
                crate::update_log::log_event("cleanup", &format!("purged {n} empty sessions"));
            }
        }
        // 优先恢复上次使用的工作区；无记录（首次运行）时回退到用户主目录，
        // 避免以进程启动目录（如 src-tauri）作为工作区凭空出现
        let workspace = db::get_setting(&db, "last_workspace")
            .ok()
            .flatten()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .or_else(home_dir)
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
        let global_rules = db::get_setting(&db, "global_rules")
            .ok()
            .flatten()
            .unwrap_or_default();
        // 防休眠是「运行时」语义：上次开着，这次启动也要立刻生效，
        // 不能等用户打开设置页才 apply。
        let prevent_sleep = db::get_setting(&db, crate::power::SETTING_PREVENT_SLEEP)
            .ok()
            .flatten()
            .as_deref()
            == Some("1");
        if prevent_sleep {
            crate::power::set_keep_awake(true);
        }
        let mut config = load_config(&db);
        // 环境变量作为 OpenRouter API Key 兜底（仅当该供应商未填 key 且地址为 openrouter.ai）
        if let Some(env_key) = env_api_key {
            for p in config.providers.iter_mut() {
                if p.api_key.trim().is_empty() && p.base_url.contains("openrouter.ai") {
                    p.api_key = env_key.clone();
                    break;
                }
            }
        }
        let router = Router::new(config);
        Self {
            router,
            sessions: AsyncMutex::new(HashMap::new()),
            workspace: Mutex::new(workspace),
            global_rules: Mutex::new(global_rules),
            cancelled: AtomicBool::new(false),
            running: AsyncMutex::new(None),
            db: Mutex::new(db),
            updater: Mutex::new(None),
            update_mirrors: Mutex::new(Vec::new()),
            approvals: crate::agent::approval::ApprovalManager::new(),
        }
    }
}

fn lock_err<T>(_: T) -> String {
    "内部状态锁损坏".to_string()
}

#[tauri::command]
pub async fn send_message(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    message: String,
    mode: Option<String>,
    app_mode: Option<String>,
) -> Result<(), String> {
    let message = message.trim();
    if message.is_empty() {
        return Err("消息不能为空".into());
    }
    if !state.router.has_credentials() {
        return Err("未配置模型服务凭据，请在设置中填写 API Key".into());
    }
    // 应用模式（v0.10.0）：以会话落库的 mode 为权威（会话级隔离），
    // 仅尚未落库的新会话回落到本次传入的全局模式。切换 appMode 只切
    // 会话列表，不能把旧会话的工具白名单 / Prompt 跟着改掉。
    let fallback_app_mode = AppMode::parse(app_mode.as_deref().unwrap_or_default());
    let stored_app_mode = {
        let db = state.db.lock().map_err(lock_err)?;
        db::load_session_app_mode(&db, &session_id).map_err(|e| e.to_string())?
    };
    let app_mode =
        crate::agent::mode::resolve_session_app_mode(stored_app_mode, fallback_app_mode);
    // Work 固定受限 Build 形态运行（工具白名单由模式闸门收窄到 WORK_TOOLS），
    // 并忽略前端残留的 Chat/Plan 选择；Code 采用前端所选执行模式。
    let mode = match app_mode {
        AppMode::Work => Mode::Build,
        AppMode::Code => Mode::parse(mode.as_deref().unwrap_or_default()),
    };
    // 同时只允许一个流。与前端 `if (busy) return` 对齐的双保险：
    // 前端那层只挡 UI 误触，这里才是真正的约束——否则两次 send_message
    // 会互相把 `cancelled` 重置成 false，先跑的那个再也停不下来。
    {
        let mut running = state.running.lock().await;
        match running.as_deref() {
            Some(who) if who != session_id => {
                return Err("已有任务正在执行，请等待完成或先停止当前任务".into());
            }
            Some(_) => return Err("该会话已有任务正在执行".into()),
            None => *running = Some(session_id.clone()),
        }
    }
    state.cancelled.store(false, Ordering::Relaxed);
    // 执行目录取**会话自己的** workspace，不信任全局单值——后者只是
    // 「当前聚焦哪个」的 UI 状态，与实际发送的会话未必一致（启动水合、
    // 手动切工作区都可能让两者错开）。错开时模型会在错误的目录里改文件。
    //
    // 内存新建、尚未落库的会话在 DB 里查不到（save_session 只在首次发消息
    // 时才写），此时回落全局值：前端选工作区时已同步 setWorkspace，两者一致。
    let ws_from_db = {
        let db = state.db.lock().map_err(lock_err)?;
        db::load_session_workspace(&db, &session_id).map_err(|e| e.to_string())?
    };
    let workspace = match ws_from_db.filter(|s| !s.is_empty()).map(PathBuf::from) {
        Some(p) => p,
        None => state.workspace.lock().map_err(lock_err)?.clone(),
    };
    // 新建对话在用户选定目录前 workspace 为空，全局值也可能为空。
    // 没有执行目录就必须拦下——否则工具会以进程当前目录为根去读写文件，
    // 静默落到 Aura 的安装位置附近。
    if workspace.as_os_str().is_empty() || !workspace.is_dir() {
        *state.running.lock().await = None;
        return Err("请先为这个对话选择工作区目录".into());
    }
    let global_rules = state.global_rules.lock().map_err(lock_err)?.clone();
    // 每轮对话前同步插件原生工具：只注册当前已启用且 modes 匹配当前 AppMode 的插件工具
    {
        let db = state.db.lock().map_err(lock_err)?;
        crate::tools::plugin_tools::sync_from_db(&db, app_mode);
    }
    // 复位取消标志：上一轮的「停止」不该让这一轮的合法命令立刻被取消
    crate::tools::exec::set_cancelled(false);

    // 审批策略：会话覆盖 > 全局默认 > 代码默认（仅危险命令询问）。
    // 每轮读一次，用户在设置里改了下一条命令即生效。
    let approval_policy = {
        let db = state.db.lock().map_err(lock_err)?;
        resolve_approval_policy(&db, &session_id).0
    };

    // 工具访问域：工作区 + 用户授权的额外目录（路径白名单）。
    // 白名单每轮读一次：用户在设置里改了授权，下一轮发送即生效。
    let allowlist = {
        let db = state.db.lock().map_err(lock_err)?;
        allowlist_paths(&db)
    };
    let scope = crate::tools::AccessScope::new(workspace.clone(), allowlist)
        .map_err(|e| format!("{e}"))?
        // 工具完整输出目录：只读访问，供模型按路径回看被裁剪的大输出
        .with_read_root(crate::agent::tool_result::default_output_dir());

    // 展示给模型的授权路径（正斜杠绝对路径）。
    let extra_paths: Vec<String> = scope
        .roots()
        .iter()
        .skip(1) // 第 0 项是工作区，prompt 里已经单独说了
        .map(|p| crate::paths::display(p))
        .collect();

    let mut sessions = state.sessions.lock().await;
    let session_id_for_load = session_id.clone();
    let default_model = state.router.selected_index();
    let session = sessions.entry(session_id.clone()).or_insert_with(|| {
        state
            .db
            .lock()
            .ok()
            .and_then(|db| db::load_history(&db, &session_id_for_load).ok())
            .flatten()
            .map(|(history, _stored_idx)| Session {
                history,
                // 模型选择在 UI 里是全局的（set_selected_model 会同步全部会话）。
                // 新会话由前端 save_session 建行时 model_idx 是表默认值 0，
                // 失败过的会话也只留下用户消息——读库里的旧索引会让选中的
                // 本地模型（索引通常 != 0）根本不参与请求，首条消息误发到
                // 索引 0 的云端模型。这里以当前选中索引为准。
                model_idx: default_model,
                usage_anchor: None,
            })
            .unwrap_or_else(|| Session::new(default_model))
    });
    let session = &mut *session;

    // 旧会话里可能残留升级前的大工具结果：发消息前做一次可逆裁剪并同步落库
    // （幂等），避免每轮重复占用上下文；新结果在 runner 回填前已统一治理。
    let old_pruned = crate::agent::tool_result::prune_history_tool_results(
        &mut session.history,
        &crate::agent::tool_result::default_output_dir(),
    );
    if old_pruned > 0 {
        if let Ok(db) = state.db.lock() {
            let _ = db::save_history(&db, &session_id, &session.history, session.model_idx);
            let _ = db::truncate_agent_history(&db, &session_id, 0);
            let _ = db::append_history(&db, &session_id, 0, &session.history);
        }
        crate::update_log::log_event(
            "tool_output",
            &format!("session={session_id} pruned {old_pruned} legacy tool results"),
        );
    }

    // 清单的运行时副本。每轮开始时从库中读取，保证重开应用后
    // Build 模式仍能接着上次的进度往下走。
    let mut todos: Vec<Todo> = state
        .db
        .lock()
        .ok()
        .and_then(|db| db::load_todos(&db, &session_id).ok())
        .unwrap_or_default();

    // 被禁用的技能：每轮读一次。技能页的开关改了，下一轮发送即生效。
    let disabled_skills: Vec<String> = state
        .db
        .lock()
        .ok()
        .and_then(|db| db::disabled_skill_names(&db).ok())
        .unwrap_or_default();

    // `/goal` 设定的长期目标：每轮重建 prompt 时注入，压缩历史不会丢。
    let goal = {
        let db = state.db.lock().map_err(lock_err)?;
        db::get_setting(&db, &format!("goal:{session_id}"))
            .ok()
            .flatten()
            .unwrap_or_default()
    };

    let result = {
        let mut ctx = TurnContext {
            app: &app,
            router: &state.router,
            workspace: &workspace,
            scope: &scope,
            extra_paths: &extra_paths,
            global_rules: &global_rules,
            history: &mut session.history,
            model_idx: &mut session.model_idx,
            usage_anchor: &mut session.usage_anchor,
            session_id: &session_id,
            cancelled: &state.cancelled,
            mode,
            app_mode,
            goal: &goal,
            todos: &mut todos,
            persist_todos: Some(&|next: Vec<Todo>| {
                if let Ok(db) = state.db.lock() {
                    let _ = db::save_todos(&db, &session_id, &next);
                }
            }),
            disabled_skills: &disabled_skills,
            approvals: Some(&state.approvals),
            approval_policy,
            persist_timeline: Some(&|entry: crate::timeline::TimelineEntry| {
                // 时间线落库：每条一次写。
                // 写失败不阻断对话——时间线是「锦上添花」，不能反过来
                // 影响模型干活。
                if let Ok(db) = state.db.lock() {
                    let _ = db::add_timeline_entry(&db, &entry);
                }
            }),
        };
        run_turn(&mut ctx, message).await
    };
    // 增量落库（v0.8.1 C49）：只写本轮新增/变化的那几条，
    // 不再每轮重写整份历史（长会话下那是 O(n²) 的写放大）。
    {
        let db = state.db.lock().map_err(lock_err)?;
        let _ = persist_agent_history(&db, &session_id, &session.history, session.model_idx);
    }
    // 释放执行权必须在保存历史之后，否则刚结束的流可能被紧随其后的
    // 新请求抢跑，而旧流还没落盘
    *state.running.lock().await = None;
    result
}

#[tauri::command]
pub async fn stop_message(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    // 只停自己的会话：否则切到别的会话点「停止」会把这边正在跑的任务停掉
    let belongs = state.running.lock().await.as_deref() == Some(session_id.as_str());
    if !belongs {
        return Ok(());
    }
    state.cancelled.store(true, Ordering::Relaxed);
    // 工具层是纯函数，拿不到 AppState：另置一个全局标志，
    // 让正在跑的命令连同子孙进程一起停下来（C44）
    crate::tools::exec::set_cancelled(true);
    // 正在等审批的请求必须一起否掉：否则 runner 会卡在 120 秒超时上，
    // 用户看到的是「已经停了但还在转」。
    let cancelled = state.approvals.cancel_session(&session_id);
    if cancelled > 0 {
        crate::update_log::log_event(
            "approval",
            &format!("stop_message cancelled {cancelled} pending approvals"),
        );
    }
    Ok(())
}

/// 当前密钥存储后端的状态（v0.8.1 C45/C47）。
///
/// 设置页据此显示「你的 Key 存在哪、强度如何」——降级档必须让用户知情。
#[derive(serde::Serialize)]
pub struct KeyStoreStatus {
    /// 后端名（Windows DPAPI / 系统密钥环 / 应用内文件加密）
    pub name: String,
    /// 强度说明
    pub strength: String,
    /// 是否可用
    pub available: bool,
    /// 是否为**降级档**（弱于系统密钥环）
    pub degraded: bool,
}

#[tauri::command]
pub fn get_keystore_status() -> KeyStoreStatus {
    let store = crate::secure_store::choose_store();
    KeyStoreStatus {
        name: store.name().to_string(),
        strength: store.strength().to_string(),
        available: store.available(),
        degraded: store.kind() == crate::secure_store::StoreKind::File,
    }
}

/// 审批策略的当前取值。
///
/// 返回 `scope` 是为了让界面能如实显示「这条是会话级设置」还是
/// 「继承自全局」——两者混在一起显示，用户改完全局却看不到变化会以为坏了。
#[derive(serde::Serialize)]
pub struct ApprovalPolicyView {
    pub policy: String,
    pub label: String,
    pub scope: String,
}

/// 解析当前会话生效的审批策略：会话覆盖 → 全局默认 → 代码默认。
fn resolve_approval_policy(
    db: &Connection,
    session_id: &str,
) -> (crate::agent::approval::Policy, &'static str) {
    use crate::agent::approval::Policy;

    let session_value = db::get_setting(db, &format!("approval_policy:{session_id}"))
        .ok()
        .flatten();
    if let Some(raw) = session_value {
        return (Policy::parse(&raw), "session");
    }
    let global = db::get_setting(db, "approval_policy").ok().flatten();
    (
        global
            .map(|v| Policy::parse(&v))
            .unwrap_or_else(Policy::default),
        "global",
    )
}

#[tauri::command]
pub fn get_approval_policy(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<ApprovalPolicyView, String> {
    let db = state.db.lock().map_err(lock_err)?;
    let (policy, scope) = resolve_approval_policy(&db, &session_id);
    Ok(ApprovalPolicyView {
        policy: policy.as_str().to_string(),
        label: policy.label().to_string(),
        scope: scope.to_string(),
    })
}

/// 设置审批策略。`session_id` 为空时写全局默认。
#[tauri::command]
pub fn set_approval_policy(
    state: State<'_, AppState>,
    policy: String,
    session_id: Option<String>,
) -> Result<(), String> {
    use crate::agent::approval::Policy;
    let parsed = Policy::parse(&policy);
    // 传进来的值必须是已知档位：写进库里一个拼错的字符串，读的时候会
    // 静默回落默认档，用户以为设置生效了其实没有。
    if parsed.as_str() != policy.trim() {
        return Err(format!("未知的审批策略：{policy}"));
    }
    let key = match session_id.filter(|s| !s.is_empty()) {
        Some(id) => format!("approval_policy:{id}"),
        None => "approval_policy".to_string(),
    };
    let db = state.db.lock().map_err(lock_err)?;
    db::set_setting(&db, &key, parsed.as_str()).map_err(|e| e.to_string())
}

/// 决议一次审批请求。
///
/// 返回 `false` 表示这个请求已经不在了（超时或已决议）——前端据此提示
/// 「已超时」而不是假装点了有用。
#[tauri::command]
pub fn resolve_approval(
    state: State<'_, AppState>,
    id: String,
    approved: bool,
    remember: Option<bool>,
) -> Result<bool, String> {
    use crate::agent::approval::Decision;

    let decision = if approved {
        Decision::allow(remember.unwrap_or(false))
    } else {
        // 拒绝时不该记住：记住拒绝等于把这条规则永久拉黑，
        // 而用户只是这次不想跑。
        Decision::denied()
    };
    Ok(state.approvals.resolve(&id, decision))
}

#[tauri::command]
pub async fn remove_session(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    state.sessions.lock().await.remove(&session_id);
    let db = state.db.lock().map_err(lock_err)?;
    db::delete_session(&db, &session_id).map_err(|e| e.to_string())
}

/// 退出应用（v0.7.0）。
///
/// 关闭窗口现在只是**隐藏到托盘**（桌面软件的常驻行为），
/// 所以必须有一条明确的退出路径，否则用户会以为「关不掉」。
#[tauri::command]
pub fn quit_app(app: AppHandle) {
    app.exit(0);
}

/// 发一条系统通知（v0.7.0）。
///
/// 前端只在「窗口不在前台」时调用——用户正盯着屏幕时弹通知是打扰。
/// 通知失败不视为错误：它是锦上添花，不该让调用方（生成流程）失败。
#[tauri::command]
pub fn notify(app: AppHandle, title: String, body: String) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;

    let result = app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .show();
    match result {
        Ok(()) => Ok(()),
        Err(e) => {
            // 通知失败（系统未授权、专注助手等）不该影响主流程，
            // 但要留痕——用户反馈「任务跑完没提示」时这是唯一线索。
            crate::update_log::log_event("notify", &format!("send failed: {e}"));
            Ok(())
        }
    }
}

/// 截断结果（回给前端）。
#[derive(serde::Serialize)]
pub struct TruncateResult {
    /// 截断后保留的 history entry 数。
    pub keep_entries: usize,
    /// 截断后仍然存在的真实用户消息条数。
    pub keep_user_messages: usize,
    /// 是否因为请求条数超过实际数量而被截到末尾。
    pub clamped: bool,
}

/// 把会话的 agent 历史回滚到「保留到第 N 条真实用户消息为止」。
///
/// **内存与 DB 必须同时改**。只改一处会出问题：
/// - 只改内存 → 重启应用后 `load_history` 又把旧的完整历史读回来；
/// - 只改 DB → 当前进程里的 `session.history` 仍是旧的，模型会看到
///   用户刚刚删掉的「未来内容」，生成结果必然错乱。
///
/// v0.7.0 的「重新生成」与「编辑消息并重跑」都依赖本命令。
#[tauri::command]
pub async fn truncate_history(
    state: State<'_, AppState>,
    session_id: String,
    keep_through_user: usize,
) -> Result<TruncateResult, String> {
    // 与 send_message 用同一把锁：它在整个 run_turn 期间持锁，
    // 所以本命令会等到当前这轮跑完再执行，不会与运行中的流打架。
    let mut sessions = state.sessions.lock().await;

    // 会话不在内存里（可能从未发过消息，或已被移除）：无事可做。
    // 不能因此报错——前端可能对空会话点了重新生成。
    let Some(session) = sessions.get_mut(&session_id) else {
        return Ok(TruncateResult {
            keep_entries: 0,
            keep_user_messages: 0,
            clamped: keep_through_user > 0,
        });
    };

    let (kept, plan) = crate::history::apply_truncation(&session.history, keep_through_user);
    session.history = kept;
    session.usage_anchor = None;

    // DB 侧：save_history 是「只 UPDATE、覆盖写」，正好用来落盘截断结果。
    // 会话行由前端 save_session 创建；若行不存在，UPDATE 影响 0 行，
    // 不算错误（内存已同步）。
    {
        let db = state.db.lock().map_err(lock_err)?;
        db::save_history(&db, &session_id, &session.history, session.model_idx)
            .map_err(|e| e.to_string())?;
        // 增量表也要截断：否则 agent_history 里多出来的旧行会被
        // 下次读取当成历史，模型看到已经「删掉」的对话。
        db::truncate_agent_history(&db, &session_id, session.history.len())
            .map_err(|e| e.to_string())?;
    }

    Ok(TruncateResult {
        keep_entries: plan.keep_entries,
        keep_user_messages: plan.keep_user_messages,
        clamped: plan.keep_user_messages < keep_through_user,
    })
}

/// 一键压缩上下文的结果（v0.8.1 P13）。
#[derive(serde::Serialize)]
pub struct CompactResult {
    pub before_tokens: usize,
    pub after_tokens: usize,
    pub dropped_messages: usize,
    pub changed: bool,
}

/// 压缩目标：压到窗口的 70%，再交给 `local_trim`（它内部还有 0.85 系数），
/// 实际落在约 60%，给下一轮 system prompt 与工具输出留出余量。
const COMPACT_TARGET_RATIO: f64 = 0.7;

/// 纯计算部分，脱离 AppState 可单测。
fn plan_compaction(
    history: &[Value],
    context_limit: usize,
) -> (Vec<Value>, CompactResult) {
    let before_tokens = crate::agent::context::history_tokens(history);
    let target = (context_limit as f64 * COMPACT_TARGET_RATIO) as usize;
    let trimmed = crate::agent::context::local_trim(history, target, 0);
    let after_tokens = crate::agent::context::history_tokens(&trimmed);
    let dropped_messages = history.len().saturating_sub(trimmed.len());
    (
        trimmed,
        CompactResult {
            before_tokens,
            after_tokens,
            dropped_messages,
            changed: dropped_messages > 0,
        },
    )
}

/// 一键压缩会话的 agent 历史（v0.8.1 P13）。
///
/// 与 runner 里的自动压缩不同，这是用户主动触发的「先腾空间再继续聊」：
/// 只折叠模型可见的早期上下文，**界面上的对话记录一条都不删**。
/// 内存与 DB 必须同步写，否则重启后旧历史又被读回来（与 truncate_history 同因）。
#[tauri::command]
pub async fn compact_session(
    state: State<'_, AppState>,
    session_id: String,
    context_limit: usize,
) -> Result<CompactResult, String> {
    if context_limit == 0 {
        return Err("上下文窗口上限无效".into());
    }
    let mut sessions = state.sessions.lock().await;
    let Some(session) = sessions.get_mut(&session_id) else {
        return Ok(CompactResult {
            before_tokens: 0,
            after_tokens: 0,
            dropped_messages: 0,
            changed: false,
        });
    };
    // 与后端压缩阈值共用同一有效上限：优先运行时 n_ctx，避免前端传入旧 8192
    let effective = state.router.context_limit(session.model_idx);
    let context_limit = if effective > 0 { effective } else { context_limit };
    let (trimmed, result) = plan_compaction(&session.history, context_limit);
    if result.changed {
        session.history = trimmed;
        session.usage_anchor = None;
        let db = state.db.lock().map_err(lock_err)?;
        db::save_history(&db, &session_id, &session.history, session.model_idx)
            .map_err(|e| e.to_string())?;
        db::truncate_agent_history(&db, &session_id, session.history.len())
            .map_err(|e| e.to_string())?;
    }
    Ok(result)
}

/// **增量**落库 agent 历史（v0.8.1 C49）。
///
/// 库里已有的条数与内存长度对比后，只写差量：
///
/// - 库里比内存多 → 说明历史被截断过，以内存为准，重置后全量写；
/// - 条数相同 → 最后一条可能被流式改写，覆盖它即可；
/// - 库里更少 → 追加新增的几条，并把可能改写的最后一条覆盖掉。
///
/// `model_idx` 单独更新（它在 sessions 表上，与消息无关）。
fn persist_agent_history(
    db: &Connection,
    session_id: &str,
    history: &[Value],
    model_idx: usize,
) -> Result<(), String> {
    let stored = db::count_agent_history(db, session_id).map_err(|e| e.to_string())?;
    let len = history.len();

    if stored > len {
        db::truncate_agent_history(db, session_id, 0).map_err(|e| e.to_string())?;
        db::append_history(db, session_id, 0, history).map_err(|e| e.to_string())?;
    } else if stored == len {
        if let Some(last) = history.last() {
            db::replace_last(db, session_id, len.saturating_sub(1), last)
                .map_err(|e| e.to_string())?;
        }
    } else {
        if stored > 0 {
            if let Some(entry) = history.get(stored - 1) {
                db::replace_last(db, session_id, stored - 1, entry)
                    .map_err(|e| e.to_string())?;
            }
        }
        db::append_history(db, session_id, stored, &history[stored..])
            .map_err(|e| e.to_string())?;
    }

    db::set_model_index(db, session_id, model_idx).map_err(|e| e.to_string())
}

/// 侧作用检查结果（前端投影）。
#[derive(serde::Serialize)]
pub struct SideEffectsDto {
    /// 写类工具调用次数（write_file/string_replace/replace_lines）。
    pub writes: usize,
    /// 执行类工具调用次数（run_script）。
    pub execs: usize,
    /// 受影响的目标路径（去重）。run_script 用命令首行。
    pub targets: Vec<String>,
}

/// 检查会话历史中即将被截断部分的侧作用（写/执行工具）。
///
/// 用于「重新生成/编辑重跑」前预检：前端据此决定是否弹确认框。
/// 只读 DB，不修改内存态。
#[tauri::command]
pub async fn inspect_side_effects(
    state: State<'_, AppState>,
    session_id: String,
    keep_through_user: usize,
) -> Result<SideEffectsDto, String> {
    let db = state.db.lock().map_err(lock_err)?;
    let history = db::load_history(&db, &session_id)
        .map_err(|e| e.to_string())?
        .map(|(h, _)| h)
        .unwrap_or_default();

    let effects = crate::history::inspect_side_effects(&history, keep_through_user);
    Ok(SideEffectsDto {
        writes: effects.writes,
        execs: effects.execs,
        targets: effects.targets,
    })
}

#[derive(serde::Serialize)]
pub struct SessionSnapshot {
    pub id: String,
    pub title: String,
    pub workspace: String,
    /// 会话绑定的应用模式（v0.10.0）：`code` / `work`
    pub mode: String,
    pub updated_at: i64,
    pub messages: Vec<Value>,
    pub todos: Vec<Todo>,
}

#[tauri::command]
pub fn load_sessions(state: State<'_, AppState>) -> Result<Vec<SessionSnapshot>, String> {
    let db = state.db.lock().map_err(lock_err)?;
    let saved = db::load_sessions(&db).map_err(|e| e.to_string())?;
    Ok(saved
        .into_iter()
        .map(|s| SessionSnapshot {
            id: s.id,
            title: s.title,
            workspace: s.workspace,
            mode: s.mode,
            updated_at: s.updated_at,
            messages: s.messages,
            todos: s.todos,
        })
        .collect())
}

/// 覆盖保存任务清单。会经 `todo::sanitize` 与模型产出的清单共用一套
/// 规范化规则，避免手动编辑出的结构与模型生成的不同，
/// 导致后续 todo_update 在某些会话里莫名失配。
///
/// 返回清洗后的清单，让前端立即与落盘态对齐，而不是等下次加载才发现
/// 某几条被丢弃。
#[tauri::command]
pub fn save_todos(
    state: State<'_, AppState>,
    session_id: String,
    todos: Vec<Todo>,
) -> Result<Vec<Todo>, String> {
    let (clean, _dropped) = todo::sanitize(todos);
    let db = state.db.lock().map_err(lock_err)?;
    db::save_todos(&db, &session_id, &clean).map_err(|e| e.to_string())?;
    Ok(clean)
}

#[tauri::command]
pub fn save_session(
    state: State<'_, AppState>,
    id: String,
    title: String,
    workspace: String,
    messages: Vec<Value>,
    mode: Option<String>,
) -> Result<(), String> {
    let mode = AppMode::parse(mode.as_deref().unwrap_or_default()).as_str();
    let db = state.db.lock().map_err(lock_err)?;
    db::save_session_with_mode(&db, &id, &title, &workspace, mode, &messages)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_workspace(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<String, String> {
    let p = PathBuf::from(path.trim());
    let meta = std::fs::metadata(&p).map_err(|_| "路径不存在".to_string())?;
    if !meta.is_dir() {
        return Err("不是目录".into());
    }
    let c = p.canonicalize().map_err(|e| e.to_string())?;
    let normalized = normalize_workspace_path(&c);
    {
        let db = state.db.lock().map_err(lock_err)?;
        let _ = db::set_setting(&db, "last_workspace", &normalized);
    }
    *state.workspace.lock().map_err(lock_err)? = c.clone();
    // C53：新工作区注册进资产协议范围，文件面板 / 附件的图片预览立即可用。
    // 安全边界与 read_file_text 同源（AccessScope），不放大访问范围。
    let _ = app.asset_protocol_scope().allow_directory(c, true);
    Ok(normalized)
}

#[tauri::command]
pub fn get_workspace(state: State<'_, AppState>) -> String {
    state
        .workspace
        .lock()
        .map(|w| normalize_workspace_path(&w))
        .unwrap_or_default()
}

#[tauri::command]
pub fn get_global_rules(state: State<'_, AppState>) -> Result<String, String> {
    state
        .global_rules
        .lock()
        .map(|r| r.clone())
        .map_err(lock_err)
}

#[tauri::command]
pub fn set_global_rules(state: State<'_, AppState>, rules: String) -> Result<(), String> {
    {
        let mut g = state.global_rules.lock().map_err(lock_err)?;
        *g = rules.clone();
    }
    let db = state.db.lock().map_err(lock_err)?;
    db::set_setting(&db, "global_rules", &rules).map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
pub struct ModelInfo {
    pub id: String,
    /// `{provider}:{id}` 复合 key（前端选中/切换主键）
    pub key: String,
    pub provider: String,
    /// 供应商展示名（用户自定义优先），用于模型列表分组标题
    pub provider_name: String,
    pub label: String,
    pub context_limit: usize,
    /// 是否已收藏；未收藏的仅出现在设置页可选目录中
    pub pinned: bool,
}

#[tauri::command]
pub fn get_models(state: State<'_, AppState>) -> Vec<ModelInfo> {
    let cfg = state.router.config();
    cfg.models
        .iter()
        .filter(|m| m.enabled)
        .map(|m| ModelInfo {
            id: m.id.clone(),
            key: m.key(),
            provider: m.provider.clone(),
            provider_name: cfg
                .providers
                .iter()
                .find(|p| p.id == m.provider)
                .map(|p| p.name.clone())
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| m.provider.clone()),
            label: m.label.clone(),
            // 本地模型优先用运行时探测到的 n_ctx，与后端压缩阈值/max_tokens 同源
            context_limit: state
                .router
                .effective_context_limit(&m.provider, &m.id, m.context_limit),
            pinned: m.pinned,
        })
        .collect()
}

#[tauri::command]
pub fn get_selected_model(state: State<'_, AppState>) -> String {
    state.router.config().selected
}

#[tauri::command]
pub fn set_selected_model(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let mut cfg = state.router.config();
    // 兼容复合 key 与 v0.1.x 裸 id 两种入参
    let pos = cfg
        .models
        .iter()
        .position(|m| m.key() == id)
        .or_else(|| cfg.models.iter().position(|m| m.id == id))
        .ok_or_else(|| "未知模型".to_string())?;
    cfg.selected = cfg.models[pos].key();
    state.router.set_config(cfg.clone());
    {
        let db = state.db.lock().map_err(lock_err)?;
        save_config(&db, &cfg)?;
    }
    if let Ok(mut sessions) = state.sessions.try_lock() {
        for session in sessions.values_mut() {
            session.model_idx = pos;
        }
    }
    Ok(())
}

#[derive(serde::Serialize)]
pub struct ApiConfig {
    pub provider: String,
    /// **掩码后的** Key（形如 `sk-***8f2a`），不是真 Key。
    ///
    /// v0.8.1 之前这里回传的是完整 Key：设置页一打开，密钥就进了前端
    /// 的内存与任何一次调试导出。掩码后用户仍能认出「这是哪个 Key」，
    /// 但拿不到它。
    pub api_key: String,
    /// 是否已配置 Key（前端据此显示「已保存」而不是空输入框）。
    pub has_key: bool,
}

/// 生成 Key 掩码：前 3 后 4，中间用 `***`。
///
/// 短 Key（≤ 8 位）只显示前 1 后 1——掩码比原 Key 还长就毫无意义，
/// 而且会把完整 Key 拼出来。
pub fn mask_key(key: &str) -> String {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        let head = chars.first().copied().unwrap_or('*');
        let tail = chars.last().copied().unwrap_or('*');
        return format!("{head}***{tail}");
    }
    let head: String = chars[..3].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}***{tail}")
}

/// 返回全部供应商配置（设置页编辑用）。
#[tauri::command]
pub fn get_providers(state: State<'_, AppState>) -> Vec<ProviderConfig> {
    state.router.config().providers
}

/// 校验并整体保存供应商列表，重建 Router 执行器。
#[tauri::command]
pub fn set_providers(
    state: State<'_, AppState>,
    providers: Vec<ProviderConfig>,
) -> Result<(), String> {
    if providers.is_empty() {
        return Err("至少需要保留一个模型供应商".into());
    }
    let mut seen = std::collections::HashSet::new();
    for p in &providers {
        if p.id.trim().is_empty() || p.id.contains(':') || p.id.contains(char::is_whitespace) {
            return Err(format!("供应商 ID 非法（不可为空/含冒号或空格）：{}", p.id));
        }
        if !seen.insert(p.id.clone()) {
            return Err(format!("供应商 ID 重复：{}", p.id));
        }
        if p.name.trim().is_empty() {
            return Err(format!("供应商名称不能为空：{}", p.id));
        }
        if p.base_url.trim().is_empty() {
            return Err(format!("{} 的接口地址不能为空", p.name));
        }
        if p.kind == crate::api::ProviderKind::Azure
            && p.deployment.as_deref().unwrap_or("").trim().is_empty()
        {
            return Err(format!("{} 需要填写 Azure Deployment 名", p.name));
        }
    }
    let mut cfg = state.router.config();
    cfg.providers = providers;
    let cfg = normalize(cfg);
    state.router.set_config(cfg.clone());
    let db = state.db.lock().map_err(lock_err)?;
    save_config(&db, &cfg)
}

#[derive(serde::Serialize)]
pub struct ProviderStatus {
    pub id: String,
    pub ok: bool,
    pub latency_ms: u64,
    pub message: String,
}

/// 并发探测全部启用供应商的连通性（设置页状态点）。
#[tauri::command]
pub async fn get_provider_statuses(
    state: State<'_, AppState>,
) -> Result<Vec<ProviderStatus>, String> {
    use crate::api::ChatProvider;
    let cfg = state.router.config();
    let enabled: Vec<String> = cfg
        .providers
        .iter()
        .filter(|p| p.enabled)
        .map(|p| p.id.clone())
        .collect();
    let mut tasks = Vec::with_capacity(enabled.len());
    for id in enabled {
        let exec = state.router.executor_for(&id);
        tasks.push((
            id,
            tokio::spawn(async move {
                match exec {
                    Some(e) => e.probe().await.unwrap_or_else(|err| crate::api::ProbeStatus {
                        ok: false,
                        latency_ms: 0,
                        message: err.to_string(),
                    }),
                    None => crate::api::ProbeStatus {
                        ok: false,
                        latency_ms: 0,
                        message: "供应商未启用".to_string(),
                    },
                }
            }),
        ));
    }
    let mut out = Vec::with_capacity(tasks.len());
    for (id, handle) in tasks {
        let s = handle.await.map_err(|e| e.to_string())?;
        out.push(ProviderStatus {
            id,
            ok: s.ok,
            latency_ms: s.latency_ms,
            message: s.message,
        });
    }
    Ok(out)
}

/// 拉取供应商远端模型列表合并进配置；返回新增模型数。
///
/// 新增条目默认 **未收藏**（`pinned = false`），仅作为可选目录出现在设置页，
/// 用户勾选后才进入降级链。避免 OpenRouter 这类 300+ 模型库
/// 一并进入降级链，主模型故障时连续请求上百个模型。
///
/// 部分厂商不提供模型列表端点，此时返回错误由前端降级提示手动添加。
#[tauri::command]
pub async fn refresh_provider_models(
    state: State<'_, AppState>,
    provider: String,
) -> Result<usize, String> {
    use crate::api::ChatProvider;
    let exec = state
        .router
        .executor_for(&provider)
        .ok_or_else(|| "供应商不存在或未启用".to_string())?;
    let remote = exec.list_models().await.map_err(|e| e.to_string())?;
    let is_local = exec.kind().is_local();
    drop(exec);
    let tags: Vec<String> = if is_local {
        vec!["local".to_string()]
    } else {
        Vec::new()
    };
    let mut cfg = state.router.config();
    let added =
        crate::api::config::merge_remote_models(&mut cfg, &provider, remote, &tags, false);
    let cfg = normalize(cfg);
    state.router.set_config(cfg.clone());
    let db = state.db.lock().map_err(lock_err)?;
    save_config(&db, &cfg)?;
    Ok(added)
}

/// 按**草稿配置**拉取厂商的远端模型列表，只读不写任何持久化状态。
///
/// 供设置页在用户切换厂商但尚未点击「保存」时预览可用模型。
/// 若改走已保存的 `refresh_provider_models`，内存态 Router 仍是切换前的旧厂商，
/// 会导致「无论选哪家都拉到 OpenRouter 的模型」。
#[tauri::command]
pub async fn fetch_remote_models(
    draft: ProviderConfig,
) -> Result<Vec<crate::api::RemoteModel>, String> {
    use crate::api::ChatProvider;
    if draft.base_url.trim().is_empty() {
        return Err("请先填写接口地址".into());
    }
    let exec = crate::api::build_executor(&draft);
    if !exec.ready() {
        return Err("请先填写 API Key".into());
    }
    exec.list_models().await.map_err(|e| e.to_string())
}

/// 一次性保存某供应商的模型目录与收藏（v0.8.0）。
///
/// `set_pinned` 只会给**已经存在于 cfg.models** 的条目打标记，不新增模型。
/// 目录里刚勾选的远端模型必须先 merge_remote_models 写进配置，否则永远收藏不上。
/// 旧实现用 refresh_provider_models 做这件事，但它走 executor_for 重新拉一次
/// 远端，供应商未启用/未填 Key 时直接抛错，整条保存链就断了。
///
/// 这里直接复用设置页已经拉到、用户亲眼看到的 catalogList，不再联网，
/// 也不依赖执行器；合并与收藏在同一个配置快照上完成，一次落盘。
/// 系统集成设置的当前状态。autostart 以**系统实际状态**为准而不是本地缓存，
/// 否则用户从系统设置里关掉后这里还会显示开着。
#[derive(serde::Serialize)]
pub struct SystemSettings {
    pub prevent_sleep: bool,
    pub autostart: bool,
    /// 当前平台是否支持防休眠（Linux 无进程级电源抑制原语）
    pub prevent_sleep_supported: bool,
}

#[tauri::command]
pub fn get_system_settings(state: State<'_, AppState>) -> SystemSettings {
    let db = state.db.lock();
    let prevent_sleep = db
        .ok()
        .and_then(|conn| db::get_setting(&conn, crate::power::SETTING_PREVENT_SLEEP).ok())
        .flatten()
        .as_deref()
        == Some("1");
    SystemSettings {
        prevent_sleep,
        autostart: crate::power::autostart_enabled(),
        prevent_sleep_supported: crate::power::keep_awake_supported(),
    }
}

/// 一次性写入两个设置。任一步失败都不该留下「界面显示已开、实际没生效」：
/// 先把能持久化的落库，再分别 apply，最后回读真实状态交给前端覆盖显示。
#[tauri::command]
pub fn set_system_settings(
    state: State<'_, AppState>,
    prevent_sleep: bool,
    autostart: bool,
) -> Result<SystemSettings, String> {
    // 不支持的平台不能把「已开启」持久化下来，否则下次启动仍会尝试 apply，
    // 界面也会显示一个实际上没生效的开关。
    let effective_sleep = prevent_sleep && crate::power::keep_awake_supported();
    {
        let db = state.db.lock().map_err(lock_err)?;
        db::set_setting(
            &db,
            crate::power::SETTING_PREVENT_SLEEP,
            if effective_sleep { "1" } else { "0" },
        )
        .map_err(|e| e.to_string())?;
    }
    crate::power::set_autostart(autostart)?;
    crate::power::set_keep_awake(effective_sleep);
    Ok(get_system_settings(state))
}

/// 发送系统原生通知（Windows 走 WinRT Toast，Linux 走 freedesktop/D-Bus）。
///
/// 是否发送、是否只在前台外发送由前端策略决定；这里只负责调用
/// tauri-plugin-notification 并返回可读错误，失败不抛出到业务层。
#[tauri::command]
pub fn notify_native(app: AppHandle, title: String, body: String) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    let title = title.trim();
    let body = body.trim();
    if title.is_empty() && body.is_empty() {
        return Err("通知内容为空".into());
    }
    app.notification()
        .builder()
        .title(if title.is_empty() { "Aura" } else { title })
        .body(body)
        .show()
        .map_err(|e| format!("发送系统通知失败：{e}"))
}

#[tauri::command]
pub fn save_provider_catalog(
    state: State<'_, AppState>,
    provider: String,
    remote: Vec<crate::api::RemoteModel>,
    keys: Vec<String>,
) -> Result<usize, String> {
    let mut cfg = state.router.config();
    let is_local = cfg
        .providers
        .iter()
        .find(|p| p.id == provider)
        .map(|p| p.kind.is_local())
        .ok_or_else(|| format!("供应商不存在：{}", provider))?;
    let tags: Vec<String> = if is_local {
        vec!["local".to_string()]
    } else {
        Vec::new()
    };
    crate::api::config::merge_remote_models(&mut cfg, &provider, remote, &tags, false);
    let count = crate::api::config::set_pinned(&mut cfg, &provider, &keys);
    let cfg = normalize(cfg);
    state.router.set_config(cfg.clone());
    let db = state.db.lock().map_err(lock_err)?;
    save_config(&db, &cfg)?;
    Ok(count)
}

/// 设置某供应商的模型收藏：传入完整的已收藏模型 key 列表（幂等覆盖）。
#[tauri::command]
pub fn set_pinned_models(
    state: State<'_, AppState>,
    provider: String,
    keys: Vec<String>,
) -> Result<usize, String> {
    if state.router.config().providers.iter().all(|p| p.id != provider) {
        return Err(format!("供应商不存在：{}", provider));
    }
    let mut cfg = state.router.config();
    let count = crate::api::config::set_pinned(&mut cfg, &provider, &keys);
    let cfg = normalize(cfg);
    state.router.set_config(cfg.clone());
    let db = state.db.lock().map_err(lock_err)?;
    save_config(&db, &cfg)?;
    Ok(count)
}

/// 解析 Ollama `/api/pull` NDJSON 行 → (状态文案, 百分比)。
/// 仅进度类行含 total/completed；manifest 等阶段 percent 为 None。
pub fn parse_pull_line(line: &str) -> Option<(String, Option<f64>)> {
    let v: Value = serde_json::from_str(line).ok()?;
    let status = v.get("status")?.as_str()?.to_string();
    let percent = match (
        v.get("completed").and_then(|c| c.as_u64()),
        v.get("total").and_then(|t| t.as_u64()),
    ) {
        (Some(c), Some(t)) if t > 0 => Some((c as f64 / t as f64 * 100.0 * 10.0).round() / 10.0),
        _ => None,
    };
    Some((status, percent))
}

/// Ollama 模型拉取：POST `/api/pull`（NDJSON 流），进度经 `ollama_pull`
/// 事件推送；完成后自动把新模型合并进配置。返回新增模型数。
#[tauri::command]
pub async fn pull_ollama_model(
    app: AppHandle,
    state: State<'_, AppState>,
    provider: String,
    model: String,
) -> Result<usize, String> {
    use futures_util::StreamExt;
    use tauri::Emitter;

    let base = state
        .router
        .config()
        .providers
        .iter()
        .find(|p| p.id == provider && p.enabled)
        .map(|p| p.base_url.trim_end_matches('/').to_string())
        .ok_or_else(|| "供应商不存在或未启用".to_string())?;
    let resp = reqwest::Client::new()
        .post(format!("{base}/api/pull"))
        .json(&serde_json::json!({ "name": model, "stream": true }))
        .send()
        .await
        .map_err(|e| format!("无法连接 Ollama：{e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("拉取失败（HTTP {status}）：{body}"));
    }

    let mut stream = resp.bytes_stream();
    let mut buf = String::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("读取进度流失败：{e}"))?;
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(pos) = buf.find('\n') {
            let line: String = buf.drain(..=pos).collect();
            if let Some((status, percent)) = parse_pull_line(line.trim()) {
                let _ = app.emit(
                    "ollama_pull",
                    serde_json::json!({
                        "provider": provider,
                        "model": model,
                        "status": status,
                        "percent": percent,
                    }),
                );
            }
        }
    }

    let added = refresh_provider_models(state.clone(), provider.clone()).await?;
    // 用户主动拉取的模型视为已收藏：无需再勾选即可直接使用
    let mut cfg = state.router.config();
    for m in cfg.models.iter_mut() {
        if m.provider == provider && m.id == model {
            m.pinned = true;
        }
    }
    let cfg = normalize(cfg);
    state.router.set_config(cfg.clone());
    {
        let db = state.db.lock().map_err(lock_err)?;
        save_config(&db, &cfg)?;
    }
    let _ = app.emit(
        "ollama_pull",
        serde_json::json!({
            "provider": provider,
            "model": model,
            "status": "done",
            "percent": 100.0,
        }),
    );
    Ok(added)
}

/// 技能在界面上的投影：字段来自磁盘扫描 + 库里的启用覆盖。
#[derive(serde::Serialize)]
pub struct SkillView {
    pub name: String,
    pub description: String,
    pub version: String,
    /// builtin | market | local | workspace
    pub source: String,
    /// 激活期间可用工具白名单；空 = 不收窄
    pub allowed_tools: Vec<String>,
    pub enabled: bool,
    /// 技能目录与 SKILL.md 的绝对路径（展示与删除都用它）
    pub dir: String,
    pub path: String,
}

/// 列出技能：磁盘扫描为准，库只提供启用状态。
///
/// 工作区技能取**当前工作区**（与 runner 的执行目录同一来源）；
/// 没有工作区时只剩全局三个来源，扫描器会自己跳过不存在的目录。
#[tauri::command]
pub fn list_skills(state: State<'_, AppState>) -> Result<Vec<SkillView>, String> {
    let ws = state.workspace.lock().map_err(lock_err)?.clone();
    let skills = crate::agent::skill::scan_with_globals(&ws);
    let db = state.db.lock().map_err(lock_err)?;
    let overrides: HashMap<String, bool> = db::load_skill_rows(&db)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|r| (r.name, r.enabled))
        .collect();
    Ok(skills
        .into_iter()
        .map(|s| SkillView {
            // 没有记录 = 默认启用：用户没动过的技能不该被当成关闭
            enabled: overrides.get(&s.name).copied().unwrap_or(true),
            name: s.name,
            description: s.description,
            version: s.version,
            source: s.source.as_str().to_string(),
            allowed_tools: s.allowed_tools,
            dir: s.dir.to_string_lossy().into_owned(),
            path: s.dir.join("SKILL.md").to_string_lossy().into_owned(),
        })
        .collect())
}

/// 启用/禁用技能。禁用后不进 L1 索引（模型看不到），也不参与激活。
#[tauri::command]
pub fn set_skill_enabled(
    state: State<'_, AppState>,
    name: String,
    enabled: bool,
) -> Result<(), String> {
    let ws = state.workspace.lock().map_err(lock_err)?.clone();
    let skills = crate::agent::skill::scan_with_globals(&ws);
    let Some(sk) = skills.iter().find(|s| s.name == name) else {
        return Err(format!("技能 {name} 不存在，可能已被移动或删除"));
    };
    let db = state.db.lock().map_err(lock_err)?;
    db::set_skill_enabled(
        &db,
        &sk.name,
        &sk.dir.to_string_lossy(),
        sk.source.as_str(),
        enabled,
    )
    .map_err(|e| e.to_string())
}

/// 删除技能（连目录一起删）。
///
/// **目录只从本轮扫描结果取**，不接受前端传路径——扫描出来的目录必然位于
/// 我们自己的技能根目录下，因此不存在任意路径删除。内置技能随应用发布、
/// 工作区技能属于用户的 Git 仓库，两者都不删，只允许禁用/自行清理。
#[tauri::command]
pub fn delete_skill(state: State<'_, AppState>, name: String) -> Result<(), String> {
    let ws = state.workspace.lock().map_err(lock_err)?.clone();
    let skills = crate::agent::skill::scan_with_globals(&ws);
    let Some(sk) = skills.iter().find(|s| s.name == name) else {
        return Err(format!("技能 {name} 不存在，可能已被删除"));
    };
    match crate::agent::skill::deletable(sk.source) {
        Ok(()) => {}
        Err(msg) => return Err(msg.into()),
    }
    std::fs::remove_dir_all(&sk.dir).map_err(|e| format!("删除技能目录失败：{e}"))?;
    let db = state.db.lock().map_err(lock_err)?;
    db::remove_skill_row(&db, &name).map_err(|e| e.to_string())
}

/// 市场里的一个技能（界面投影）。
#[derive(serde::Serialize)]
pub struct MarketSkillView {
    /// 远端 id（provider 内唯一，用于回查安装）
    pub id: String,
    /// 本地安装目录名
    pub slug: String,
    /// 展示名（注册表里的中文名），与技能自身 name 无关
    pub name: String,
    pub description: String,
    pub version: String,
    pub tags: Vec<String>,
    pub author: String,
    /// 这条来自哪个源（官方 / 自定义源名 / SkillHub）
    pub registry: String,
    /// 源标识（用于「只看某个源」的筛选）
    pub provider_id: String,
    /// 上游是否提供完整性校验。**没提供时界面必须明确告知**
    pub integrity_verified: bool,
    /// 市场根目录下是否已有同名目录
    pub installed: bool,
    /// 已安装版本（读不出时为空串）；与 `version` 不同即可提示更新
    pub installed_version: String,
}

/// 市场清单 + 各源失败原因。单个源挂掉不该让整个市场空白。
#[derive(serde::Serialize)]
pub struct MarketList {
    pub skills: Vec<MarketSkillView>,
    pub errors: Vec<String>,
    /// 总条数（源支持分页时有效，否则为 0）
    pub total: usize,
    /// 总页数（源支持分页时有效，否则为 0）
    pub total_pages: usize,
    /// 该源是否分页
    pub paged: bool,
}

/// 一个 Provider 的界面投影。
#[derive(serde::Serialize)]
pub struct MarketProviderView {
    /// 源标识（用于筛选）
    pub id: String,
    /// 展示名
    pub label: String,
    /// 类别：官方 / GitHub / 第三方
    pub kind: String,
    /// 是否可删除
    pub removable: bool,
}

/// 列出全部可用的技能源。
///
/// 前端用它渲染「来源」筛选条。
#[tauri::command]
pub fn list_market_providers(
    state: State<'_, AppState>,
) -> Result<Vec<MarketProviderView>, String> {
    let registry = {
        let db = state.db.lock().map_err(lock_err)?;
        build_registry(&db)?
    };
    Ok(crate::providers::registry::provider_infos(&registry)
        .into_iter()
        .map(|i| MarketProviderView {
            id: i.id,
            label: i.label,
            kind: i.kind.label().to_string(),
            removable: i.removable,
        })
        .collect())
}

/// 一个市场来源（界面投影）。
#[derive(serde::Serialize)]
pub struct SkillSourceView {
    pub name: String,
    pub url: String,
    /// 官方源不可删
    pub removable: bool,
    /// 仓库地址（官方源展示成它的 GitHub 地址）
    pub repo: String,
}

// ── 路径白名单（v0.6.2）─────────────────────────────────────────

/// 白名单条目（前端投影）。
#[derive(serde::Serialize)]
pub struct AllowlistPathView {
    /// 归一化后的绝对路径（正斜杠）
    pub path: String,
    /// 展示名
    pub label: String,
    /// 内置默认项，不可删
    pub builtin: bool,
    /// 是否存在（目录被删了要能看出来）
    pub exists: bool,
}

/// 路径判定结果（前端据此决定是否弹确认框）。
#[derive(serde::Serialize)]
pub struct AllowlistCheck {
    /// "allow" | "confirm" | "reject"
    pub level: String,
    /// 面向用户的说明
    pub reason: String,
    /// 归一化后的绝对路径
    pub path: String,
}

/// 内置默认项：技能目录（skills/local）。
///
/// 让模型能管理自己的技能——写 SKILL.md、删技能、整理目录。
/// 用户删不掉它（builtin=1），但可以在设置里看到它授权了什么。
fn builtin_allowlist() -> Option<(std::path::PathBuf, &'static str)> {
    let dir = crate::agent::skill::local_root()?;
    Some((dir, "技能目录（可让模型管理技能）"))
}

/// 确保内置默认项在库里。
///
/// 每次启动时补一次：老库升级过来时表是空的，得把它加上。
/// 已存在则不动（用户可能改过展示名）。
pub fn ensure_builtin_allowlist(db: &Connection) {
    let Some((dir, label)) = builtin_allowlist() else {
        return;
    };
    let path = crate::paths::display(&dir);
    let _ = db::add_allowlist(db, &path, label, true);
}

/// 读某会话的操作时间线。
///
/// **对话级隔离**：只返回该 `session_id` 的记录。
#[tauri::command]
pub fn list_timeline(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Vec<crate::timeline::TimelineEntry>, String> {
    let db = state.db.lock().map_err(lock_err)?;
    db::load_timeline(&db, &session_id).map_err(|e| e.to_string())
}

/// 导出某会话的操作时间线为 Markdown。
///
/// 数据能被用户带走 —— 「透明」不只是界面上的一个视图。
#[tauri::command]
pub fn export_timeline(
    state: State<'_, AppState>,
    session_id: String,
    title: Option<String>,
) -> Result<String, String> {
    let entries = {
        let db = state.db.lock().map_err(lock_err)?;
        db::load_timeline(&db, &session_id).map_err(|e| e.to_string())?
    };
    Ok(crate::timeline::to_markdown(
        title.as_deref().unwrap_or("未命名会话"),
        &entries,
    ))
}

/// 一个候选路径（`@` 引用面板用）。文件与目录都在内。
#[derive(Debug, Clone, serde::Serialize)]
pub struct FileCandidate {
    /// 插入输入框的路径：工作区内的用**相对路径**，授权目录用绝对路径
    pub path: String,
    /// 文件名（展示用）
    pub name: String,
    /// 所在目录（展示用）
    pub dir: String,
    /// 是目录吗
    pub is_dir: bool,
}

/// 右侧文件浏览面板的一条目录项（v0.8.0）。
#[derive(Debug, Clone, serde::Serialize)]
pub struct DirEntryView {
    /// 文件名（展示用）
    pub name: String,
    /// 工作区相对路径（前导 `/`），或工作区外白名单目录的盘符绝对路径；
    /// 可直接作为下一次 list_directory / read_file_text 的 `path`
    pub path: String,
    /// 是目录吗
    pub is_dir: bool,
    /// 文件大小（字节，目录为 0）
    pub size: u64,
    /// 修改时间（Unix 毫秒，0 表示读不到）
    pub modified_ms: u64,
    /// 绝对路径（不含 `\\?\` 扩展前缀，盘符用正斜杠）。
    /// 图片预览走 asset protocol 时，前端据此拼 `asset://` URL 定位真实文件；
    /// 与 `path`（工作区相对、用于后续 list/read）互为补充。
    pub absolute_path: String,
}

/// 列出工作区里匹配的文件（`@` 引用面板用）。
///
/// 搜的是**会话自己的工作区**（不是全局单值——见不变量 20），
/// 外加用户授权的白名单目录（授权目录里的文件模型也能读）。
/// 工作区内的文件给相对路径，授权目录里的给绝对路径。
#[tauri::command]
pub fn list_workspace_files(
    state: State<'_, AppState>,
    session_id: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<FileCandidate>, String> {
    let limit = limit.unwrap_or(50).clamp(1, 200);

    // 会话自己的工作区；查不到（内存新建、尚未落库）才回落全局。
    let workspace = {
        let db = state.db.lock().map_err(lock_err)?;
        db::load_session_workspace(&db, &session_id)
            .ok()
            .flatten()
            .filter(|s| !s.is_empty())
    };
    let workspace = match workspace {
        Some(w) => PathBuf::from(w),
        None => state.workspace.lock().map_err(lock_err)?.clone(),
    };
    if workspace.as_os_str().is_empty() || !workspace.is_dir() {
        return Ok(Vec::new());
    }

    let allowlist = {
        let db = state.db.lock().map_err(lock_err)?;
        allowlist_paths(&db)
    };
    let scope = crate::tools::AccessScope::new(workspace.clone(), allowlist)
        .map_err(|e| format!("{e}"))?;

    let mut out: Vec<FileCandidate> = Vec::new();
    let roots = scope.roots().to_vec();
    for (idx, root) in roots.iter().enumerate() {
        // 第 0 个根是工作区，其余是授权目录。
        let is_workspace = idx == 0;
        let hits = crate::tools::search::list_paths(root, &query, limit);
        for hit in hits {
            // 目录保留结尾的 `/`（`app/` 与文件 `app` 靠它区分），
            // 但算「所在目录」与「文件名」时要去掉。
            let trimmed = hit.path.trim_end_matches('/').to_string();
            let (path, dir) = if is_workspace {
                let dir = match trimmed.rfind('/') {
                    Some(p) => trimmed[..p].to_string(),
                    None => String::new(),
                };
                (hit.path.clone(), dir)
            } else {
                let abs = crate::paths::display(&root.join(&trimmed));
                let dir = match abs.rfind('/') {
                    Some(p) => abs[..p].to_string(),
                    None => String::new(),
                };
                // 绝对路径的目录也保留结尾斜杠
                (format!("{abs}/"), dir)
            };
            let name = trimmed.rsplit('/').next().unwrap_or(&trimmed).to_string();
            out.push(FileCandidate {
                path,
                name,
                dir,
                is_dir: hit.is_dir,
            });
            if out.len() >= limit {
                break;
            }
        }
        if out.len() >= limit {
            break;
        }
    }
    Ok(out)
}

/// 把目录项拼成前端下一次要传回来的路径（v0.8.0）。
///
/// 不能用 `canonicalize()` 后的磁盘绝对路径：Windows 上它带 `\\?\` 扩展前缀，
/// 转成 `//?/E:/...` 后 `resolve_path` 不认这是盘符路径，会把它当工作区相对
/// 路径逐段检查，于是 `E:` 命中「路径段不能包含冒号」——用户点开任意子目录都会报错。
/// 相对写法同时避免把工作区在磁盘上的绝对位置暴露给界面。
fn join_panel_path(base: &str, name: &str) -> String {
    let base = base.trim();
    let base = base.strip_prefix("//?/").unwrap_or(base);
    if base.is_empty() || base == "/" {
        return format!("/{name}");
    }
    format!("{}/{name}", base.trim_end_matches('/'))
}

/// 文件面板的路径上下文：会话工作区 + 运行时白名单（v0.8.1 P05）。
///
/// 从 `AppState` 取出后转成 owned 值，才能送进 `spawn_blocking` 的
/// `'static` 闭包——`State<'_, _>` 是借用，不能跨线程持有。
pub(crate) fn panel_context(
    state: &State<'_, AppState>,
    session_id: &str,
) -> Result<(PathBuf, Vec<PathBuf>), String> {
    // 会话自己的工作区；查不到（内存新建、尚未落库）才回落全局。
    let workspace = {
        let db = state.db.lock().map_err(lock_err)?;
        db::load_session_workspace(&db, session_id)
            .ok()
            .flatten()
            .filter(|s| !s.is_empty())
    };
    let workspace = match workspace {
        Some(w) => PathBuf::from(w),
        None => state.workspace.lock().map_err(lock_err)?.clone(),
    };
    let allowlist = {
        let db = state.db.lock().map_err(lock_err)?;
        allowlist_paths(&db)
    };
    Ok((workspace, allowlist))
}

/// 目录列举结果（v0.8.1 P06）。
///
/// 超上限时不再把几千条一次性塞进 JSON：只回前 [`MAX_DIR_ENTRIES`] 条，
/// 并用 `truncated` / `total` 让前端明确提示「已截断」，而不是静默少显示。
#[derive(serde::Serialize)]
pub struct DirectoryListing {
    pub entries: Vec<DirEntryView>,
    pub truncated: bool,
    pub total: usize,
}

const MAX_DIR_ENTRIES: usize = 2000;

/// 列出某个目录下的条目（右侧文件浏览面板用，v0.8.0）。
///
/// 路径语义与工具一致（见 `tools::resolve_path`）：相对路径按会话工作区解析，
/// 前导 `/` 是工作区根，`C:/...` 是盘符绝对路径。访问范围受工作区 + 白名单约束。
///
/// v0.8.1 P05：命令改 `async`，磁盘 IO 整体下沉到阻塞池。同步版本在
/// 上千条目录的 `read_dir` + 逐条 `metadata` 期间会占住 IPC 线程，
/// 前端 `invoke` 迟迟不返回，表现为「整个应用卡住」。
#[tauri::command]
pub async fn list_directory(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> Result<DirectoryListing, String> {
    let (workspace, allowlist) = panel_context(&state, &session_id)?;
    tokio::task::spawn_blocking(move || {
        list_directory_blocking(workspace, allowlist, &path)
    })
    .await
    .map_err(|e| format!("目录列举异常: {e}"))?
}

/// 纯磁盘部分：抽出来是为了能脱离 AppState / SQLite 直接单测。
fn list_directory_blocking(
    workspace: PathBuf,
    allowlist: Vec<PathBuf>,
    path: &str,
) -> Result<DirectoryListing, String> {
    if workspace.as_os_str().is_empty() || !workspace.is_dir() {
        return Ok(DirectoryListing { entries: Vec::new(), truncated: false, total: 0 });
    }
    let scope = crate::tools::AccessScope::new(workspace, allowlist)
        .map_err(|e| format!("{e}"))?;

    let target = crate::tools::resolve_path(&scope, path)?;
    let target = crate::tools::ensure_allowed(&scope, &target)?;
    let meta = std::fs::metadata(&target).map_err(|e| format!("目录不存在: {e}"))?;
    if !meta.is_dir() {
        return Err(format!("不是目录: {path}"));
    }

    let mut out: Vec<DirEntryView> = Vec::new();
    let mut total = 0usize;
    let mut truncated = false;
    for entry in std::fs::read_dir(&target).map_err(|e| format!("读取目录失败: {e}"))? {
        let entry = entry.map_err(|e| format!("读取目录失败: {e}"))?;
        total += 1;
        if out.len() >= MAX_DIR_ENTRIES {
            truncated = true;
            // 只计数、不再逐条 metadata：超大目录不该为「告诉用户有多少条」
            // 付几千次系统调用。
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let next_path = join_panel_path(path, &name);
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let meta = entry.metadata().ok();
        let size = meta.as_ref().map(|m| if is_dir { 0 } else { m.len() }).unwrap_or(0);
        let modified_ms = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        // 绝对路径：以已解析的目录绝对路径为基拼接文件名，再剥离 `\\?\`
        // 扩展前缀、统一为正斜杠——前端拿来直接拼 `asset://localhost/<此路径>`，
        // 资产协议侧会自行 canonicalize 命中 scope，无需我们保留前缀。
        let abs = target.join(&name);
        let abs_str = abs.to_string_lossy().to_string();
        let abs_str = abs_str
            .strip_prefix(r"\\?\")
            .unwrap_or(&abs_str)
            .replace('\\', "/");
        out.push(DirEntryView {
            name,
            // 工作区相对路径（前导 /）；工作区外的白名单目录才用盘符绝对路径。
            // 绝不能回传 canonicalize 后带 \\?\ 前缀的磁盘路径。
            path: next_path,
            is_dir,
            size,
            modified_ms,
            absolute_path: abs_str,
        });
    }

    // 目录优先，其次按名称排序（不区分大小写更符合直觉）。
    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(DirectoryListing { entries: out, truncated, total })
}

/// 读取文本文件内容（右侧文件浏览面板预览用，v0.8.0）。
///
/// 上限 256KB，超限或非 UTF-8 直接返回可读错误；访问范围同样受工作区 + 白名单约束。
/// v0.8.1 P05：与 `list_directory` 一样改 async + 阻塞池，大文件读盘不再卡住 IPC。
#[tauri::command]
pub async fn read_file_text(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> Result<String, String> {
    let (workspace, allowlist) = panel_context(&state, &session_id)?;
    tokio::task::spawn_blocking(move || {
        read_file_text_blocking(workspace, allowlist, &path)
    })
    .await
    .map_err(|e| format!("文件读取异常: {e}"))?
}

fn read_file_text_blocking(
    workspace: PathBuf,
    allowlist: Vec<PathBuf>,
    path: &str,
) -> Result<String, String> {
    const MAX_PREVIEW_BYTES: u64 = 256 * 1024;
    if workspace.as_os_str().is_empty() || !workspace.is_dir() {
        return Err("尚未选择工作区".into());
    }
    let scope = crate::tools::AccessScope::new(workspace, allowlist)
        .map_err(|e| format!("{e}"))?;

    let target = crate::tools::resolve_path(&scope, path)?;
    let target = crate::tools::ensure_allowed(&scope, &target)?;
    let meta = std::fs::metadata(&target).map_err(|e| format!("文件不存在: {e}"))?;
    if meta.is_dir() {
        return Err("是目录，无法作为文本预览".into());
    }
    if meta.len() > MAX_PREVIEW_BYTES {
        return Err(format!(
            "文件过大（{} KB），暂不支持预览（上限 {} KB）",
            meta.len() / 1024,
            MAX_PREVIEW_BYTES / 1024
        ));
    }
    std::fs::read_to_string(&target).map_err(|_| "无法读取为 UTF-8 文本（可能是二进制文件）".to_string())
}

/// 流式文件块（v0.8.1 P06）。`done` 是结束标记，不带文本。
#[derive(Clone, serde::Serialize)]
pub struct FileChunk {
    pub index: u32,
    pub text: String,
    pub done: bool,
}

/// 流式读取的收尾信息，作为 `invoke` 的返回值。
#[derive(serde::Serialize)]
pub struct FileStreamMeta {
    pub total_bytes: u64,
    pub sent_bytes: u64,
    pub truncated: bool,
}

const FILE_CHUNK_BYTES: usize = 256 * 1024;
const MAX_FILE_STREAM_BYTES: u64 = 2 * 1024 * 1024;

/// 分块读取文本文件（v0.8.1 P06）。
///
/// 旧版 `read_file_text` 把整个文件字符串作为一次 `invoke` 返回值：
/// 2MB 文本会同时存在「读取 → 克隆 → JSON 序列化」三份拷贝，单次超大
/// IPC 载荷还会让 WebView 反序列化顿一下。这里用 `Channel` 按 256KB
/// 分块推送；超过 2MB 明确截断并回传 total / sent，前端给出提示。
///
/// `read_file_text` 保留给「只要一小段文本」的调用方（<=256KB），
/// 文件面板预览统一走这条通道。
#[tauri::command]
pub async fn read_file_stream(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    channel: tauri::ipc::Channel<FileChunk>,
) -> Result<FileStreamMeta, String> {
    let (workspace, allowlist) = panel_context(&state, &session_id)?;
    tokio::task::spawn_blocking(move || {
        let batch = read_file_chunks(workspace, allowlist, &path)?;
        let last = batch.chunks.len() as u32;
        for (i, text) in batch.chunks.iter().enumerate() {
            channel
                .send(FileChunk {
                    index: i as u32,
                    text: text.clone(),
                    done: false,
                })
                .map_err(|e| e.to_string())?;
        }
        channel
            .send(FileChunk {
                index: last,
                text: String::new(),
                done: true,
            })
            .map_err(|e| e.to_string())?;
        Ok(FileStreamMeta {
            total_bytes: batch.total_bytes,
            sent_bytes: batch.sent_bytes,
            truncated: batch.truncated,
        })
    })
    .await
    .map_err(|e| format!("文件流式读取异常: {e}"))?
}

struct FileChunkBatch {
    chunks: Vec<String>,
    total_bytes: u64,
    sent_bytes: u64,
    truncated: bool,
}

/// 读文件并切成 UTF-8 安全的块。
///
/// 按**行**累积到 256KB 再切：换行是 ASCII，多字节字符绝不会跨块被切断，
/// 不需要额外的字符边界修补。非 UTF-8 字节用 lossy 替换，预览不至于
/// 整个打不开（旧版是直接报错）。
fn read_file_chunks(
    workspace: PathBuf,
    allowlist: Vec<PathBuf>,
    path: &str,
) -> Result<FileChunkBatch, String> {
    use std::io::{BufRead, BufReader};

    if workspace.as_os_str().is_empty() || !workspace.is_dir() {
        return Err("尚未选择工作区".into());
    }
    let scope = crate::tools::AccessScope::new(workspace, allowlist)
        .map_err(|e| format!("{e}"))?;
    let target = crate::tools::resolve_path(&scope, path)?;
    let target = crate::tools::ensure_allowed(&scope, &target)?;
    let meta = std::fs::metadata(&target).map_err(|e| format!("文件不存在: {e}"))?;
    if meta.is_dir() {
        return Err("是目录，无法作为文本预览".into());
    }
    let total_bytes = meta.len();
    let file = std::fs::File::open(&target).map_err(|e| format!("无法打开文件: {e}"))?;
    let mut reader = BufReader::new(file);

    let mut chunks = Vec::new();
    let mut pending = Vec::<u8>::new();
    let mut line = Vec::<u8>::new();
    let mut sent_bytes = 0u64;
    let mut truncated = false;

    loop {
        line.clear();
        let n = reader
            .read_until(b'\n', &mut line)
            .map_err(|e| format!("读取文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        if sent_bytes + pending.len() as u64 + line.len() as u64 > MAX_FILE_STREAM_BYTES {
            truncated = true;
            break;
        }
        pending.extend_from_slice(&line);
        if pending.len() >= FILE_CHUNK_BYTES {
            sent_bytes += pending.len() as u64;
            chunks.push(String::from_utf8_lossy(&pending).into_owned());
            pending.clear();
        }
    }
    if !pending.is_empty() {
        sent_bytes += pending.len() as u64;
        chunks.push(String::from_utf8_lossy(&pending).into_owned());
    }
    Ok(FileChunkBatch {
        chunks,
        total_bytes,
        sent_bytes,
        truncated,
    })
}

/// 列出全部白名单条目（内置 + 用户添加）。
#[tauri::command]
pub fn list_allowlist_paths(state: State<'_, AppState>) -> Result<Vec<AllowlistPathView>, String> {    let db = state.db.lock().map_err(lock_err)?;
    let rows = db::load_allowlist(&db).map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let exists = std::path::PathBuf::from(&r.path).is_dir();
            AllowlistPathView {
                path: r.path,
                label: r.label,
                builtin: r.builtin,
                exists,
            }
        })
        .collect())
}

/// 判定一个路径能否加入白名单。**只判定不落库。**
///
/// 前端拿它决定「直接添加」还是「弹确认框」还是「禁用按钮」。
#[tauri::command]
pub fn check_allowlist_path(path: String) -> Result<AllowlistCheck, String> {
    let normalized = crate::paths::normalize(&path)?;
    let verdict = crate::paths::classify(&normalized);
    Ok(AllowlistCheck {
        level: verdict.level().to_string(),
        reason: verdict.reason(),
        path: crate::paths::display(&normalized),
    })
}

/// 添加前的判定结果：归一化路径 + 展示名。
#[derive(Debug)]
struct AllowlistAddition {
    path: String,
    label: String,
}

/// **写入前的最终判定**。
///
/// 这是白名单安全边界的最后一道闸门：**后端重新判定**，
/// 不信任前端传来的判定结果与 `acknowledged`。
///
/// `acknowledged` 的语义只有一条：「用户看到了警告并点了确认」。
/// 它**不能**用来绕过硬拒档——否则绕过前端直接调命令就能把
/// `C:/Windows/System32` 加进白名单。
fn verify_allowlist_add(
    path: &str,
    label: Option<&str>,
    acknowledged: bool,
) -> Result<AllowlistAddition, String> {
    let normalized = crate::paths::normalize(path)?;
    let verdict = crate::paths::classify(&normalized);
    match &verdict {
        crate::paths::Verdict::Reject { reason } => {
            return Err(format!("不能添加：{reason}"));
        }
        crate::paths::Verdict::Confirm { reason } => {
            if !acknowledged {
                return Err(format!("需要确认：{reason}"));
            }
        }
        crate::paths::Verdict::Allow => {}
    }
    let label = label
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .unwrap_or_else(|| default_allowlist_label(&normalized));
    Ok(AllowlistAddition {
        path: crate::paths::display(&normalized),
        label,
    })
}

/// 添加白名单路径。
#[tauri::command]
pub fn add_allowlist_path(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    label: Option<String>,
    acknowledged: bool,
) -> Result<Vec<AllowlistPathView>, String> {
    let addition = verify_allowlist_add(&path, label.as_deref(), acknowledged)?;
    {
        let db = state.db.lock().map_err(lock_err)?;
        db::add_allowlist(&db, &addition.path, &addition.label, false)
            .map_err(|e| e.to_string())?;
    }
    // C53：新白名单目录注册进资产协议范围（与 read_file_text 同一闸门）。
    let _ = app
        .asset_protocol_scope()
        .allow_directory(PathBuf::from(&addition.path), true);
    list_allowlist_paths(state)
}

/// 移除白名单路径。内置默认项不可删。
#[tauri::command]
pub fn remove_allowlist_path(
    state: State<'_, AppState>,
    path: String,
) -> Result<Vec<AllowlistPathView>, String> {
    {
        let db = state.db.lock().map_err(lock_err)?;
        let removed = db::remove_allowlist(&db, &path).map_err(|e| e.to_string())?;
        if !removed {
            return Err("内置默认项不可删除".into());
        }
    }
    list_allowlist_paths(state)
}

/// 白名单路径的默认展示名：取目录名。
fn default_allowlist_label(path: &std::path::Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "授权目录".to_string())
}

/// 运行时使用的白名单路径列表（canonical 后的绝对路径）。
///
/// 供 `send_message` 构造 [`crate::tools::AccessScope`]。
/// 不存在的目录直接跳过——它授权了也没用，模型访问不到。
pub fn allowlist_paths(db: &Connection) -> Vec<std::path::PathBuf> {
    let Ok(rows) = db::load_allowlist(db) else {
        return Vec::new();
    };
    rows.into_iter()
        .filter_map(|r| {
            let p = std::path::PathBuf::from(&r.path);
            p.is_dir().then_some(p)
        })
        .collect()
}

/// 官方源 + 用户添加的源。顺序即合并优先级（官方永远第一）。
fn collect_sources(db: &Connection) -> Result<Vec<RegistrySource>, String> {
    let official = official_source();
    let mut out = vec![official.clone()];
    for row in db::load_skill_sources(db).map_err(|e| e.to_string())? {
        if row.url == official.url {
            continue; // 用户把官方仓库又加了一遍：忽略，避免重复请求
        }
        out.push(RegistrySource {
            name: row.name,
            url: row.url,
        });
    }
    Ok(out)
}

/// 构造当前的 Provider 注册表。
///
/// **官方源必须排第一**——合并规则（官方优先、同 slug 先到先得）依赖这个顺序。
fn build_registry(db: &Connection) -> Result<ProviderRegistry, String> {
    let sources = collect_sources(db)?;
    Ok(ProviderRegistry::new(sources, true))
}

fn source_view(src: &RegistrySource) -> SkillSourceView {
    SkillSourceView {
        name: src.name.clone(),
        url: src.url.clone(),
        removable: src.name != OFFICIAL_NAME,
        repo: src.url.clone(),
    }
}

#[tauri::command]
pub fn list_skill_sources(state: State<'_, AppState>) -> Result<Vec<SkillSourceView>, String> {
    let db = state.db.lock().map_err(lock_err)?;
    let sources = collect_sources(&db)?;
    Ok(sources.iter().map(source_view).collect())
}

/// 添加自定义源。只接受 GitHub 仓库地址，归一化后入库。
#[tauri::command]
pub fn add_skill_source(
    state: State<'_, AppState>,
    url: String,
) -> Result<Vec<SkillSourceView>, String> {
    let normalized = normalize_repo(&url)?;
    let name = repo_label(&url)?;
    let official = official_source();
    if normalized == official.url {
        return Err("这就是官方源，无需重复添加".into());
    }
    {
        let db = state.db.lock().map_err(lock_err)?;
        db::add_skill_source(&db, &normalized, &name).map_err(|e| e.to_string())?;
        let sources = collect_sources(&db)?;
        return Ok(sources.iter().map(source_view).collect());
    }
}

#[tauri::command]
pub fn remove_skill_source(
    state: State<'_, AppState>,
    url: String,
) -> Result<Vec<SkillSourceView>, String> {
    let official = official_source();
    if url == official.url {
        return Err("官方源不可删除".into());
    }
    let db = state.db.lock().map_err(lock_err)?;
    db::remove_skill_source(&db, &url).map_err(|e| e.to_string())?;
    let sources = collect_sources(&db)?;
    Ok(sources.iter().map(source_view).collect())
}

/// 拉取全部源的清单。单个源失败体现在 `errors` 里，不影响其它源。
#[tauri::command]
pub async fn list_market_skills(
    state: State<'_, AppState>,
    provider_id: Option<String>,
    query: Option<String>,
    page: Option<usize>,
) -> Result<MarketList, String> {
    let registry = {
        let db = state.db.lock().map_err(lock_err)?;
        build_registry(&db)?
    };
    let root = crate::agent::skill::market_root();
    let q = ListQuery {
        query: query.unwrap_or_default(),
        page: page.unwrap_or(1),
        limit: 30,
    };

    // 指定了源就只拉那个源；不指定则聚合全部源。
    let (skills, errors, total, total_pages, paged) = match provider_id.as_deref() {
        Some(pid) if !pid.is_empty() => match registry.list_one(pid, &q).await {
            Ok(page) => (page.skills, Vec::new(), page.total, page.total_pages, page.paged),
            Err(e) => (Vec::new(), vec![e], 0, 0, false),
        },
        _ => {
            let agg = registry.list_all(&q).await;
            (agg.skills, agg.errors, 0, 0, false)
        }
    };

    let skills = skills
        .into_iter()
        .map(|s| {
            let dir = root.as_ref().map(|r| r.join(&s.slug));
            let installed = dir.as_ref().map(|d| d.is_dir()).unwrap_or(false);
            let installed_version = match (&dir, installed) {
                (Some(d), true) => crate::market::installed_version_of(d),
                _ => String::new(),
            };
            MarketSkillView {
                id: s.id,
                slug: s.slug,
                name: s.name,
                description: s.description,
                version: s.version,
                tags: s.tags,
                author: s.author,
                registry: s.provider_label,
                provider_id: s.provider_id,
                integrity_verified: s.integrity.is_verified(),
                installed,
                installed_version,
            }
        })
        .collect();

    Ok(MarketList {
        skills,
        errors,
        total,
        total_pages,
        paged,
    })
}

/// 下载并审查一个技能包，返回权限与风险清单（不写入任何东西）。
#[tauri::command]
pub async fn inspect_market_skill(
    state: State<'_, AppState>,
    id: String,
) -> Result<crate::market::Inspection, String> {
    let root = crate::agent::skill::market_root()
        .ok_or_else(|| "技能目录未初始化，请重启应用".to_string())?;
    let registry = {
        let db = state.db.lock().map_err(lock_err)?;
        build_registry(&db)?
    };
    let entry = registry.resolve(&id).await?;
    crate::market::inspect(&registry, &entry, &root).await
}

/// 安装/更新市场技能。
///
/// **不信任前端传来的地址与哈希**：按 id 重新拉清单解析，`accept_risky`
/// 只是「用户已看过高危清单」的一个确认位，不能跳过审查本身。
#[tauri::command]
pub async fn install_market_skill(
    state: State<'_, AppState>,
    id: String,
    accept_risky: bool,
    update: bool,
) -> Result<crate::market::InstallSummary, String> {
    let root = crate::agent::skill::market_root()
        .ok_or_else(|| "技能目录未初始化，请重启应用".to_string())?;
    let registry = {
        let db = state.db.lock().map_err(lock_err)?;
        build_registry(&db)?
    };
    let entry = registry.resolve(&id).await?;
    let result = crate::market::install(&registry, &entry, &root, accept_risky, update).await;
    // 高风险安装只在**确实装了**之后记：审查阶段就放弃的安装不算事件，
    // 否则用户每点一次「取消」都会在安全面板里多一条噪音。
    if accept_risky {
        if let Ok(summary) = &result {
            crate::security::log_simple(
                crate::security::Kind::RiskyInstall,
                "",
                &id,
                &format!("用户确认后安装了高风险技能（{}）", summary.skill_name),
                "install_risky",
            );
        }
    }
    result
}

#[tauri::command]
pub fn get_api_config(state: State<'_, AppState>) -> ApiConfig {
    let cfg = state.router.config();
    // 取第一个启用的供应商，不再硬编码 OpenRouter
    let target = cfg.providers.iter().find(|p| p.enabled);
    let key = target.map(|p| p.api_key.clone()).unwrap_or_default();
    ApiConfig {
        provider: target.map(|p| p.id.clone()).unwrap_or_default(),
        api_key: mask_key(&key),
        has_key: !key.trim().is_empty(),
    }
}

/// 清除某个供应商的 API Key（v0.8.1 C46）。
///
/// 单独一条命令，而不是靠 `set_api_config` 传空串——空串在旧语义里表示
/// 「不变」，用户想删 Key 时分不清自己是没生效还是没触发。
#[tauri::command]
pub fn clear_provider_key(
    state: State<'_, AppState>,
    provider: String,
) -> Result<(), String> {
    let target_id = {
        let cfg = state.router.config();
        cfg.providers
            .iter()
            .find(|p| p.id == provider)
            .map(|p| p.id.clone())
            .ok_or_else(|| "供应商不存在".to_string())?
    };
    state.router.set_provider_key(&target_id, Some(String::new()));
    let mut cfg = state.router.config();
    {
        let db = state.db.lock().map_err(lock_err)?;
        crate::api::config::save_config(&db, &cfg)?;
    }
    crate::security::log_simple(
        crate::security::Kind::BlockedCommand,
        "",
        &target_id,
        "用户清除了该供应商的 API Key",
        "clear_provider_key",
    );
    Ok(())
}

#[tauri::command]
pub fn set_api_config(
    state: State<'_, AppState>,
    provider: String,
    api_key: String,
) -> Result<(), String> {
    let key = api_key.trim().to_string();
    // provider 为空或不存在时，回落到第一个启用的供应商
    let target_id = {
        let cfg = state.router.config();
        cfg.providers
            .iter()
            .find(|p| p.id == provider)
            .or_else(|| cfg.providers.iter().find(|p| p.enabled))
            .map(|p| p.id.clone())
            .ok_or_else(|| "尚未配置模型供应商".to_string())?
    };
    // 环境变量仅对 OpenRouter 保留历史兜底（该 provider 的 id 恰为 openrouter）
    let effective = if key.is_empty() && target_id == "openrouter" {
        std::env::var("OPENROUTER_API_KEY")
            .ok()
            .filter(|k| !k.trim().is_empty())
    } else {
        Some(key.clone())
    };
    state.router.set_provider_key(&target_id, effective);
    let mut cfg = state.router.config();
    if let Some(p) = cfg.providers.iter_mut().find(|p| p.id == target_id) {
        // 持久化原始输入（空串=清除）；环境变量仅作运行时兜底
        p.api_key = key;
    }
    let db = state.db.lock().map_err(lock_err)?;
    save_config(&db, &cfg)
}

#[tauri::command]
pub async fn remove_workspace(
    state: State<'_, AppState>,
    path: String,
    session_ids: Vec<String>,
) -> Result<(), String> {
    let _ = path; // 保留参数兼容；删除按会话 id 精确执行
    {
        let mut sessions = state.sessions.lock().await;
        for id in &session_ids {
            sessions.remove(id);
        }
    }
    let db = state.db.lock().map_err(lock_err)?;
    // v0.10.0：只删本次提交的会话 id（当前模式列表），
    // 不能按工作区路径整片删——同一目录下的另一模式会话会被误杀。
    for id in &session_ids {
        db::delete_session(&db, id).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 列出本机可用于「在…中打开」的应用（v0.8.0）。
/// 资源管理器始终可用且是默认项，其余按实际安装的编辑器排列。
#[tauri::command]
pub fn list_open_apps(mode: Option<String>) -> Vec<crate::apps::OpenAppView> {
    let mode = mode.unwrap_or_else(|| "code".to_string());
    crate::apps::installed_apps_for(&mode)
}

/// 在指定应用里打开**当前会话自己的工作区**。
///
/// 目录不从前端传：`AppState.workspace` 是「当前聚焦哪个」的 UI 状态，
/// 用错会在别的目录里打开（DEV.md 不变量 #20）。路径白名单在这里不适用：
/// 这是用户主动打开本机应用，不是模型的文件访问。
#[tauri::command]
pub fn open_in_app(
    state: State<'_, AppState>,
    app_id: String,
    session_id: String,
) -> Result<(), String> {
    let workspace = {
        let db = state.db.lock().map_err(lock_err)?;
        db::load_session_workspace(&db, &session_id)
            .ok()
            .flatten()
            .filter(|s| !s.is_empty())
    };
    let workspace = match workspace {
        Some(w) => PathBuf::from(w),
        None => state.workspace.lock().map_err(lock_err)?.clone(),
    };
    crate::apps::open_in(&app_id, &workspace)
}

/// `/goal`：读取当前会话的长期目标。存 settings 表，不新增 schema。
#[tauri::command]
pub fn get_session_goal(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<String, String> {
    let db = state.db.lock().map_err(lock_err)?;
    Ok(db::get_setting(&db, &format!("goal:{session_id}"))
        .ok()
        .flatten()
        .unwrap_or_default())
}

#[tauri::command]
pub fn set_session_goal(
    state: State<'_, AppState>,
    session_id: String,
    text: String,
) -> Result<(), String> {
    let db = state.db.lock().map_err(lock_err)?;
    db::set_setting(&db, &format!("goal:{session_id}"), text.trim())
        .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
pub struct ExportBundle {
    pub conversation_md: String,
    pub timeline_md: String,
    pub updater_log: String,
}

/// 会话历史转可读 Markdown；工具结果也是 user 角色，按引用块展示。
fn format_conversation_md(history: &[Value], title: &str) -> String {
    let mut out = format!("# {title}\n\n");
    for m in history {
        let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let content = m.get("content").and_then(|v| v.as_str()).unwrap_or("");
        if content.trim().is_empty() {
            continue;
        }
        if role == "user" {
            out.push_str(&format!("> {content}\n\n"));
        } else if role == "assistant" {
            out.push_str(&format!("{content}\n\n"));
        }
    }
    out
}

/// `/export`：把当前会话整理成可读三件套，前端用 fflate 打包成 zip。
#[tauri::command]
pub fn export_session_bundle(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    title: Option<String>,
) -> Result<ExportBundle, String> {
    let (history, entries) = {
        let db = state.db.lock().map_err(lock_err)?;
        let history = db::load_history(&db, &session_id)
            .ok()
            .flatten()
            .map(|(h, _)| h)
            .unwrap_or_default();
        let entries = db::load_timeline(&db, &session_id).unwrap_or_default();
        (history, entries)
    };
    let title = title.as_deref().unwrap_or("未命名会话");
    let log_path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("logs")
        .join("updater.log");
    let updater_log = std::fs::read_to_string(&log_path)
        .unwrap_or_else(|e| format!("（读取更新日志失败：{e}）"));
    Ok(ExportBundle {
        conversation_md: format_conversation_md(&history, title),
        timeline_md: crate::timeline::to_markdown(title, &entries),
        updater_log,
    })
}

/// 允许通过 `write_export_bundle` 落盘的扩展名。
///
/// 这条命令能把任意字节写到用户任选的路径，是绕开 plugin-fs 权限的
/// **唯一出口**——不设白名单，前端就等于持有一个任意文件写入原语
/// （写个 `.bat` 到启动目录即可持久化）。名单只收真实在用的导出格式：
/// 会话日志 `.zip`、用量 `.csv`，以及计划内的 `.md`。
const EXPORT_EXTENSIONS: &[&str] = &["zip", "csv", "md"];

/// 最近的安全事件（v0.8.0 C42）。
///
/// 默认 100 条：够看清「刚才发生了什么」，又不会让设置页一次拉几十兆。
#[tauri::command]
pub fn security_list_events(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<db::SecurityEvent>, String> {
    let limit = limit.unwrap_or(100).clamp(1, 5000);
    let db = state.db.lock().map_err(lock_err)?;
    db::list_security_events(&db, limit).map_err(|e| e.to_string())
}

/// 导出全部安全事件为 CSV。
///
/// 走 [`write_export_bundle`] 同一条落盘通道，因此**自动继承**扩展名白名单
/// 与系统目录拦截（C36）——安全导出不能成为绕过安全校验的后门。
#[tauri::command]
pub fn security_export_events(
    state: State<'_, AppState>,
    path: String,
) -> Result<usize, String> {
    let events = {
        let db = state.db.lock().map_err(lock_err)?;
        db::list_security_events(&db, 10_000).map_err(|e| e.to_string())?
    };
    let csv = crate::security::events::to_csv(&events);
    write_export_bundle(path, csv.into_bytes())?;
    Ok(events.len())
}

/// 前端打包好 zip 后由后端落盘，绕开 plugin-fs 对任意保存路径的权限限制。
///
/// 落盘前两道闸（v0.8.0 C36）：
/// 1. **扩展名白名单**——只写导出文件，不写可执行/脚本；
/// 2. **路径复用 `paths::classify` 的硬拒档**——系统目录（Windows、
///    Program Files）与密钥目录（`.ssh`、`.aws`）一律不写。
///    警告档（桌面、下载）放行：那正是用户主动选保存位置的地方，
///    在这里再拦一次只会让正常导出失败。
#[tauri::command]
pub fn write_export_bundle(path: String, bytes: Vec<u8>) -> Result<(), String> {
    let p = PathBuf::from(&path);
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    if ext.is_empty() {
        return Err(format!("导出路径缺少扩展名：{path}"));
    }
    if !EXPORT_EXTENSIONS.contains(&ext.as_str()) {
        return Err(format!(
            "不支持导出为 .{ext}，仅允许 {}：{path}",
            EXPORT_EXTENSIONS.join(" / ")
        ));
    }
    if let crate::paths::Verdict::Reject { reason } = crate::paths::classify(&p) {
        return Err(format!("拒绝写入：{reason}"));
    }
    std::fs::write(&p, &bytes).map_err(|e| format!("写入失败：{e}"))
}

// ── MCP 命令面（v0.8.0 rc.3 C64）──────────────────────────────
//
// 八条命令与既有风格对齐：`State<'_, AppState>` 注入、返回 `Result<_, String>`。
// 注意：命令参数由 Tauri 按 camelCase 匹配（与 `sessionId` 一致），
// 返回结构字段保持 snake_case（与本文件其它 struct 一致，前端按同名读）。

/// 服务器卡片视图。
#[derive(serde::Serialize)]
pub struct McpServerView {
    pub id: i64,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub enabled: bool,
    /// running / connecting / down / disabled
    pub status: String,
    pub status_reason: Option<String>,
    pub tool_count: usize,
    pub workspaces: Vec<String>,
    /// 信任分级与连接策略（M2-08）
    pub policy: crate::mcp::config::ServerPolicy,
    /// 远程连接配置（M3-02）；全空表示 stdio
    pub remote: crate::mcp::config::RemoteConfig,
    /// 是否已保存 OAuth token（明文永不回传前端）
    pub has_token: bool,
}

/// 单个工具（详情展示用）。
#[derive(serde::Serialize)]
pub struct McpToolItem {
    /// 服务器原始名（调用时用）
    pub name: String,
    /// 对外改写名（模型可见、可能与原名不同）
    pub external_name: String,
    pub description: String,
    pub schema: Option<String>,
    /// 服务器自报注解的紧凑 JSON（M2-07）。仅展示，不参与放行判定。
    pub annotations: Option<String>,
}

/// 单服务器状态详情（含 stderr 尾部、工具数与工具清单）。
#[derive(serde::Serialize)]
pub struct McpStatusView {
    pub status: String,
    pub reason: Option<String>,
    pub stderr: Vec<String>,
    pub tool_count: usize,
    pub tools: Vec<McpToolItem>,
    /// 握手协商结果（M2-02）：协议版本、服务器信息与支持的域。
    pub capabilities: crate::mcp::capabilities::ServerCapabilities,
}

/// 添加前的连通性试跑结果（不落库）。
#[derive(serde::Serialize)]
pub struct McpTestResult {
    pub ok: bool,
    pub tool_count: usize,
    pub error: Option<String>,
    pub stderr: Vec<String>,
}

/// 状态 → (标签, 原因)。未连接时按 enabled 给出 down/disabled。
fn mcp_status_parts(
    status: Option<crate::mcp::ConnStatus>,
    enabled: bool,
) -> (String, Option<String>) {
    match status {
        Some(crate::mcp::ConnStatus::Down { reason }) => ("down".to_string(), Some(reason)),
        Some(other) => (other.label().to_string(), None),
        None if enabled => ("down".to_string(), Some("未连接".to_string())),
        None => ("disabled".to_string(), None),
    }
}

async fn mcp_view(cfg: &crate::mcp::McpServerConfig) -> McpServerView {
    let conn = crate::mcp::manager().get(cfg.id).await;
    let (status, status_reason) = match &conn {
        Some(c) => mcp_status_parts(Some(c.status().await), cfg.enabled),
        None => mcp_status_parts(None, cfg.enabled),
    };
    let tool_count = match &conn {
        Some(c) => c.tools().await.len(),
        None => 0,
    };
    McpServerView {
        id: cfg.id,
        name: cfg.name.clone(),
        command: cfg.command.clone(),
        args: cfg.args.clone(),
        enabled: cfg.enabled,
        status,
        status_reason,
        tool_count,
        workspaces: cfg.workspaces.clone(),
        policy: cfg.policy.clone(),
        remote: cfg.remote.clone(),
        has_token: cfg.has_token,
    }
}

fn mcp_cwd(state: &State<'_, AppState>) -> Option<std::path::PathBuf> {
    state.workspace.lock().ok().map(|p| p.clone())
}

/// MCP 资源/提示词读取的统一打点（M2-11）。
///
/// 安全事件**总是**写（哪怕没有会话上下文），timeline 只在给了会话 id 时写：
/// 设置页里的预览不属于任何对话轮次，硬塞进时间线会污染用户回放。
/// 两者都失败静默——记不下一条观测不该让读取本身失败。
fn record_mcp_activity(
    state: &State<'_, AppState>,
    session_id: Option<&str>,
    kind: crate::security::Kind,
    title: &str,
    detail: Option<String>,
) {
    crate::security::log_simple(
        kind,
        session_id.unwrap_or(""),
        title,
        "MCP 数据读取",
        "mcp_data",
    );
    let Some(sid) = session_id.filter(|s| !s.is_empty()) else {
        return;
    };
    let Ok(db) = state.db.lock() else {
        return;
    };
    let seq: i64 = db
        .query_row(
            "SELECT COALESCE(MAX(seq) + 1, 0) FROM timeline WHERE session_id = ?1",
            rusqlite::params![sid],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let ts_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut entry = crate::timeline::TimelineEntry::new(
        sid,
        seq,
        ts_ms,
        0,
        crate::timeline::EntryKind::Tool,
        title,
    );
    entry.detail = detail;
    let _ = db::add_timeline_entry(&db, &entry);
}

// ── 服务器市场（M3-07）───────────────────────────────────────────

/// 内置清单 + 官方/镜像远端清单；拉取失败静默回退内置。
#[tauri::command]
pub async fn mcp_market_list() -> Result<Vec<crate::mcp::market::MarketEntry>, String> {
    Ok(crate::mcp::market::load_catalog().await)
}

/// 一键安装 = 写配置 + 禁用 + strict，不连接、不授权、不放宽信任。
#[tauri::command]
pub async fn mcp_market_install(
    state: State<'_, AppState>,
    entry_id: String,
) -> Result<McpServerView, String> {
    let catalog = crate::mcp::market::load_catalog().await;
    let e = catalog
        .iter()
        .find(|x| x.id == entry_id)
        .ok_or_else(|| "市场中找不到这个服务器".to_string())?
        .clone();
    let cfg = {
        let db = state.db.lock().map_err(lock_err)?;
        crate::mcp::market::install(&db, &e)?
    };
    crate::security::log_simple(
        crate::security::Kind::RiskyInstall,
        "",
        &cfg.name,
        "从服务器市场安装（默认禁用）",
        "mcp_market",
    );
    crate::mcp::diag(&format!("市场安装 {} source={}", cfg.name, e.source));
    crate::mcp::emit("mcp:status", serde_json::json!({ "serverId": cfg.id }));
    Ok(mcp_view(&cfg).await)
}

// ── OAuth 2.1 + PKCE（M3-04）─────────────────────────────────────

/// 发起授权时返回给前端：打开 `authorize_url`，把回调里的 code 与 state 交回完成命令。
#[derive(serde::Serialize)]
pub struct McpOAuthBeginView {
    pub authorize_url: String,
    pub state: String,
    pub redirect_uri: String,
}

fn load_token_set(
    db: &rusqlite::Connection,
    id: i64,
) -> Result<Option<crate::mcp::oauth::TokenSet>, String> {
    let Some(raw) = crate::mcp::config::oauth_token(db, id)? else {
        return Ok(None);
    };
    Ok(serde_json::from_str(&raw).ok())
}

fn store_token_set(
    db: &rusqlite::Connection,
    id: i64,
    t: &crate::mcp::oauth::TokenSet,
) -> Result<(), String> {
    let json = serde_json::to_string(t).map_err(|e| e.to_string())?;
    crate::mcp::config::set_oauth_token(db, id, &json)?;
    crate::mcp::set_cached_token(id, Some(t.access_token.clone()));
    Ok(())
}

fn clear_token_set(db: &rusqlite::Connection, id: i64) -> Result<(), String> {
    crate::mcp::config::set_oauth_token(db, id, "")?;
    crate::mcp::set_cached_token(id, None);
    Ok(())
}

/// token 变化后重连，让 `HttpTransport` 用上新凭据。
async fn mcp_reconnect(state: &State<'_, AppState>, cfg: &crate::mcp::McpServerConfig) {
    crate::mcp::disconnect_server(cfg.id).await;
    if cfg.enabled {
        let cwd = mcp_cwd(state);
        let _ = crate::mcp::connect_server(cfg, cwd).await;
    }
}

fn mcp_oauth_event(name: &str, what: &str) {
    crate::security::log_simple(
        crate::security::Kind::McpOAuth,
        "",
        name,
        what,
        "mcp_oauth",
    );
    crate::mcp::diag(&format!("OAuth {what} server={name}"));
}

#[tauri::command]
pub async fn mcp_oauth_begin(
    state: State<'_, AppState>,
    id: i64,
) -> Result<McpOAuthBeginView, String> {
    let cfg = {
        let db = state.db.lock().map_err(lock_err)?;
        crate::mcp::config::get(&db, id)?
    }
    .ok_or_else(|| "服务器不存在".to_string())?;
    if !cfg.remote.needs_oauth() {
        return Err("这台服务器未启用 OAuth 认证".to_string());
    }
    let pkce = crate::mcp::oauth::new_pkce()?;
    let discovery = crate::mcp::oauth::discover(&cfg.remote.server_url).await;
    let ep = crate::mcp::oauth::resolve_endpoints(
        &cfg.remote.server_url,
        discovery.as_deref(),
    )?;
    let authorize_url = crate::mcp::oauth::authorization_url(
        &ep,
        &cfg.remote.oauth_client_id,
        &pkce,
        "mcp:tools mcp:resources",
    )?;
    crate::mcp::oauth::remember(
        pkce.state.clone(),
        crate::mcp::oauth::Pending {
            server_id: id,
            verifier: pkce.verifier.clone(),
            client_id: cfg.remote.oauth_client_id.clone(),
            token_url: ep.token.clone(),
            created_at: crate::mcp::oauth::now_secs(),
        },
    );
    Ok(McpOAuthBeginView {
        authorize_url,
        state: pkce.state,
        redirect_uri: crate::mcp::oauth::REDIRECT_URI.to_string(),
    })
}

#[tauri::command]
pub async fn mcp_oauth_complete(
    state: State<'_, AppState>,
    id: i64,
    code: String,
    auth_state: String,
) -> Result<McpServerView, String> {
    let p = crate::mcp::oauth::take(&auth_state, id)?;
    let form = crate::mcp::oauth::token_form_code(&p.client_id, code.trim(), &p.verifier);
    let ts = crate::mcp::oauth::exchange(&p.token_url, form).await?;
    let cfg = {
        let db = state.db.lock().map_err(lock_err)?;
        store_token_set(&db, id, &ts)?;
        crate::mcp::config::get(&db, id)?.ok_or_else(|| "服务器不存在".to_string())?
    };
    mcp_oauth_event(&cfg.name, "授权完成");
    mcp_reconnect(&state, &cfg).await;
    Ok(mcp_view(&cfg).await)
}

#[tauri::command]
pub async fn mcp_oauth_refresh(
    state: State<'_, AppState>,
    id: i64,
) -> Result<McpServerView, String> {
    let (cfg, existing) = {
        let db = state.db.lock().map_err(lock_err)?;
        let cfg = crate::mcp::config::get(&db, id)?
            .ok_or_else(|| "服务器不存在".to_string())?;
        (cfg, load_token_set(&db, id)?)
    };
    let Some(t) = existing else {
        return Err("尚无凭据，请先完成授权".to_string());
    };
    if !crate::mcp::oauth::is_expired(&t, crate::mcp::oauth::now_secs()) {
        return Ok(mcp_view(&cfg).await);
    }
    let Some(refresh) = t.refresh_token.clone() else {
        {
            let db = state.db.lock().map_err(lock_err)?;
            clear_token_set(&db, id)?;
        }
        return Err("凭据已过期且没有刷新令牌，请重新授权".to_string());
    };
    let discovery = crate::mcp::oauth::discover(&cfg.remote.server_url).await;
    let ep = crate::mcp::oauth::resolve_endpoints(
        &cfg.remote.server_url,
        discovery.as_deref(),
    )?;
    let form = crate::mcp::oauth::token_form_refresh(&cfg.remote.oauth_client_id, &refresh);
    match crate::mcp::oauth::exchange(&ep.token, form).await {
        Ok(next) => {
            // 显式块：MutexGuard 必须在任何 await 之前离开词法作用域，
            // 否则 Tauri 命令的 future 不是 Send（drop() 不缩短词法作用域）。
            {
                let db = state.db.lock().map_err(lock_err)?;
                store_token_set(&db, id, &next)?;
            }
            mcp_oauth_event(&cfg.name, "凭据已刷新");
            mcp_reconnect(&state, &cfg).await;
            Ok(mcp_view(&cfg).await)
        }
        Err(e) => {
            // 失败降级为「需重新授权」：清掉失效 token，不静默重试、不无限循环
            {
                let db = state.db.lock().map_err(lock_err)?;
                clear_token_set(&db, id)?;
            }
            Err(format!("刷新失败，需重新授权：{e}"))
        }
    }
}

#[tauri::command]
pub async fn mcp_oauth_clear(
    state: State<'_, AppState>,
    id: i64,
) -> Result<McpServerView, String> {
    let cfg = {
        let db = state.db.lock().map_err(lock_err)?;
        clear_token_set(&db, id)?;
        crate::mcp::config::get(&db, id)?.ok_or_else(|| "服务器不存在".to_string())?
    };
    mcp_oauth_event(&cfg.name, "授权已撤销");
    mcp_reconnect(&state, &cfg).await;
    Ok(mcp_view(&cfg).await)
}

/// 列出全部服务器（含实时状态与工具数）。
#[tauri::command]
pub async fn mcp_list_servers(
    state: State<'_, AppState>,
) -> Result<Vec<McpServerView>, String> {
    let list = {
        let db = state.db.lock().map_err(lock_err)?;
        let list = crate::mcp::config::list(&db)?;
        // 预热进程内 token 缓存：列表页打开后连接远程服务器就能带上凭据
        for cfg in &list {
            if cfg.has_token {
                if let Some(t) = load_token_set(&db, cfg.id).ok().flatten() {
                    crate::mcp::set_cached_token(cfg.id, Some(t.access_token));
                }
            }
        }
        list
    };
    let mut out = Vec::with_capacity(list.len());
    for cfg in &list {
        out.push(mcp_view(cfg).await);
    }
    Ok(out)
}

/// 新增服务器：先静态审查命令，再落库并尝试连接。
#[tauri::command]
pub async fn mcp_add_server(
    state: State<'_, AppState>,
    name: String,
    command: String,
    args: Vec<String>,
    env: std::collections::BTreeMap<String, String>,
    workspaces: Vec<String>,
    policy: crate::mcp::config::ServerPolicy,
    remote: crate::mcp::config::RemoteConfig,
) -> Result<McpServerView, String> {
    if let Some(warning) = crate::mcp::config::audit_server(&command, &args)? {
        crate::security::log_simple(
            crate::security::Kind::RiskyInstall,
            "",
            &command,
            &warning,
            "",
        );
    }
    let cfg = {
        let db = state.db.lock().map_err(lock_err)?;
        crate::mcp::config::insert(
            &db, &name, &command, args, env, workspaces, true, policy, remote,
        )?
    };
    let cwd = mcp_cwd(&state);
    if let Err(e) = crate::mcp::connect_server(&cfg, cwd).await {
        crate::mcp::emit(
            "mcp:status",
            serde_json::json!({ "serverId": cfg.id, "status": { "kind": "down", "reason": e } }),
        );
    }
    Ok(mcp_view(&cfg).await)
}

/// 更新服务器配置（运行中的先断开再按新配置重连）。
#[tauri::command]
pub async fn mcp_update_server(
    state: State<'_, AppState>,
    id: i64,
    name: String,
    command: String,
    args: Vec<String>,
    env: std::collections::BTreeMap<String, String>,
    workspaces: Vec<String>,
    policy: crate::mcp::config::ServerPolicy,
    remote: crate::mcp::config::RemoteConfig,
) -> Result<McpServerView, String> {
    if let Some(warning) = crate::mcp::config::audit_server(&command, &args)? {
        crate::security::log_simple(
            crate::security::Kind::RiskyInstall,
            "",
            &command,
            &warning,
            "",
        );
    }
    let cfg = {
        let db = state.db.lock().map_err(lock_err)?;
        // 环境变量里常含凭据，前端不回读明文；编辑时若表单留空则保留原值，
        // 避免「只想改个参数却把 token 清掉」。
        let env = if env.is_empty() {
            crate::mcp::config::get(&db, id)?
                .map(|c| c.env)
                .unwrap_or_default()
        } else {
            env
        };
        crate::mcp::config::update(
            &db, id, &name, &command, args, env, workspaces, policy, remote,
        )?
    };
    crate::mcp::disconnect_server(id).await;
    if cfg.enabled {
        let cwd = mcp_cwd(&state);
        let _ = crate::mcp::connect_server(&cfg, cwd).await;
    }
    Ok(mcp_view(&cfg).await)
}

/// 删除服务器（先断连再删行）。
#[tauri::command]
pub async fn mcp_remove_server(
    state: State<'_, AppState>,
    id: i64,
) -> Result<(), String> {
    crate::mcp::disconnect_server(id).await;
    let db = state.db.lock().map_err(lock_err)?;
    crate::mcp::config::remove(&db, id)
}

/// 启用即连接，关闭即断开。
#[tauri::command]
pub async fn mcp_set_server_enabled(
    state: State<'_, AppState>,
    id: i64,
    enabled: bool,
) -> Result<McpServerView, String> {
    let cfg = {
        let db = state.db.lock().map_err(lock_err)?;
        crate::mcp::config::set_enabled(&db, id, enabled)?;
        crate::mcp::config::get(&db, id)?.ok_or_else(|| "服务器不存在".to_string())?
    };
    if enabled {
        let cwd = mcp_cwd(&state);
        if let Err(e) = crate::mcp::connect_server(&cfg, cwd).await {
            crate::mcp::emit(
                "mcp:status",
                serde_json::json!({ "serverId": id, "status": { "kind": "down", "reason": e } }),
            );
        }
    } else {
        crate::mcp::disconnect_server(id).await;
    }
    Ok(mcp_view(&cfg).await)
}

/// 单独调整信任分级 / 连接策略（M2-08）。
///
/// 放宽到 `trusted` 会写一条 `mcp_trust_change` 安全事件：这是本机唯一
/// 能让 MCP 工具脱离最高审批档的入口，必须留痕。策略变化需要重连才生效。
#[tauri::command]
pub async fn mcp_set_server_policy(
    state: State<'_, AppState>,
    id: i64,
    policy: crate::mcp::config::ServerPolicy,
) -> Result<McpServerView, String> {
    let (cfg, was_trusted) = {
        let db = state.db.lock().map_err(lock_err)?;
        let old = crate::mcp::config::get(&db, id)?
            .ok_or_else(|| "服务器不存在".to_string())?;
        crate::mcp::config::set_policy(&db, id, policy)?;
        let cfg = crate::mcp::config::get(&db, id)?
            .ok_or_else(|| "服务器不存在".to_string())?;
        (cfg, old.policy.is_trusted())
    };
    let now_trusted = cfg.policy.is_trusted();
    if now_trusted != was_trusted {
        crate::security::log_simple(
            crate::security::Kind::McpTrustChange,
            "",
            &cfg.name,
            if now_trusted {
                "信任等级放宽为 trusted"
            } else {
                "信任等级恢复 strict"
            },
            "mcp_trust_change",
        );
    }
    crate::mcp::disconnect_server(id).await;
    if cfg.enabled {
        let cwd = mcp_cwd(&state);
        let _ = crate::mcp::connect_server(&cfg, cwd).await;
    }
    Ok(mcp_view(&cfg).await)
}

/// 单服务器状态：状态 + stderr 尾部 + 工具数（排错主通道）。
#[tauri::command]
pub async fn mcp_server_status(
    state: State<'_, AppState>,
    id: i64,
) -> Result<McpStatusView, String> {
    let cfg = {
        let db = state.db.lock().map_err(lock_err)?;
        crate::mcp::config::get(&db, id)?.ok_or_else(|| "服务器不存在".to_string())?
    };
    let conn = crate::mcp::manager().get(id).await;
    match conn {
        Some(c) => {
            let (status, reason) = mcp_status_parts(Some(c.status().await), cfg.enabled);
            let defs = c.tools().await;
            let mapping = crate::tools::registry::mcp_snapshot();
            let tools = defs
                .into_iter()
                .map(|t| {
                    let external_name = mapping
                        .iter()
                        .find(|(_, server, original)| server == &cfg.name && original == &t.name)
                        .map(|(ext, _, _)| ext.clone())
                        .unwrap_or_else(|| t.name.clone());
                    McpToolItem {
                        name: t.name,
                        external_name,
                        description: t.description,
                        schema: if t.input_schema.is_null() {
                            None
                        } else {
                            Some(t.input_schema.to_string())
                        },
                        annotations: t
                            .annotations
                            .as_ref()
                            .and_then(|a| serde_json::to_string(a).ok()),
                    }
                })
                .collect::<Vec<_>>();
            Ok(McpStatusView {
                status,
                reason,
                stderr: c.stderr_tail(),
                tool_count: tools.len(),
                tools,
                capabilities: c.capabilities().await,
            })
        }
        None => {
            let (status, reason) = mcp_status_parts(None, cfg.enabled);
            Ok(McpStatusView {
                status,
                reason,
                stderr: Vec::new(),
                tool_count: 0,
                tools: Vec::new(),
                capabilities: Default::default(),
            })
        }
    }
}

/// 手动重扫工具列表。
#[tauri::command]
pub async fn mcp_rescan_tools(
    state: State<'_, AppState>,
    id: i64,
) -> Result<McpServerView, String> {
    let cfg = {
        let db = state.db.lock().map_err(lock_err)?;
        crate::mcp::config::get(&db, id)?.ok_or_else(|| "服务器不存在".to_string())?
    };
    if let Some(conn) = crate::mcp::manager().get(id).await {
        conn.refresh_tools()
            .await
            .map_err(|e| format!("刷新工具列表失败：{e}"))?;
        crate::tools::registry::sync_mcp_tools(None).await;
    }
    Ok(mcp_view(&cfg).await)
}

/// 资源清单（v0.8.1 M2-04）。每次调用都重扫一遍，前端「刷新」即再次调用。
/// 服务器未声明 resources 能力时仍允许手动重扫（老实现常漏报能力）。
#[tauri::command]
pub async fn mcp_list_resources(
    id: i64,
) -> Result<Vec<crate::mcp::resources::McpResource>, String> {
    let conn = crate::mcp::manager()
        .get(id)
        .await
        .ok_or_else(|| "MCP 服务器未连接".to_string())?;
    conn.refresh_resources()
        .await
        .map_err(|e| format!("读取资源清单失败：{e}"))?;
    Ok(conn.resources().await)
}

/// 读取一条资源（v0.8.1 M2-04）。
///
/// 顺带订阅更新：用户看了这条资源，后续 `notifications/resources/updated`
/// 才有意义；服务器未声明订阅能力时 `subscribe_resource` 会直接返回错误，
/// 这里静默忽略，绝不影响读取本身。
#[tauri::command]
pub async fn mcp_read_resource(
    state: State<'_, AppState>,
    id: i64,
    uri: String,
    session_id: Option<String>,
) -> Result<crate::mcp::resources::ResourceReadResult, String> {
    let started = std::time::Instant::now();
    let conn = crate::mcp::manager()
        .get(id)
        .await
        .ok_or_else(|| "MCP 服务器未连接".to_string())?;
    let result = conn.read_resource(&uri).await?;
    let _ = conn.subscribe_resource(&uri).await;
    record_mcp_activity(
        &state,
        session_id.as_deref(),
        crate::security::Kind::McpResource,
        &format!("MCP 资源 {uri}"),
        Some(format!(
            "{} 字节，截断={}，耗时 {}ms",
            result.total_bytes,
            result.truncated,
            started.elapsed().as_millis()
        )),
    );
    Ok(result)
}

/// 提示词清单（v0.8.1 M2-06）。每次调用重扫一次，前端刷新即再次调用。
#[tauri::command]
pub async fn mcp_list_prompts(
    id: i64,
) -> Result<Vec<crate::mcp::prompts::McpPrompt>, String> {
    let conn = crate::mcp::manager()
        .get(id)
        .await
        .ok_or_else(|| "MCP 服务器未连接".to_string())?;
    conn.refresh_prompts()
        .await
        .map_err(|e| format!("读取提示词清单失败：{e}"))?;
    Ok(conn.prompts().await)
}

/// 展开一条提示词模板，只返回消息文本（v0.8.1 M2-06）。
/// 后端不执行、不写 history、不交给模型——由用户看过再决定是否发送。
#[tauri::command]
pub async fn mcp_get_prompt(
    state: State<'_, AppState>,
    id: i64,
    name: String,
    arguments: serde_json::Value,
    session_id: Option<String>,
) -> Result<Vec<crate::mcp::prompts::McpPromptMessage>, String> {
    let started = std::time::Instant::now();
    let conn = crate::mcp::manager()
        .get(id)
        .await
        .ok_or_else(|| "MCP 服务器未连接".to_string())?;
    let messages = conn.get_prompt(&name, arguments).await?;
    let chars: usize = messages.iter().map(|m| m.text.chars().count()).sum();
    record_mcp_activity(
        &state,
        session_id.as_deref(),
        crate::security::Kind::McpPrompt,
        &format!("MCP 提示词 {name}"),
        Some(format!(
            "{} 条消息、{} 字符，耗时 {}ms",
            messages.len(),
            chars,
            started.elapsed().as_millis()
        )),
    );
    Ok(messages)
}

/// 添加前试连：不落库，只验证握手并返回工具数。
#[tauri::command]
pub async fn mcp_test_connect(
    state: State<'_, AppState>,
    name: String,
    command: String,
    args: Vec<String>,
    env: std::collections::BTreeMap<String, String>,
) -> Result<McpTestResult, String> {
    if let Some(warning) = crate::mcp::config::audit_server(&command, &args)? {
        crate::security::log_simple(
            crate::security::Kind::RiskyInstall,
            "",
            &command,
            &warning,
            "",
        );
    }
    let cwd = mcp_cwd(&state);
    match crate::mcp::client::connect(
        -1,
        name,
        command,
        args,
        env,
        Vec::new(),
        cwd,
        crate::mcp::config::ServerPolicy::default(),
        None,
    )
    .await
    {
        Ok(conn) => {
            let result = McpTestResult {
                ok: true,
                tool_count: conn.tools().await.len(),
                error: None,
                stderr: conn.stderr_tail(),
            };
            conn.shutdown().await;
            Ok(result)
        }
        Err(e) => Ok(McpTestResult {
            ok: false,
            tool_count: 0,
            error: Some(e),
            stderr: Vec::new(),
        }),
    }
}

// ── 自定义技能源镜像（v0.8.0）────────────────────────────────

/// 读取自定义镜像前缀（空串 = 直连）。
#[tauri::command]
pub fn get_skill_mirror(state: State<'_, AppState>) -> Result<String, String> {
    let db = state.db.lock().map_err(lock_err)?;
    Ok(crate::db::get_setting(&db, crate::mirrors::SETTING_KEY)
        .map_err(|e| e.to_string())?
        .unwrap_or_default())
}

/// 设置自定义镜像前缀。仅作用于**自定义 skill 源**的下载，
/// 不接管用户本人的浏览，也不改变官方源使用的内置 7 家镜像。
#[tauri::command]
pub fn set_skill_mirror(state: State<'_, AppState>, prefix: String) -> Result<(), String> {
    let p = prefix.trim().to_string();
    if !p.is_empty() && !p.starts_with("https://") {
        return Err("自定义镜像必须是 https:// 开头的地址".into());
    }
    {
        let db = state.db.lock().map_err(lock_err)?;
        crate::db::set_setting(&db, crate::mirrors::SETTING_KEY, &p)
            .map_err(|e| e.to_string())?;
    }
    crate::mirrors::set_custom_prefix(if p.is_empty() { None } else { Some(p) });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    /// 掩码：只露头尾，不能反推出完整 Key。
    #[test]
    fn mask_key_hides_the_middle() {
        assert_eq!(mask_key("sk-or-v1-0123456789abcdef"), "sk-***cdef");
        assert_eq!(mask_key(""), "");
        assert_eq!(mask_key("   "), "");
        // 短 Key 不该被拼出全文
        let short = mask_key("abc");
        assert!(short.contains("***"));
        assert!(!short.contains("abc"), "短 Key 掩码不能还原原文: {short}");
    }

    /// 停止操作的归属判定：只有正在跑的那个会话才能停掉它。
    ///
    /// `cancelled` 是全局标志，归属靠 `running` 校验。没有这道闸门，
    /// 切到别的会话点「停止」会把这边正在跑的任务停掉，而用户以为
    /// 停的是自己当前看的会话。
    #[tokio::test]
    async fn stop_only_affects_the_running_session() {
        let state = AppState {
            router: Router::new(crate::api::config::default_config()),
            sessions: AsyncMutex::new(HashMap::new()),
            workspace: Mutex::new(PathBuf::from(".")),
            global_rules: Mutex::new(String::new()),
            cancelled: AtomicBool::new(false),
            running: AsyncMutex::new(Some("sess-A".to_string())),
            db: Mutex::new(db::open(Path::new(":memory:")).unwrap()),
            updater: Mutex::new(None),
            update_mirrors: Mutex::new(Vec::new()),
            approvals: crate::agent::approval::ApprovalManager::new(),
        };

        // 别的会话发起停止：忽略
        {
            let belongs = state.running.lock().await.as_deref() == Some("sess-B");
            assert!(!belongs, "非运行中的会话不应有停止权");
        }

        // 正在跑的会话发起停止：置位
        {
            let belongs = state.running.lock().await.as_deref() == Some("sess-A");
            assert!(belongs);
            state.cancelled.store(true, Ordering::Relaxed);
        }
        assert!(state.cancelled.load(Ordering::Relaxed));
    }

    /// 空闲时任何会话都无权停止——避免「停一个根本没在跑的东西」
    /// 把下一次发送刚设的标志又弄脏。
    #[tokio::test]
    async fn idle_state_ignores_any_stop() {
        let running: AsyncMutex<Option<String>> = AsyncMutex::new(None);
        for sid in ["sess-A", "sess-B"] {
            assert_ne!(running.lock().await.as_deref(), Some(sid));
        }
    }

    #[test]
    fn parse_pull_line_handles_phases() {
        let (s, p) = parse_pull_line(r#"{"status":"pulling manifest"}"#).unwrap();
        assert_eq!(s, "pulling manifest");
        assert!(p.is_none());

        let (s, p) =
            parse_pull_line(r#"{"status":"downloading","completed":150,"total":1000}"#).unwrap();
        assert_eq!(s, "downloading");
        assert_eq!(p, Some(15.0));

        // 百分比保留一位小数
        let (_, p) =
            parse_pull_line(r#"{"status":"downloading","completed":1,"total":3}"#).unwrap();
        assert_eq!(p, Some(33.3));
        // total=0 避免除零
        let (_, p) =
            parse_pull_line(r#"{"status":"downloading","completed":1,"total":0}"#).unwrap();
        assert!(p.is_none());

        assert!(parse_pull_line("{bad json").is_none());
        assert!(parse_pull_line(r#"{"no_status":1}"#).is_none());
    }

    #[test]
    fn strip_extended_prefix_plain() {
        assert_eq!(strip_extended_prefix("E:/dev/aura"), "E:/dev/aura");
        assert_eq!(strip_extended_prefix("E:\\dev\\aura"), "E:\\dev\\aura");
    }

    #[test]
    fn strip_extended_prefix_extended() {
        assert_eq!(
            strip_extended_prefix(r"\\?\E:\dev\aura"),
            r"E:\dev\aura"
        );
        assert_eq!(
            strip_extended_prefix(r"\\?\UNC\server\share\dir"),
            r"\\server\share\dir"
        );
    }

    #[test]
    fn normalize_workspace_path_backslash_and_extended() {
        assert_eq!(
            normalize_workspace_path(Path::new(r"\\?\E:\dev\aura")),
            "E:/dev/aura"
        );
        assert_eq!(
            normalize_workspace_path(Path::new(r"E:\dev\aura")),
            "E:/dev/aura"
        );
    }
    /// v0.6.2：白名单的安全边界在**后端**。
    ///
    /// 前端可以传 `acknowledged: true`，但那只能表示「用户看到了警告」。
    /// 硬拒档（系统目录、密钥目录、盘符根）无论前端传什么都必须拒绝——
    /// 否则绕过界面直接调命令就能授权 `C:/Windows/System32`。
    #[test]
    fn allowlist_add_rejects_dangerous_paths_regardless_of_acknowledgement() {
        for path in [
            "C:/Windows/System32",
            "C:/Users/Someone/.ssh",
            "C:/",
            "C:/Users/Someone/id_rsa",
            "C:/Program Files",
        ] {
            for ack in [false, true] {
                let err = verify_allowlist_add(path, None, ack)
                    .expect_err("危险目录必须被拒");
                assert!(
                    err.contains("不能添加"),
                    "path={path} ack={ack} err={err}"
                );
            }
        }
    }

    /// 隐私目录需要确认：没确认不给加，确认了才加。
    #[test]
    fn allowlist_add_requires_confirmation_for_privacy_dirs() {
        let path = "C:/Users/Someone/Desktop";
        let err = verify_allowlist_add(path, None, false).expect_err("未确认必须被拒");
        assert!(err.contains("需要确认"), "err={err}");
        // 确认后放行
        let ok = verify_allowlist_add(path, None, true).expect("确认后应放行");
        assert!(ok.path.ends_with("Desktop"));
    }

    /// 普通目录直接放行，acknowledged 无关。
    #[test]
    fn allowlist_add_allows_ordinary_dirs() {
        let ok = verify_allowlist_add("D:/projects/data", None, false).expect("应放行");
        assert!(ok.path.ends_with("data"));
        // 默认展示名取目录名
        assert_eq!(ok.label, "data");
        // 显式给了名字就用给的
        let ok = verify_allowlist_add("D:/projects/data", Some("我的数据"), false).unwrap();
        assert_eq!(ok.label, "我的数据");
    }

    /// 右侧文件面板点开子目录曾被误报「路径段不能包含冒号」：
    /// canonicalize 的 `\\?\` 前缀会让盘符段降级成相对路径的一段。
    /// 这里钉住返回值始终是工作区相对路径（或干净的盘符绝对路径）。
    #[test]
    fn panel_paths_stay_workspace_relative() {
        assert_eq!(join_panel_path("/", "src"), "/src");
        assert_eq!(join_panel_path("/src", "lib"), "/src/lib");
        assert_eq!(join_panel_path("/src/", "lib"), "/src/lib");
        assert_eq!(join_panel_path("E:/ws", "src"), "E:/ws/src");
        let legacy = join_panel_path("//?/E:/ws", "src");
        assert_eq!(legacy, "E:/ws/src");
        assert!(!legacy.contains("//?/"), "扩展前缀不能回传到前端: {legacy}");
    }

    #[test]
    fn export_conversation_keeps_both_roles_readable() {
        let history = vec![
            serde_json::json!({"role": "user", "content": "看一下"}),
            serde_json::json!({"role": "assistant", "content": "好的"}),
            serde_json::json!({"role": "system", "content": "不该出现"}),
        ];
        let md = format_conversation_md(&history, "测试会话");
        assert!(md.contains("# 测试会话"));
        assert!(md.contains("> 看一下"));
        assert!(md.contains("好的"));
        assert!(!md.contains("不该出现"));
    }

    #[test]
    fn goal_section_is_injected_every_turn() {
        let section = crate::agent::runner::render_goal_section("  写完报告  ");
        assert!(section.contains("写完报告"));
        assert!(section.contains("持续推进"), "目标必须明确要求跨轮推进");
    }

    /// 导出通道只写导出格式：可执行与脚本一律拒绝。
    /// 没有这道闸，前端等于握着一个任意文件写入原语。
    #[test]
    fn export_rejects_executable_and_script_extensions() {
        for path in [
            "C:/Users/x/aura-export.exe",
            "C:/Users/x/aura-export.bat",
            "C:/Users/x/aura-export.ps1",
            "C:/Users/x/aura-export.dll",
            "C:/Users/x/no-ext",
        ] {
            let err = write_export_bundle(path.into(), vec![0]).unwrap_err();
            assert!(
                err.contains("扩展名") || err.contains("不支持"),
                "{path} 应被扩展名拦下，实际：{err}"
            );
        }
    }

    /// 系统目录与密钥目录一律不写，即便扩展名合法。
    #[test]
    fn export_rejects_system_and_key_directories() {
        for path in [
            "C:/Windows/System32/evil.zip",
            "C:/Program Files/aura/evil.zip",
            "C:/Users/x/.ssh/known.zip",
            "C:/Users/x/.aws/cred.zip",
        ] {
            let err = write_export_bundle(path.into(), vec![0]).unwrap_err();
            assert!(err.contains("拒绝写入"), "{path} 应被拒，实际：{err}");
        }
    }

    /// 正常导出路径必须能写：白名单是「收紧」，不是「挡住功能」。
    #[test]
    fn export_writes_allowed_extension_to_normal_path() {
        let dir = std::env::temp_dir();
        let path = dir.join("aura-export-gate.zip");
        let _ = std::fs::remove_file(&path);
        write_export_bundle(path.to_string_lossy().into(), b"PK\x03\x04".to_vec())
            .expect("临时目录下的 zip 导出应当成功");
        assert_eq!(std::fs::read(&path).unwrap(), b"PK\x03\x04");
        let _ = std::fs::remove_file(&path);
    }

}

/// v0.8.1 P05/P06：文件面板的阻塞部分抽成纯函数后，无需构造 AppState /
/// SQLite 就能验证排序、路径语义、目录上限与流式分块的 UTF-8 安全性。
#[cfg(test)]
mod file_panel_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "aura-panel-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn lists_dirs_first_with_case_insensitive_file_names() {
        let root = scratch();
        std::fs::create_dir(root.join("docs")).unwrap();
        std::fs::write(root.join("beta.txt"), "b").unwrap();
        std::fs::write(root.join("Alpha.txt"), "a").unwrap();

        let listing = list_directory_blocking(root.clone(), vec![], "/").unwrap();
        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["docs", "Alpha.txt", "beta.txt"]);
        assert!(listing.entries[0].is_dir);
        assert!(!listing.truncated);
        assert_eq!(listing.total, 3);
        // 前端靠这个相对路径下钻，不能被换成带盘符的绝对磁盘路径
        assert_eq!(listing.entries[0].path, "/docs");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn huge_directory_is_truncated_but_total_is_exact() {
        let root = scratch();
        for i in 0..MAX_DIR_ENTRIES + 7 {
            std::fs::write(root.join(format!("f{i:05}.txt")), "").unwrap();
        }
        let listing = list_directory_blocking(root.clone(), vec![], "/").unwrap();
        assert!(listing.truncated);
        assert_eq!(listing.entries.len(), MAX_DIR_ENTRIES);
        assert_eq!(listing.total, MAX_DIR_ENTRIES + 7);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reads_utf8_and_rejects_directory_or_oversize_file() {
        let root = scratch();
        std::fs::write(root.join("a.txt"), "你好 Aura").unwrap();
        assert_eq!(
            read_file_text_blocking(root.clone(), vec![], "/a.txt").unwrap(),
            "你好 Aura"
        );
        assert!(read_file_text_blocking(root.clone(), vec![], "/")
            .unwrap_err()
            .contains("是目录"));

        std::fs::write(root.join("big.txt"), "x".repeat(256 * 1024 + 1)).unwrap();
        assert!(read_file_text_blocking(root.clone(), vec![], "/big.txt")
            .unwrap_err()
            .contains("文件过大"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn small_stream_is_one_chunk_and_keeps_trailing_text() {
        let root = scratch();
        let text = "你好 Aura\n第二行末尾无换行";
        std::fs::write(root.join("a.txt"), text).unwrap();
        let batch = read_file_chunks(root.clone(), vec![], "/a.txt").unwrap();
        assert!(!batch.truncated);
        assert_eq!(batch.chunks.len(), 1);
        assert_eq!(batch.chunks[0], text);
        assert_eq!(batch.sent_bytes, text.len() as u64);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn large_stream_splits_without_breaking_utf8_and_reports_truncation() {
        let root = scratch();
        // 每行含多字节中文，且长度远小于一块：跨块边界必定落在行边界上。
        let line = format!("{}\n", "中文abc".repeat(200));
        std::fs::write(root.join("big.txt"), line.repeat(1200)).unwrap();
        let batch = read_file_chunks(root.clone(), vec![], "/big.txt").unwrap();

        assert!(batch.truncated);
        assert!(batch.sent_bytes <= MAX_FILE_STREAM_BYTES);
        assert!(batch.chunks.len() >= 2);
        let joined = batch.chunks.concat();
        assert!(joined.starts_with("中文abc"));
        // lossy 替换会把无效字节吃掉；这里全是合法 UTF-8，字节数应完全一致
        assert_eq!(joined.len() as u64, batch.sent_bytes);
        assert!(joined.ends_with('\n'));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unset_workspace_yields_empty_listing_instead_of_error() {
        // 新建会话尚未选工作区时，面板应该显示空目录而不是弹错误
        let out = list_directory_blocking(PathBuf::new(), vec![], "/").unwrap();
        assert!(out.entries.is_empty());
    }

    #[test]
    fn compaction_drops_early_messages_but_keeps_system_and_recent() {
        let mut history = vec![serde_json::json!({"role": "system", "content": "你是 Aura"})];
        for i in 0..40 {
            history.push(serde_json::json!({
                "role": "user",
                "content": format!("第{}轮问题 {}", i, "内容".repeat(60)),
            }));
            history.push(serde_json::json!({
                "role": "assistant",
                "content": format!("第{}轮回答 {}", i, "内容".repeat(60)),
            }));
        }
        let (trimmed, result) = plan_compaction(&history, 4000);
        assert!(result.changed);
        assert!(result.after_tokens < result.before_tokens);
        assert_eq!(trimmed.first().unwrap()["role"], "system");
        assert_eq!(trimmed.last().unwrap(), history.last().unwrap());
        assert_eq!(result.dropped_messages, history.len() - trimmed.len());
    }

    #[test]
    fn short_history_is_left_untouched() {
        let history = vec![
            serde_json::json!({"role": "user", "content": "你好"}),
            serde_json::json!({"role": "assistant", "content": "在的"}),
        ];
        let (trimmed, result) = plan_compaction(&history, 100_000);
        assert!(!result.changed);
        assert_eq!(trimmed, history);
    }
}
