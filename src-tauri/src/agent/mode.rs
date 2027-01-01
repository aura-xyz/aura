//! 会话模式（v0.4.0）
//!
//! Chat / Plan / Build 三种模式决定两件事：
//!
//! 1. **哪些工具可用** —— Plan 只放行只读工具，禁止一切写入与命令执行。
//! 2. **System Prompt 的形态** —— 各模式注入不同的纪律段与输出协议。
//!
//! 关键约束：**模式隔离不能只靠 prompt**。模型受指令约束，但小模型与
//! 上下文被压缩时仍可能幻觉调用写工具。因此 [`Mode::allows`] 是 Rust 侧
//! 的硬闸门，命中即拒绝并回传可操作的错误文案，让模型改用只读方式继续。
//! prompt 负责「引导」，Rust 负责「兜底」，两者缺一不可。

use crate::tools::registry::{self, ToolKind};

/// 会话模式。由前端在每次发送消息时选定，可随时切换。
///
/// 三档权限是递进关系：对话 → 规划 → 执行。
///
/// - `Chat` 纯对话，只读；提示词明确只读纪律与切换执行模式的指引。
/// - `Plan` = `Chat` + 产出任务清单，同样只读。
/// - `Build` 全工具，按清单推进。
///
/// 关键约束：**模式隔离不能只靠 prompt**。模型受指令约束，但小模型与
/// 上下文被压缩时仍可能幻觉调用写工具。因此 [`Mode::allows`] 是 Rust 侧
/// 的硬闸门，命中即拒绝并回传可操作的错误文案，让模型改用只读方式继续。
/// prompt 负责「引导」，Rust 负责「兜底」，两者缺一不可。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Mode {
    /// 对话：只读，prompt 明确只读约束与不得虚构写能力。
    #[default]
    Chat,
    /// 规划：`Chat` + 产出任务清单。只读。
    Plan,
    /// 执行：全工具，按清单推进。
    Build,
}

/// 应用模式（Aura Code / Aura Work），与执行模式 [`Mode`] 正交。
///
/// - `Code`：完整开发能力，执行模式由用户选择；
/// - `Work`：办公形态，仅允许受限办公工具白名单，执行模式固定为 Build
///   （由 `commands::send_message` 强制），屏蔽终端/命令执行/代码改写工具。
///
/// 该枚举由前端 `appMode` 传入，未知值回落 `Code` 保持兼容。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AppMode {
    #[default]
    Code,
    Work,
}

/// Aura Work 第一阶段允许调用的工具名（其余一律在模式闸门拒绝）。
///
/// 注意：这是**工具名白名单**而非 `ToolKind`——Work 放行 `write_file` 但
/// 屏蔽同为 Write 类的 `string_replace` / `replace_lines`，也屏蔽
/// `run_script` 与所有 MCP 动态工具；文档读写、搜索与技能加载保留。
pub const WORK_TOOLS: &[&str] = &[
    "list_files",
    "read_file",
    "search_workspace",
    "write_file",
    "parse_document",
    "load_skill",
];

impl AppMode {
    /// 解析前端传入的应用模式串，未知值回落 `Code`。
    pub fn parse(raw: &str) -> AppMode {
        match raw.trim().to_ascii_lowercase().as_str() {
            "work" => AppMode::Work,
            _ => AppMode::Code,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            AppMode::Code => "code",
            AppMode::Work => "work",
        }
    }

    /// 该工具是否在应用模式允许范围内（Code 全量；Work 仅白名单）。
    pub fn allows(self, tool: &str) -> bool {
        match self {
            AppMode::Code => true,
            AppMode::Work => {
                WORK_TOOLS.contains(&tool)
                    || crate::tools::plugin_tools::find_entry(tool).is_some_and(|e| {
                        e.modes.iter().any(|m| m == "work") && e.kind != ToolKind::Exec
                    })
            }
        }
    }

    /// Work 模式拒绝某工具时的可操作文案。
    pub fn work_reject_reason(tool: &str) -> String {
        format!(
            "Aura Work 为办公形态，不可调用 `{tool}`；可用工具为：{}。\
             如需终端或命令执行能力，请切换到 Aura Code。",
            WORK_TOOLS.join("、")
        )
    }
}

/// 当前「执行模式 ∩ 应用模式」下实际可用的内置工具名。
///
/// Work 模式下固定取 `WORK_TOOLS` 中同时被当前 [`Mode`] 放行的项；
/// 用于生成工作提示词的工具清单与原生 `tools` 数组，保证提示与闸门同源。
pub fn allowed_tool_names(mode: Mode, app_mode: AppMode) -> Vec<&'static str> {
    match app_mode {
        AppMode::Code => mode
            .kinds()
            .iter()
            .flat_map(|k| registry::names_by_kind(*k))
            .collect(),
        AppMode::Work => {
            let mut names: Vec<&'static str> = WORK_TOOLS
                .iter()
                .copied()
                .filter(|n| registry::find(n).is_some() && mode.allows(n))
                .collect();
            // 插件原生工具：仅当前模式已同步的 Work-only 工具，且遵循执行模式分类
            for spec in crate::tools::plugin_tools::specs() {
                // 动态表在每轮对话前已按当前 AppMode 重建；这里只需按执行模式分类过滤
                if mode.allows(spec.name) && !names.contains(&spec.name) {
                    names.push(spec.name);
                }
            }
            names
        }
    }
}

/// 会话级应用模式的权威值：会话行已绑定模式时以会话为准，忽略全局切换。
///
/// 前端每次切换 `appMode` 只切「当前视图」；真正发给模型的工具注入与
/// 提示词必须跟**这个会话落库的模式**走，否则切到 Work 后再发旧 Code
/// 会话的消息会意外套上办公白名单，反之亦然。
pub fn resolve_session_app_mode(stored: Option<AppMode>, fallback: AppMode) -> AppMode {
    stored.unwrap_or(fallback)
}

impl Mode {
    /// 解析前端传入的模式串。无法识别时回落 [`Mode::Chat`]。
    ///
    /// 回落而非报错是有意的：模式串来自前端，新增枚举值时旧版本后端不会
    /// 因解析失败而让整个对话不可用。
    pub fn parse(raw: &str) -> Mode {
        match raw.trim().to_ascii_lowercase().as_str() {
            "plan" => Mode::Plan,
            "build" => Mode::Build,
            _ => Mode::Chat,
        }
    }

    /// 稳定的英文标识，用于持久化与事件负载。
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Chat => "chat",
            Mode::Plan => "plan",
            Mode::Build => "build",
        }
    }

    /// 中文名，用于 System Prompt 与 UI 文案。
    pub fn zh(self) -> &'static str {
        match self {
            Mode::Chat => "对话",
            Mode::Plan => "规划",
            Mode::Build => "执行",
        }
    }

    /// 本模式允许的工具能力分类，用于 `prompt_section` 过滤。
    pub fn kinds(self) -> &'static [ToolKind] {
        match self {
            // 只读两档共用同一份白名单，对应 registry.rs 里 ToolKind 的原始设计意图。
            // Plan 与 Chat 的差异不在权限，而在是否产出清单。
            Mode::Chat | Mode::Plan => &[ToolKind::Read],
            Mode::Build => &[ToolKind::Read, ToolKind::Write, ToolKind::Exec],
        }
    }

    /// 本模式是否放行该工具。
    ///
    /// 仅对**已注册**的工具给出有意义的结论；未注册工具应交由调用方的
    /// 「unknown tool」分支处理，不要在这里混为一谈。
    pub fn allows(self, tool: &str) -> bool {
        match registry::find(tool) {
            Some(spec) => self.kinds().contains(&spec.kind),
            None => true,
        }
    }

    /// 本模式是否全工具。
    pub fn is_unrestricted(self) -> bool {
        self == Mode::Build
    }

    /// 构造「该模式下不可调用此工具」的错误文案。
    ///
    /// 必须给出**当前模式下真正可用的工具列表**，而不是笼统地说「不允许」——
    /// 模型收到回传后会据此改用正确工具，模糊的拒绝容易导致反复重试。
    pub fn reject_reason(self, tool: &str) -> String {
        let allowed = self
            .kinds()
            .iter()
            .flat_map(|k| registry::names_by_kind(*k))
            .collect::<Vec<_>>()
            .join("、");
        format!(
            "{} 模式为只读模式，不可调用 `{tool}`；本模式可用工具为：{allowed}。\
             如需修改文件或执行命令，请提示用户切换到执行模式。",
            self.zh()
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_recognizes_all_modes() {
        assert_eq!(Mode::parse("chat"), Mode::Chat);
        assert_eq!(Mode::parse("plan"), Mode::Plan);
        assert_eq!(Mode::parse("build"), Mode::Build);
    }

    #[test]
    fn parse_is_case_and_space_insensitive() {
        assert_eq!(Mode::parse("  PLAN "), Mode::Plan);
        assert_eq!(Mode::parse("Build"), Mode::Build);
    }

    #[test]
    fn parse_falls_back_to_chat() {
        // 未知模式与空串都不应让对话不可用
        assert_eq!(Mode::parse(""), Mode::Chat);
        assert_eq!(Mode::parse("bogus"), Mode::Chat);
    }

    #[test]
    fn default_is_chat() {
        assert_eq!(Mode::default(), Mode::Chat);
    }

    #[test]
    fn read_only_modes_allow_read_tools() {
        for m in [Mode::Chat, Mode::Plan] {
            for t in registry::names_by_kind(ToolKind::Read) {
                assert!(m.allows(t), "{} 应放行只读工具 {t}", m.as_str());
            }
        }
    }

    #[test]
    fn read_only_modes_block_every_mutating_tool() {
        for m in [Mode::Chat, Mode::Plan] {
            for t in registry::names_by_kind(ToolKind::Write)
                .into_iter()
                .chain(registry::names_by_kind(ToolKind::Exec))
            {
                assert!(
                    !m.allows(t),
                    "{} 必须拦截会改动工作区的工具 {t}",
                    m.as_str()
                );
            }
        }
    }

    /// 注册表里若真的一个写工具都没有，上面那条测试会空转通过，
    /// 所以再断言一次非空，防止工具改名后悄悄失效。
    #[test]
    fn mutating_tools_exist_to_be_blocked() {
        assert!(!registry::names_by_kind(ToolKind::Write).is_empty());
        assert!(!registry::names_by_kind(ToolKind::Exec).is_empty());
    }

    #[test]
    fn build_allows_everything() {
        for t in registry::names() {
            assert!(Mode::Build.allows(t), "执行模式应放行 {t}");
        }
    }

    #[test]
    fn only_build_is_unrestricted() {
        assert!(Mode::Build.is_unrestricted());
        assert!(!Mode::Chat.is_unrestricted());
        assert!(!Mode::Plan.is_unrestricted());
    }

    /// 只读两档的权限必须完全一致：Plan 相对 Chat 的差异是「是否产出清单」，
    /// 不是「能用什么工具」。若哪天两者的 kinds 分叉了，这条会拦住。
    #[test]
    fn chat_and_plan_share_identical_permissions() {
        assert_eq!(Mode::Chat.kinds(), Mode::Plan.kinds());
    }

    #[test]
    fn allows_defers_on_unknown_tool() {
        // 未注册工具交给调用方的 unknown tool 分支，不在模式层下结论
        assert!(Mode::Plan.allows("no_such_tool"));
    }

    #[test]
    fn reject_reason_lists_actually_allowed_tools() {
        for m in [Mode::Chat, Mode::Plan] {
            let msg = m.reject_reason("write_file");
            assert!(msg.contains("write_file"), "应指明被拒的工具");
            assert!(msg.contains("read_file"), "应列出真正可用的工具");
            // 可用清单里绝不能混入写/执行工具，否则模型会据此再次误调用
            for t in registry::names_by_kind(ToolKind::Write)
                .into_iter()
                .chain(registry::names_by_kind(ToolKind::Exec))
            {
                let listed = msg.split("可用工具为：").nth(1).unwrap_or_default();
                assert!(!listed.contains(t), "{t} 不应出现在 {} 的可用清单中", m.as_str());
            }
        }
    }

    #[test]
    fn reject_reason_stays_actionable() {
        // 必须指引用户切换模式，否则模型容易陷入反复重试。
        // 措辞用「执行模式」而非内部标识 Build。
        for m in [Mode::Chat, Mode::Plan] {
            let msg = m.reject_reason("run_script");
            assert!(msg.contains("执行模式"), "{} 的回执应指引切换", m.as_str());
        }
    }

    #[test]
    fn as_str_round_trips_through_parse() {
        for m in [Mode::Chat, Mode::Plan, Mode::Build] {
            assert_eq!(Mode::parse(m.as_str()), m);
        }
    }

    // ---- v0.9.0 Aura Work 应用模式 ----

    #[test]
    fn app_mode_parses_work_and_defaults_to_code() {
        assert_eq!(AppMode::parse("work"), AppMode::Work);
        assert_eq!(AppMode::parse(" WORK "), AppMode::Work);
        assert_eq!(AppMode::parse("code"), AppMode::Code);
        assert_eq!(AppMode::parse("bogus"), AppMode::Code);
        assert_eq!(AppMode::default(), AppMode::Code);
        assert_eq!(AppMode::Work.as_str(), "work");
        assert_eq!(AppMode::Code.as_str(), "code");
    }

    #[test]
    fn work_allows_exact_whitelist_only() {
        for t in WORK_TOOLS {
            assert!(AppMode::Work.allows(t), "Work 应放行白名单工具 {t}");
            assert!(registry::is_known(t), "白名单工具必须是已注册工具 {t}");
        }
        for blocked in [
            "run_script",
            "string_replace",
            "replace_lines",
            "some_mcp_tool",
        ] {
            assert!(!AppMode::Work.allows(blocked), "Work 应拒绝 {blocked}");
        }
        // Code 全量放行
        for t in registry::names() {
            assert!(AppMode::Code.allows(t));
        }
    }

    #[test]
    fn work_allowed_tool_names_intersect_mode() {
        let build = allowed_tool_names(Mode::Build, AppMode::Work);
        assert_eq!(
            build,
            vec![
                "list_files",
                "read_file",
                "search_workspace",
                "write_file",
                "parse_document",
                "load_skill"
            ]
        );
        let chat = allowed_tool_names(Mode::Chat, AppMode::Work);
        assert!(!chat.contains(&"write_file"));
        assert!(chat.contains(&"parse_document"));
        assert!(chat.contains(&"load_skill"));
        // Code 保持按 kind 展开
        let code_build = allowed_tool_names(Mode::Build, AppMode::Code);
        assert!(code_build.contains(&"run_script"));
        assert!(code_build.contains(&"string_replace"));
    }

    #[test]
    fn work_reject_reason_lists_tools_and_points_to_code() {
        let msg = AppMode::work_reject_reason("run_script");
        assert!(msg.contains("run_script"));
        assert!(msg.contains("write_file"));
        assert!(msg.contains("parse_document"));
        assert!(msg.contains("load_skill"));
        assert!(msg.contains("Aura Code"));
        assert!(!msg.contains("replace_lines"));
    }

    #[test]
    fn work_blocks_command_execution() {
        assert!(!AppMode::Work.allows("run_script"));
        let err = tool_permitted_error_for_work("run_script");
        assert!(err.contains("Aura Work"));
        assert!(err.contains("Aura Code"));
    }

    fn tool_permitted_error_for_work(name: &str) -> String {
        AppMode::work_reject_reason(name)
    }

    #[test]
    fn session_app_mode_wins_over_global_switch() {
        // 会话已绑定 Work：即使全局切回 Code，发送仍按 Work 生效
        assert_eq!(
            resolve_session_app_mode(Some(AppMode::Work), AppMode::Code),
            AppMode::Work
        );
        // 会话已绑定 Code：全局切到 Work 也不能把旧会话变成办公白名单
        assert_eq!(
            resolve_session_app_mode(Some(AppMode::Code), AppMode::Work),
            AppMode::Code
        );
        // 未落库的新会话才回落到当前全局模式
        assert_eq!(
            resolve_session_app_mode(None, AppMode::Work),
            AppMode::Work
        );
        assert_eq!(
            resolve_session_app_mode(None, AppMode::Code),
            AppMode::Code
        );
    }
}