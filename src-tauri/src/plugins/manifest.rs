//! 插件清单 `plugin.json` 的规范与校验（v0.10.0）。
//!
//! 清单是插件的唯一身份来源：宿主据它决定「装不装、启不启、注册哪些入口」。
//! 校验原则与技能 `allowed-tools` 一致：**未知项直接拒绝而不是静默过滤**——
//! 过滤会把权限/命令悄悄删掉，看起来装上了其实缺东西，作者与用户都无从察觉。

use std::path::{Path, PathBuf};
use serde::Serialize;

/// 插件清单文件名（zip 根层或唯一包装目录内，以及本地开发目录内）。
pub const MANIFEST_FILE: &str = "plugin.json";

/// 宿主认识的全部权限标识。插件声明的权限必须都在这里，且按最小权限声明。
pub const KNOWN_PERMISSIONS: &[(&str, &str)] = &[
    ("plugin:install", "下载安装和更新插件"),
    ("plugin:uninstall", "卸载插件"),
    ("plugin:manage", "启用、禁用与重载插件"),
    ("source:manage", "管理插件来源"),
    ("appearance:override", "覆盖界面外观样式与主题令牌"),
    ("tools:register", "向模型注册插件原生工具"),
    ("workspace:write", "通过插件工具向工作区写入产物"),
];

/// 外观设置面板类型标识：插件声明此面板时由宿主通用外观面板渲染。
pub const APPEARANCE_PANEL: &str = "appearance";
/// 单个插件可声明的样式文件上限。
pub const MAX_STYLE_FILES: usize = 8;
/// 单个样式/配置文件读取上限（64 KiB）。
pub const MAX_ASSET_BYTES: u64 = 64 * 1024;
/// 通用设置表单面板类型标识（声明式 schema 渲染）。
pub const SETTINGS_PANEL: &str = "settings";
/// 单个插件可声明的工具数量上限。
pub const MAX_PLUGIN_TOOLS: usize = 12;
/// 单个插件可声明的文本资源上限。
pub const MAX_PLUGIN_RESOURCES: usize = 8;

/// 宿主为插件工具提供的已知处理器（能力集合）。
/// 未知处理器直接拒绝清单——与权限一样不做静默过滤。
pub const KNOWN_TOOL_HANDLERS: &[(&str, &str)] = &[
    ("office.batch_summary", "batch-summary"),
    ("office.batch_tables", "batch-tables"),
    ("office.compose_report", "compose-report"),
];

/// 内置工具名，插件工具不得影子覆盖。
pub const RESERVED_TOOL_NAMES: &[&str] = &[
    "list_files",
    "read_file",
    "search_workspace",
    "load_skill",
    "parse_document",
    "write_file",
    "string_replace",
    "replace_lines",
    "run_script",
];

pub fn tool_handler_kind(handler: &str) -> Option<&'static str> {
    match handler {
        "office.batch_summary" | "office.batch_tables" => Some("read"),
        "office.compose_report" => Some("write"),
        _ => None,
    }
}

/// 插件声明的原生工具。实现由宿主按 `handler` 能力分发，插件只声明
/// 名称、说明与参数协议；校验、权限、审批、裁剪仍走宿主工具链。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginToolDef {
    /// 暴露给模型的工具名（小写字母/数字/下划线，不得与内置工具重名）
    pub name: String,
    /// UI 动作标签
    pub label: String,
    /// 模型可见说明
    pub description: String,
    /// 宿主能力标识，见 [`KNOWN_TOOL_HANDLERS`]
    pub handler: String,
    /// `read` 或 `write`；决定执行模式闸门与是否需要工作区写权限
    #[serde(default = "default_tool_kind")]
    pub kind: String,
    /// 参数示例（系统提示展示用）
    #[serde(default)]
    pub example: String,
    /// 写类工具是否逐次审批；缺省 write 工具为 true
    #[serde(default)]
    pub requires_approval: Option<bool>,
    /// 连续调用上限；缺省 read=4 / write=3
    #[serde(default)]
    pub max_consecutive: Option<u32>,
}

fn default_tool_kind() -> String {
    "read".to_string()
}

pub fn permission_label(p: &str) -> &str {
    KNOWN_PERMISSIONS
        .iter()
        .find(|(id, _)| *id == p)
        .map(|(_, label)| *label)
        .unwrap_or("未知权限")
}

pub fn known_permission_names() -> Vec<&'static str> {
    KNOWN_PERMISSIONS.iter().map(|(id, _)| *id).collect()
}

fn default_modes() -> Vec<String> {
    vec!["code".to_string(), "work".to_string()]
}

fn default_action() -> String {
    "open-view".to_string()
}

/// 侧栏入口声明：启用后由宿主注册到左侧导航。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSidebar {
    pub label: String,
    /// lucide-react 图标名；缺省用 Puzzle
    #[serde(default)]
    pub icon: Option<String>,
}

/// 命令面板入口声明。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCommand {
    pub id: String,
    pub label: String,
    /// 宿主动作标识：`open-view`（打开插件页）等，由宿主按 entry 分派
    #[serde(default = "default_action")]
    pub action: String,
}

/// 设置分区声明（可选）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSetting {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub order: Option<i32>,
    /// 可选面板类型：`appearance` 表示由宿主通用外观面板渲染，
    /// 具体预设/控件/背景选项来自清单 `appearance` 指向的 JSON 资源。
    #[serde(default)]
    pub panel: Option<String>,
}

/// `plugin.json` 的完整结构。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub description: String,
    pub min_app_version: String,
    #[serde(default = "default_modes")]
    pub modes: Vec<String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub commands: Vec<PluginCommand>,
    #[serde(default)]
    pub settings: Vec<PluginSetting>,
    pub entry: String,
    #[serde(default)]
    pub sidebar: Option<PluginSidebar>,
    /// 样式覆盖入口：相对插件目录的 CSS 路径（启用时由宿主注入 <style>）。
    #[serde(default)]
    pub styles: Vec<String>,
    /// 外观面板配置资源：相对插件目录的 JSON 路径（预设/控件/背景选项）。
    #[serde(default)]
    pub appearance: Option<String>,
    /// 通用设置表单 schema 资源：相对插件目录的 JSON 路径。
    #[serde(default)]
    pub settings_schema: Option<String>,
    /// 模板/提示等文本资源：相对插件目录的 .md/.txt/.json 路径。
    #[serde(default)]
    pub resources: Vec<String>,
    /// 原生工具声明（由宿主按 handler 分发并走统一工具链）。
    #[serde(default)]
    pub tools: Vec<PluginToolDef>,
}

/// 插件样式表内容（随运行时下发给前端注入）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginStyleSheet {
    pub path: String,
    pub css: String,
}

/// 插件包内的文本资源（模板/说明），供工具处理器读取。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginResource {
    pub path: String,
    pub content: String,
}

/// 一个启用插件解析后的可执行资源。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LoadedPluginAssets {
    pub style_sheets: Vec<PluginStyleSheet>,
    pub appearance_config: Option<serde_json::Value>,
    pub settings_schema: Option<serde_json::Value>,
    pub resources: Vec<PluginResource>,
}

/// 校验资源相对路径：只允许插件目录内、正斜杠分隔的相对路径。
pub fn validate_asset_rel_path(path: &str) -> Result<(), String> {
    let p = path.trim();
    if p.is_empty() || p.len() > 120 {
        return Err(format!("资源路径不合法：{path}"));
    }
    if p.starts_with('/') || p.starts_with('\\') || p.contains(':') || p.contains('\\') {
        return Err(format!("资源路径必须是插件目录内的相对路径：{path}"));
    }
    for part in p.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return Err(format!("资源路径含非法片段：{path}"));
        }
    }
    Ok(())
}

/// CSS 安全检查：外观样式只允许令牌/结构覆盖，拒绝外链与脚本类指令。
pub fn validate_css_safety(css: &str) -> Result<(), String> {
    let lowered = css.to_ascii_lowercase();
    for bad in [
        "@import",
        "url(",
        "expression(",
        "javascript:",
        "behavior:",
        "-moz-binding",
        "@font-face",
    ] {
        if lowered.contains(bad) {
            return Err(format!(
                "样式资源包含不允许的写法（{bad}）：外观样式不能引用外部资源或脚本"
            ));
        }
    }
    Ok(())
}

/// 把清单里声明的相对路径解析到插件目录内；符号链接越界一律拒绝。
fn resolve_asset(dir: &Path, rel: &str) -> Result<PathBuf, String> {
    validate_asset_rel_path(rel)?;
    let base = std::fs::canonicalize(dir)
        .map_err(|e| format!("定位插件目录失败：{e}"))?;
    let candidate = dir.join(rel);
    let canon = std::fs::canonicalize(&candidate)
        .map_err(|e| format!("读取资源 {rel} 失败：{e}"))?;
    if !canon.starts_with(&base) {
        return Err(format!("资源路径越出插件目录：{rel}"));
    }
    let meta = std::fs::metadata(&canon).map_err(|e| format!("读取资源 {rel} 失败：{e}"))?;
    if !meta.is_file() {
        return Err(format!("资源不是文件：{rel}"));
    }
    if meta.len() > MAX_ASSET_BYTES {
        return Err(format!(
            "资源 {rel} 过大（{} KB，上限 {} KB）",
            meta.len() / 1024,
            MAX_ASSET_BYTES as usize / 1024
        ));
    }
    Ok(canon)
}

/// 读取并校验一个插件样式文件。
pub fn read_style_sheet(dir: &Path, rel: &str) -> Result<PluginStyleSheet, String> {
    let path = resolve_asset(dir, rel)?;
    let css = std::fs::read_to_string(&path)
        .map_err(|e| format!("样式资源 {rel} 不是有效 UTF-8 文本：{e}"))?;
    validate_css_safety(&css)?;
    Ok(PluginStyleSheet {
        path: rel.trim().to_string(),
        css,
    })
}

/// 读取并解析插件外观面板配置（必须是 JSON 对象）。
pub fn read_appearance_config(dir: &Path, rel: &str) -> Result<serde_json::Value, String> {
    let path = resolve_asset(dir, rel)?;
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("外观配置 {rel} 读取失败：{e}"))?;
    let value: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("外观配置 {rel} 不是有效 JSON：{e}"))?;
    if !value.is_object() {
        return Err(format!("外观配置 {rel} 顶层必须是对象"));
    }
    Ok(value)
}

/// 读取插件文本资源（模板等），同样限制在插件目录内与大小上限。
pub fn read_plugin_resource(dir: &Path, rel: &str) -> Result<PluginResource, String> {
    let path = resolve_asset(dir, rel)?;
    let content = std::fs::read_to_string(&path)
        .map_err(|e| format!("资源文件 {rel} 不是有效 UTF-8 文本：{e}"))?;
    Ok(PluginResource {
        path: rel.trim().to_string(),
        content,
    })
}

/// 按清单加载全部资源；未声明任何资源返回空包。
pub fn load_plugin_assets(
    dir: &Path,
    m: &PluginManifest,
) -> Result<LoadedPluginAssets, String> {
    let mut out = LoadedPluginAssets::default();
    for rel in &m.styles {
        out.style_sheets.push(read_style_sheet(dir, rel)?);
    }
    if let Some(rel) = &m.appearance {
        out.appearance_config = Some(read_appearance_config(dir, rel)?);
    }
    if let Some(rel) = &m.settings_schema {
        out.settings_schema = Some(read_appearance_config(dir, rel)?);
    }
    for rel in &m.resources {
        out.resources.push(read_plugin_resource(dir, rel)?);
    }
    Ok(out)
}

/// 合法的 id / 目录名：小写字母或数字开头，只含 `[a-z0-9._-]`，≤64。
pub fn valid_plugin_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 64 {
        return false;
    }
    let first = id.chars().next().unwrap();
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return false;
    }
    id.chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

/// 入口/命令标识：允许 `[a-z0-9._-]`，不允许以点开头。
pub fn valid_entry_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && !s.starts_with('.') && valid_plugin_id(s)
}

/// 解析版本号（`x.y` 或缺 minor/patch 都按 0 补齐，忽略 `-rc.1` / `+build` 后缀）。
pub fn parse_version(raw: &str) -> Result<(u64, u64, u64), String> {
    let core = raw.trim().split(['-', '+']).next().unwrap_or("").trim();
    if core.is_empty() {
        return Err(format!("版本号不合法：{raw}"));
    }
    let mut nums = core.split('.');
    let mut next = || -> Result<u64, String> {
        match nums.next() {
            None => Ok(0),
            Some(s) => s
                .trim()
                .parse::<u64>()
                .map_err(|_| format!("版本号不合法：{raw}")),
        }
    };
    let major = next()?;
    let minor = next()?;
    let patch = next()?;
    if nums.next().is_some() {
        return Err(format!("版本号不合法：{raw}"));
    }
    Ok((major, minor, patch))
}

/// 比较两个版本号。`a > b` 返回 `Ordering::Greater`。
pub fn compare_versions(a: &str, b: &str) -> Result<std::cmp::Ordering, String> {
    Ok(parse_version(a)?.cmp(&parse_version(b)?))
}

/// 当前应用版本（编译期写入，与 `Cargo.toml` 一致）。
pub fn current_app_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// 校验清单内容。错误信息要能直接展示给用户/作者。
pub fn validate_manifest(m: &PluginManifest) -> Result<(), String> {
    if !valid_plugin_id(&m.id) {
        return Err(format!(
            "插件 id 不合法：{}（需小写字母/数字开头，仅含 a-z0-9._-，≤64 字符）",
            m.id
        ));
    }
    if m.name.trim().is_empty() {
        return Err(format!("插件 {} 缺少名称 name", m.id));
    }
    // 版本号必须是数字三段（允许后缀），否则更新比较会乱
    parse_version(&m.version).map_err(|e| format!("插件 {} 的 version 不合法：{e}", m.id))?;
    if m.min_app_version.trim().is_empty() {
        return Err(format!("插件 {} 缺少 minAppVersion", m.id));
    }
    let current = parse_version(current_app_version())
        .map_err(|e| format!("当前应用版本号异常：{e}"))?;
    let required = parse_version(&m.min_app_version)
        .map_err(|e| format!("插件 {} 的 minAppVersion 不合法：{e}", m.id))?;
    if current < required {
        return Err(format!(
            "插件 {} 需要 Aura {} 或更高版本（当前 {}）",
            m.id,
            m.min_app_version.trim(),
            current_app_version()
        ));
    }
    if m.modes.is_empty() {
        return Err(format!("插件 {} 的 modes 不能为空（可选 code / work）", m.id));
    }
    for mode in &m.modes {
        if mode != "code" && mode != "work" {
            return Err(format!(
                "插件 {} 的 modes 含未知模式：{mode}（可选 code / work）",
                m.id
            ));
        }
    }
    // 权限：未知项直接拒绝，理由同技能 allowed-tools——过滤会悄悄收窄/放大语义
    let unknown: Vec<&str> = m
        .permissions
        .iter()
        .map(|p| p.trim())
        .filter(|p| !p.is_empty() && !KNOWN_PERMISSIONS.iter().any(|(id, _)| id == p))
        .collect();
    if !unknown.is_empty() {
        return Err(format!(
            "插件 {} 声明了 Aura 不认识的权限：{}\nAura 当前可用：{}\n请让插件作者更正权限声明。",
            m.id,
            unknown.join("、"),
            known_permission_names().join("、")
        ));
    }
    if !valid_entry_id(&m.entry) {
        return Err(format!(
            "插件 {} 的 entry 不合法：{}（仅含 a-z0-9._-）",
            m.id, m.entry
        ));
    }
    if let Some(sb) = &m.sidebar {
        if sb.label.trim().is_empty() {
            return Err(format!("插件 {} 的侧栏入口缺少 label", m.id));
        }
        if let Some(icon) = &sb.icon {
            if icon.trim().is_empty() || icon.len() > 40 || !icon.chars().all(|c| c.is_ascii_alphanumeric()) {
                return Err(format!("插件 {} 的侧栏图标名不合法：{icon}", m.id));
            }
        }
    }
    let mut cmd_seen: Vec<&str> = Vec::new();
    for cmd in &m.commands {
        if !valid_entry_id(&cmd.id) {
            return Err(format!("插件 {} 的命令 id 不合法：{}", m.id, cmd.id));
        }
        if cmd_seen.contains(&cmd.id.as_str()) {
            return Err(format!("插件 {} 重复声明了命令：{}", m.id, cmd.id));
        }
        cmd_seen.push(&cmd.id);
        if cmd.label.trim().is_empty() {
            return Err(format!("插件 {} 的命令 {} 缺少 label", m.id, cmd.id));
        }
        if cmd.action.trim().is_empty() || cmd.action.len() > 40 {
            return Err(format!("插件 {} 的命令 {} 的 action 不合法", m.id, cmd.id));
        }
    }
    let mut set_seen: Vec<&str> = Vec::new();
    let mut wants_appearance_panel = false;
    for s in &m.settings {
        if !valid_entry_id(&s.id) {
            return Err(format!("插件 {} 的设置分区 id 不合法：{}", m.id, s.id));
        }
        if set_seen.contains(&s.id.as_str()) {
            return Err(format!("插件 {} 重复声明了设置分区：{}", m.id, s.id));
        }
        set_seen.push(&s.id);
        if s.label.trim().is_empty() {
            return Err(format!("插件 {} 的设置分区 {} 缺少 label", m.id, s.id));
        }
        if let Some(panel) = &s.panel {
            let p = panel.trim();
            if p == APPEARANCE_PANEL {
                if m.appearance.is_none() {
                    return Err(format!(
                        "插件 {} 的设置分区 {} 使用 appearance 面板，但未声明 appearance 配置资源",
                        m.id, s.id
                    ));
                }
                wants_appearance_panel = true;
            } else if p == SETTINGS_PANEL {
                if m.settings_schema.is_none() {
                    return Err(format!(
                        "插件 {} 的设置分区 {} 使用 settings 面板，但未声明 settingsSchema 配置资源",
                        m.id, s.id
                    ));
                }
            } else {
                return Err(format!(
                    "插件 {} 的设置分区 {} 声明了未知面板类型：{panel}（支持 appearance / settings）",
                    m.id, s.id
                ));
            }
        }
    }
    if m.styles.len() > MAX_STYLE_FILES {
        return Err(format!(
            "插件 {} 的 styles 过多（{} 个，上限 {MAX_STYLE_FILES}）",
            m.id,
            m.styles.len()
        ));
    }
    for rel in &m.styles {
        validate_asset_rel_path(rel)
            .map_err(|e| format!("插件 {} 的样式资源不合法：{e}", m.id))?;
        if !rel.trim().to_ascii_lowercase().ends_with(".css") {
            return Err(format!(
                "插件 {} 的样式资源必须是 .css 文件：{rel}",
                m.id
            ));
        }
    }
    if let Some(rel) = &m.appearance {
        validate_asset_rel_path(rel)
            .map_err(|e| format!("插件 {} 的外观配置路径不合法：{e}", m.id))?;
        if !rel.trim().to_ascii_lowercase().ends_with(".json") {
            return Err(format!(
                "插件 {} 的 appearance 必须指向 .json 文件：{rel}",
                m.id
            ));
        }
    }
    if let Some(rel) = &m.settings_schema {
        validate_asset_rel_path(rel)
            .map_err(|e| format!("插件 {} 的设置 schema 路径不合法：{e}", m.id))?;
        if !rel.trim().to_ascii_lowercase().ends_with(".json") {
            return Err(format!(
                "插件 {} 的 settingsSchema 必须指向 .json 文件：{rel}",
                m.id
            ));
        }
    }
    if m.resources.len() > MAX_PLUGIN_RESOURCES {
        return Err(format!(
            "插件 {} 的 resources 过多（{} 个，上限 {MAX_PLUGIN_RESOURCES}）",
            m.id,
            m.resources.len()
        ));
    }
    for rel in &m.resources {
        validate_asset_rel_path(rel)
            .map_err(|e| format!("插件 {} 的资源路径不合法：{e}", m.id))?;
        let lower = rel.trim().to_ascii_lowercase();
        if !(lower.ends_with(".md") || lower.ends_with(".txt") || lower.ends_with(".json")) {
            return Err(format!(
                "插件 {} 的资源仅支持 .md / .txt / .json：{rel}",
                m.id
            ));
        }
    }
    let uses_appearance =
        !m.styles.is_empty() || m.appearance.is_some() || wants_appearance_panel;
    if uses_appearance && !m.permissions.iter().any(|p| p == "appearance:override") {
        return Err(format!(
            "插件 {} 声明了外观样式/面板资源，必须申请 appearance:override 权限",
            m.id
        ));
    }
    if m.tools.len() > MAX_PLUGIN_TOOLS {
        return Err(format!(
            "插件 {} 的工具过多（{} 个，上限 {MAX_PLUGIN_TOOLS}）",
            m.id,
            m.tools.len()
        ));
    }
    let mut tool_seen: Vec<&str> = Vec::new();
    let mut needs_workspace_write = false;
    for t in &m.tools {
        let name = t.name.trim();
        if name.is_empty()
            || name.len() > 40
            || !name
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
            || !name.chars().next().is_some_and(|c| c.is_ascii_lowercase())
        {
            return Err(format!(
                "插件 {} 的工具名不合法：{}（需小写字母开头，仅含 a-z0-9_，≤40 字符）",
                m.id, t.name
            ));
        }
        if RESERVED_TOOL_NAMES.contains(&name) {
            return Err(format!("插件 {} 的工具名与内置工具冲突：{name}", m.id));
        }
        if tool_seen.contains(&name) {
            return Err(format!("插件 {} 重复声明了工具：{name}", m.id));
        }
        tool_seen.push(name);
        if t.label.trim().is_empty() {
            return Err(format!("插件 {} 的工具 {name} 缺少 label", m.id));
        }
        if t.description.trim().is_empty() {
            return Err(format!("插件 {} 的工具 {name} 缺少 description", m.id));
        }
        let Some(handler_kind) = tool_handler_kind(t.handler.trim()) else {
            let known: Vec<&str> = KNOWN_TOOL_HANDLERS.iter().map(|(h, _)| *h).collect();
            return Err(format!(
                "插件 {} 的工具 {name} 声明了未知处理器：{}（可用：{}）",
                m.id,
                t.handler,
                known.join("、")
            ));
        };
        let kind = t.kind.trim();
        if kind != "read" && kind != "write" {
            return Err(format!(
                "插件 {} 的工具 {name} 的 kind 只能是 read / write：{}",
                m.id, t.kind
            ));
        }
        if kind != handler_kind {
            return Err(format!(
                "插件 {} 的工具 {name} 声明 kind={kind}，但处理器 {} 要求 {handler_kind}",
                m.id, t.handler
            ));
        }
        if kind == "write" {
            needs_workspace_write = true;
        }
    }
    if !m.tools.is_empty() && !m.permissions.iter().any(|p| p == "tools:register") {
        return Err(format!(
            "插件 {} 声明了原生工具，必须申请 tools:register 权限",
            m.id
        ));
    }
    if needs_workspace_write
        && !m.permissions.iter().any(|p| p == "workspace:write")
    {
        return Err(format!(
            "插件 {} 声明了写类工具，必须申请 workspace:write 权限",
            m.id
        ));
    }
    Ok(())
}

/// 解析并校验清单文本。
pub fn parse_manifest_str(raw: &str) -> Result<PluginManifest, String> {
    let m: PluginManifest =
        serde_json::from_str(raw).map_err(|e| format!("plugin.json 格式不合法：{e}"))?;
    validate_manifest(&m)?;
    Ok(m)
}

/// 读取并校验插件目录里的 `plugin.json`。
pub fn read_manifest(dir: &Path) -> Result<PluginManifest, String> {
    let raw = std::fs::read_to_string(dir.join(MANIFEST_FILE))
        .map_err(|e| format!("读取 plugin.json 失败：{e}"))?;
    parse_manifest_str(&raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest() -> PluginManifest {
        PluginManifest {
            id: "plugin-market".into(),
            name: "插件市场".into(),
            version: "1.0.0".into(),
            description: "浏览与安装插件".into(),
            min_app_version: "0.9.0".into(),
            modes: vec!["code".into(), "work".into()],
            permissions: vec!["plugin:install".into(), "plugin:manage".into()],
            commands: vec![PluginCommand {
                id: "open".into(),
                label: "打开插件市场".into(),
                action: "open-view".into(),
            }],
            settings: vec![],
            entry: "plugin-market".into(),
            sidebar: Some(PluginSidebar {
                label: "插件市场".into(),
                icon: Some("Store".into()),
            }),
            styles: vec![],
            appearance: None,
            settings_schema: None,
            resources: vec![],
            tools: vec![],
        }
    }

    #[test]
    fn valid_manifest_passes() {
        validate_manifest(&manifest()).unwrap();
    }

    #[test]
    fn unknown_permission_is_rejected_not_filtered() {
        let mut m = manifest();
        m.permissions.push("fs:all".into());
        let err = validate_manifest(&m).unwrap_err();
        assert!(err.contains("fs:all"), "{err}");
        assert!(err.contains("plugin:install"), "应列出可用权限: {err}");
    }

    #[test]
    fn min_app_version_too_high_is_rejected() {
        let mut m = manifest();
        m.min_app_version = "99.0.0".into();
        let err = validate_manifest(&m).unwrap_err();
        assert!(err.contains("99.0.0"), "{err}");
        assert!(err.contains("当前"), "应告知当前版本: {err}");
        // 当前版本本身必须可满足
        m.min_app_version = env!("CARGO_PKG_VERSION").into();
        assert!(validate_manifest(&m).is_ok());
    }

    #[test]
    fn invalid_id_and_entry_rejected() {
        let mut m = manifest();
        m.id = "../evil".into();
        assert!(validate_manifest(&m).unwrap_err().contains("id"));
        let mut m = manifest();
        m.entry = "a/b".into();
        assert!(validate_manifest(&m).unwrap_err().contains("entry"));
        let mut m = manifest();
        m.modes = vec!["mobile".into()];
        assert!(validate_manifest(&m).unwrap_err().contains("mobile"));
    }

    #[test]
    fn duplicate_command_ids_rejected() {
        let mut m = manifest();
        m.commands.push(PluginCommand {
            id: "open".into(),
            label: "再来一个".into(),
            action: "open-view".into(),
        });
        assert!(validate_manifest(&m).unwrap_err().contains("重复"));
    }

    #[test]
    fn version_compare_handles_prerelease_and_short_forms() {
        assert_eq!(
            compare_versions("1.2.0", "1.10.0").unwrap(),
            std::cmp::Ordering::Less,
            "数字比较不是字符串比较"
        );
        assert_eq!(
            compare_versions("1.0.0-rc.1", "1.0.0").unwrap(),
            std::cmp::Ordering::Equal,
            "预发布后缀不参与大小比较"
        );
        assert_eq!(parse_version("0.9").unwrap(), (0, 9, 0));
        assert!(parse_version("abc").is_err());
    }

    #[test]
    fn appearance_resources_require_permission_and_valid_paths() {
        let mut m = manifest();
        m.styles = vec!["theme.css".into()];
        let err = validate_manifest(&m).unwrap_err();
        assert!(err.contains("appearance:override"), "{err}");
        m.permissions.push("appearance:override".into());
        validate_manifest(&m).unwrap();

        // 路径越界 / 非 css / 超出上限都拒绝
        m.styles = vec!["../evil.css".into()];
        assert!(validate_manifest(&m).unwrap_err().contains("资源路径"));
        m.styles = vec!["theme.txt".into()];
        assert!(validate_manifest(&m).unwrap_err().contains(".css"));
        m.styles = vec!["a.css".into(); MAX_STYLE_FILES + 1];
        assert!(validate_manifest(&m).unwrap_err().contains("过多"));

        // appearance 面板必须配 appearance 资源；未知面板类型拒绝
        let mut m2 = manifest();
        m2.settings = vec![PluginSetting {
            id: "appearance".into(),
            label: "外观增强".into(),
            icon: Some("Palette".into()),
            order: Some(12),
            panel: Some("appearance".into()),
        }];
        assert!(validate_manifest(&m2).unwrap_err().contains("appearance 配置资源"));
        m2.appearance = Some("appearance.json".into());
        m2.permissions.push("appearance:override".into());
        validate_manifest(&m2).unwrap();
        m2.settings[0].panel = Some("webview".into());
        assert!(validate_manifest(&m2).unwrap_err().contains("未知面板类型"));
    }

    #[test]
    fn css_safety_rejects_external_and_script_constructs() {
        validate_css_safety(":root { --ap-radius: 16px; } html[data-plugin-appearance] { color: var(--x, #fff); }").unwrap();
        for bad in [
            "@import 'x.css';",
            "body { background: url(https://example.com/a.png); }",
            "div { width: expression(1); }",
            "a { behavior: url(x.htc); }",
            "@font-face { font-family: x; }",
        ] {
            assert!(validate_css_safety(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn load_plugin_assets_reads_declared_css_and_config() {
        let dir = std::env::temp_dir().join(format!(
            "aura-plugin-assets-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("theme.css"), ":root { --ap-radius: 12px; }").unwrap();
        std::fs::write(dir.join("appearance.json"), r#"{"title":"外观增强","presets":[]}"#).unwrap();
        std::fs::write(dir.join("bad.css"), "body { background: url(x.png); }").unwrap();

        let mut m = manifest();
        m.styles = vec!["theme.css".into()];
        m.appearance = Some("appearance.json".into());
        let loaded = load_plugin_assets(&dir, &m).unwrap();
        assert_eq!(loaded.style_sheets.len(), 1);
        assert_eq!(loaded.style_sheets[0].path, "theme.css");
        assert!(loaded.style_sheets[0].css.contains("--ap-radius"));
        assert_eq!(
            loaded.appearance_config.as_ref().unwrap()["title"],
            "外观增强"
        );

        // 不安全 CSS 拒绝
        m.styles = vec!["bad.css".into()];
        assert!(load_plugin_assets(&dir, &m).unwrap_err().contains("不允许的写法"));

        // 路径越界拒绝（即使文件存在）
        m.styles = vec!["../etc/passwd.css".into()];
        assert!(load_plugin_assets(&dir, &m).is_err());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn tools_require_permissions_and_known_handlers() {
        let mut m = manifest();
        m.tools = vec![PluginToolDef {
            name: "office_batch_summary".into(),
            label: "批量文档摘要".into(),
            description: "对多个文档批量提取摘要".into(),
            handler: "office.batch_summary".into(),
            kind: "read".into(),
            example: "{paths: [...]}".into(),
            requires_approval: None,
            max_consecutive: None,
        }];
        let err = validate_manifest(&m).unwrap_err();
        assert!(err.contains("tools:register"), "{err}");
        m.permissions.push("tools:register".into());
        validate_manifest(&m).unwrap();

        // 写类工具还需 workspace:write
        m.tools.push(PluginToolDef {
            name: "office_compose_report".into(),
            label: "生成报告".into(),
            description: "生成周报".into(),
            handler: "office.compose_report".into(),
            kind: "write".into(),
            example: String::new(),
            requires_approval: None,
            max_consecutive: None,
        });
        let err = validate_manifest(&m).unwrap_err();
        assert!(err.contains("workspace:write"), "{err}");
        m.permissions.push("workspace:write".into());
        validate_manifest(&m).unwrap();

        // 内置工具名 / 重复 / 未知处理器 / kind 不匹配都拒绝
        let base = m.tools[0].clone();
        let mut bad = m.clone();
        bad.tools[0].name = "write_file".into();
        assert!(validate_manifest(&bad).unwrap_err().contains("冲突"));
        let mut bad = m.clone();
        bad.tools[1].name = base.name.clone();
        assert!(validate_manifest(&bad).unwrap_err().contains("重复"));
        let mut bad = m.clone();
        bad.tools[0].handler = "office.unknown".into();
        assert!(validate_manifest(&bad).unwrap_err().contains("未知处理器"));
        let mut bad = m.clone();
        bad.tools[0].kind = "write".into();
        assert!(validate_manifest(&bad).unwrap_err().contains("要求 read"));
    }

    #[test]
    fn settings_panel_schema_and_resources_validated() {
        let mut m = manifest();
        m.settings = vec![PluginSetting {
            id: "settings".into(),
            label: "办公工具箱".into(),
            icon: Some("Briefcase".into()),
            order: Some(14),
            panel: Some("settings".into()),
        }];
        let err = validate_manifest(&m).unwrap_err();
        assert!(err.contains("settingsSchema"), "{err}");
        m.settings_schema = Some("settings.json".into());
        validate_manifest(&m).unwrap();
        m.settings_schema = Some("../evil.json".into());
        assert!(validate_manifest(&m).unwrap_err().contains("不合法"));

        m.settings_schema = None;
        m.settings = vec![];
        m.resources = vec!["templates/weekly-report.md".into()];
        validate_manifest(&m).unwrap();
        m.resources = vec!["templates/evil.exe".into()];
        assert!(validate_manifest(&m).unwrap_err().contains("仅支持"));
        m.resources = vec!["../secret.md".into()];
        assert!(validate_manifest(&m).unwrap_err().contains("不合法"));
    }
}
