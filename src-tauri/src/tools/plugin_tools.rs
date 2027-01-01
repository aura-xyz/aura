//! 插件原生工具运行时（v0.10.0 office-toolkit）。
//!
//! 插件在 `plugin.json` 的 `tools` 里声明工具名、说明、参数协议与宿主
//! 处理器能力；宿主在每次对话开始前按当前 DB 状态与 AppMode 重建动态表：
//! - 只注册**已启用且清单有效**的插件声明的工具；
//! - 只注册插件 `modes` 包含当前 AppMode 的工具（Work-only 插件在 Code 下
//!   根本不存在，模型看不到也调不动）；
//! - 工具执行统一走 `tools::execute` → 参数校验 → 模式/技能闸门 → 审批闸门
//!   → 处理器 → 结果裁剪，与内置工具同一条链路；
//! - 禁用 / 卸载 / 重载插件后命令层立刻 `clear_all()`，下一轮重建。
//!
//! 动态工具与 MCP 一样以 `&'static ToolSpec` 挂进注册表，让 prompt 生成、
//! 原生 tools 数组与查找逻辑零改动复用。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use rusqlite::Connection;
use serde_json::Value;

use crate::agent::mode::AppMode;
use crate::plugins::store::runtime_plugins;
use crate::plugins::manifest::PluginToolDef;

use super::office_toolkit;
use super::registry::{ToolKind, ToolSource, ToolSpec};
use super::scope::AccessScope;
use super::{display_path, ToolOutput};

#[derive(Clone)]
pub struct PluginToolEntry {
    pub plugin_id: String,
    pub name: String,
    pub label: String,
    pub handler: String,
    pub kind: ToolKind,
    pub modes: Vec<String>,
    pub requires_approval: bool,
    pub settings: Value,
    pub resources: HashMap<String, String>,
    pub spec: &'static ToolSpec,
}

fn table() -> &'static Mutex<HashMap<String, PluginToolEntry>> {
    static TABLE: OnceLock<Mutex<HashMap<String, PluginToolEntry>>> = OnceLock::new();
    TABLE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn leak_str(s: String) -> &'static str {
    Box::leak(s.into_boxed_str())
}

fn placeholder_run(_: &AccessScope, _: &Value) -> Result<ToolOutput, String> {
    Err("插件工具应走插件工具分发".to_string())
}

fn placeholder_label(_: &Value) -> String {
    "插件工具".to_string()
}

fn build_spec(def: &PluginToolDef, kind: ToolKind, modes: &[String]) -> &'static ToolSpec {
    let schema = office_toolkit::schema_for(def.handler.trim())
        .unwrap_or_else(|| serde_json::json!({"type": "object", "properties": {}}));
    let example = if def.example.trim().is_empty() {
        String::new()
    } else {
        def.example.trim().to_string()
    };
    let desc = leak_str(def.description.trim().to_string());
    let example_leaked = leak_str(example);
    let name = leak_str(def.name.trim().to_string());
    let plugin = modes
        .first()
        .map(|_| String::new())
        .unwrap_or_default();
    let _ = plugin;
    Box::leak(Box::new(ToolSpec {
        name,
        kind,
        source: ToolSource::Plugin {
            plugin: String::new(),
        },
        input_schema: Some(schema.to_string()),
        desc,
        example: example_leaked,
        run: placeholder_run,
        label: placeholder_label,
        max_consecutive: def.max_consecutive.unwrap_or(if kind == ToolKind::Write { 3 } else { 4 }),
    }))
}

/// 按 DB 里的已启用插件与当前应用模式重建动态工具表。
/// 返回本轮注册的工具数量。
pub fn sync_from_db(db: &Connection, app_mode: AppMode) -> usize {
    let runtimes = runtime_plugins(db);
    let mut next: HashMap<String, PluginToolEntry> = HashMap::new();
    for rt in runtimes {
        let manifest = &rt.manifest;
        if !manifest.modes.iter().any(|m| m == app_mode.as_str()) {
            continue;
        }
        let settings = crate::plugins::read_plugin_settings(db, &rt.manifest.id);
        let resources: HashMap<String, String> = rt
            .resources
            .iter()
            .map(|r| (r.path.replace('\\', "/"), r.content.clone()))
            .collect();
        for def in &manifest.tools {
            let name = def.name.trim().to_string();
            if next.contains_key(&name) || super::registry::is_builtin_name(&name) {
                continue;
            }
            let Some(handler_kind) = crate::plugins::manifest::tool_handler_kind(def.handler.trim())
            else {
                continue;
            };
            let kind = if handler_kind == "write" {
                ToolKind::Write
            } else {
                ToolKind::Read
            };
            let spec = build_spec(def, kind, &manifest.modes);
            // 插件 id 写进 spec.source（工具来源分组展示用）
            let spec = leak_plugin_source(spec, &rt.manifest.id);
            let requires_approval = def.requires_approval.unwrap_or(kind == ToolKind::Write);
            let entry = PluginToolEntry {
                plugin_id: rt.manifest.id.clone(),
                name: name.clone(),
                label: def.label.trim().to_string(),
                handler: def.handler.trim().to_string(),
                kind,
                modes: manifest.modes.clone(),
                requires_approval,
                settings: settings.clone(),
                resources: resources.clone(),
                spec,
            };
            next.insert(name, entry);
        }
    }
    let count = next.len();
    if let Ok(mut t) = table().lock() {
        *t = next;
    }
    count
}

/// 把 spec.source 换成带插件 id 的来源（分组/文案展示）。
fn leak_plugin_source(spec: &'static ToolSpec, plugin_id: &str) -> &'static ToolSpec {
    if matches!(spec.source, ToolSource::Plugin { .. }) {
        // 首次构建时 source 是占位；替换为含真实插件 id 的新 spec
        Box::leak(Box::new(ToolSpec {
            name: spec.name,
            kind: spec.kind,
            source: ToolSource::Plugin {
                plugin: plugin_id.to_string(),
            },
            input_schema: spec.input_schema.clone(),
            desc: spec.desc,
            example: spec.example,
            run: spec.run,
            label: spec.label,
            max_consecutive: spec.max_consecutive,
        }))
    } else {
        spec
    }
}

/// 清空全部插件工具（禁用 / 卸载 / 重载插件后立即生效）。
pub fn clear_all() {
    if let Ok(mut t) = table().lock() {
        t.clear();
    }
}

pub fn find_entry(name: &str) -> Option<PluginToolEntry> {
    table().lock().ok().and_then(|t| t.get(name).cloned())
}

pub fn find_spec(name: &str) -> Option<&'static ToolSpec> {
    table()
        .lock()
        .ok()
        .and_then(|t| t.get(name).map(|e| e.spec))
}

pub fn is_registered(name: &str) -> bool {
    table()
        .lock()
        .ok()
        .and_then(|t| t.contains_key(name).then_some(()))
        .is_some()
}

/// 当前动态表里的全部 spec（稳定排序：插件 id + 工具名）。
pub fn specs() -> Vec<&'static ToolSpec> {
    let Ok(t) = table().lock() else {
        return Vec::new();
    };
    let mut entries: Vec<&PluginToolEntry> = t.values().collect();
    entries.sort_by(|a, b| a.plugin_id.cmp(&b.plugin_id).then(a.name.cmp(&b.name)));
    entries.into_iter().map(|e| e.spec).collect()
}

pub fn names() -> Vec<&'static str> {
    specs().into_iter().map(|s| s.name).collect()
}

/// 工具动作文案：按参数给出简短摘要。
pub fn label_for(name: &str, args: &Value) -> Option<String> {
    let entry = find_entry(name)?;
    let base = entry.label.clone();
    if let Some(paths) = args.get("paths").and_then(Value::as_array) {
        if !paths.is_empty() {
            return Some(format!("{base}（{} 个文件）", paths.len()));
        }
    }
    if let Some(paths) = args.get("source_paths").and_then(Value::as_array) {
        if !paths.is_empty() {
            return Some(format!("{base}（{} 个参考文档）", paths.len()));
        }
    }
    if let Some(dir) = args.get("dir").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        return Some(format!("{base}（{}）", display_path(dir)));
    }
    if let Some(tpl) = args.get("template").and_then(Value::as_str) {
        let zh = if tpl == "meeting" { "会议纪要" } else { "周报" };
        return Some(format!("{base}（{zh}）"));
    }
    Some(base)
}

/// 执行插件工具（由 `tools::execute` 在 spawn_blocking 中调用）。
pub fn run_entry(
    entry: &PluginToolEntry,
    scope: &AccessScope,
    args: &Value,
) -> Result<ToolOutput, String> {
    let label = label_for(&entry.name, args).unwrap_or_else(|| entry.name.clone());
    office_toolkit::run(
        &entry.handler,
        scope,
        args,
        &entry.settings,
        &entry.resources,
        &label,
    )
}

#[cfg(test)]
static SYNC_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 测试之间共享同一张全局动态表：需要隔离的测试统一拿这把锁。
#[cfg(test)]
pub fn test_lock() -> std::sync::MutexGuard<'static, ()> {
    SYNC_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::scope::testutil::scope as test_scope;
    use serde_json::json;
    use std::io::Write;
    use std::path::Path;

    fn lock_tests() -> std::sync::MutexGuard<'static, ()> {
        test_lock()
    }

    fn temp_base(case: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "aura-plugin-tools-{}-{}",
            std::process::id(),
            case
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_plugin(dir: &Path, modes: &[&str]) -> std::path::PathBuf {
        let plugin_dir = dir.join("office-toolkit");
        std::fs::create_dir_all(plugin_dir.join("templates")).unwrap();
        let manifest = json!({
            "id": "office-toolkit",
            "name": "办公工具箱",
            "version": "1.0.0",
            "description": "批量文档与周报",
            "minAppVersion": "0.9.0",
            "modes": modes,
            "permissions": ["tools:register", "workspace:write"],
            "commands": [],
            "settings": [{
                "id": "settings", "label": "办公工具箱", "icon": "Briefcase",
                "order": 14, "panel": "settings"
            }],
            "settingsSchema": "settings.json",
            "resources": ["templates/weekly-report.md"],
            "tools": [
                {
                    "name": "office_batch_summary",
                    "label": "批量文档摘要",
                    "description": "对多个文档批量提取摘要",
                    "handler": "office.batch_summary",
                    "kind": "read",
                    "example": "{\"paths\": [\"/a.md\"]}"
                },
                {
                    "name": "office_compose_report",
                    "label": "生成周报",
                    "description": "生成周报并写入产物",
                    "handler": "office.compose_report",
                    "kind": "write",
                    "example": "{\"template\": \"weekly\", \"notes\": \"...\"}"
                }
            ],
            "entry": "office-toolkit"
        });
        std::fs::write(plugin_dir.join("plugin.json"), manifest.to_string()).unwrap();
        std::fs::write(plugin_dir.join("settings.json"), r#"{"title":"办公工具箱","sections":[]}"#).unwrap();
        std::fs::write(
            plugin_dir.join("templates/weekly-report.md"),
            "# {{title}}\n\n{{overview}}\n",
        )
        .unwrap();
        plugin_dir
    }

    fn temp_ws(case: &str) -> std::path::PathBuf {
        let ws = std::env::temp_dir().join(format!(
            "aura-plugin-tools-ws-{}-{}",
            std::process::id(),
            case
        ));
        let _ = std::fs::remove_dir_all(&ws);
        std::fs::create_dir_all(&ws).unwrap();
        ws
    }

    #[test]
    fn work_mode_registers_tools_and_code_mode_hides_them() {
        let _guard = lock_tests();
        let base = temp_base("modes");
        let plugin_dir = write_plugin(&base, &["work"]);
        let db = crate::db::open(&base.join("t.db")).unwrap();
        crate::db::upsert_plugin_row(
            &db,
            "office-toolkit",
            "办公工具箱",
            "1.0.0",
            &plugin_dir.to_string_lossy(),
            "dev",
            true,
        )
        .unwrap();

        // Work：工具注册并出现在 Work 允许列表
        let n = sync_from_db(&db, AppMode::Work);
        assert_eq!(n, 2);
        assert!(is_registered("office_batch_summary"));
        assert_eq!(find_spec("office_batch_summary").unwrap().kind, ToolKind::Read);
        assert_eq!(find_spec("office_compose_report").unwrap().kind, ToolKind::Write);
        assert!(find_spec("office_compose_report").unwrap().source.group_title().contains("office-toolkit"));
        let work_allowed =
            crate::agent::mode::allowed_tool_names(crate::agent::mode::Mode::Build, AppMode::Work);
        assert!(work_allowed.contains(&"office_batch_summary"), "{work_allowed:?}");
        assert!(work_allowed.contains(&"office_compose_report"), "{work_allowed:?}");
        // 不得越权引入 run_script
        assert!(!work_allowed.contains(&"run_script"));

        // Code：Work-only 插件不注册，allowed 列表与 prompt 都看不到
        assert_eq!(sync_from_db(&db, AppMode::Code), 0);
        assert!(!is_registered("office_batch_summary"));
        assert!(!crate::tools::registry::names().contains(&"office_batch_summary"));
        let code_allowed = crate::agent::mode::allowed_tool_names(
            crate::agent::mode::Mode::Build,
            AppMode::Code,
        );
        assert!(!code_allowed.contains(&"office_batch_summary"));

        // 禁用后即使 Work 也不再注册
        crate::db::set_plugin_enabled_row(&db, "office-toolkit", false).unwrap();
        assert_eq!(sync_from_db(&db, AppMode::Work), 0);
        clear_all();
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn plugin_tool_executes_batch_summary_and_approval_write_tool() {
        let _guard = lock_tests();
        let base = temp_base("exec");
        let plugin_dir = write_plugin(&base, &["work"]);
        let db = crate::db::open(&base.join("t.db")).unwrap();
        crate::db::upsert_plugin_row(
            &db,
            "office-toolkit",
            "办公工具箱",
            "1.0.0",
            &plugin_dir.to_string_lossy(),
            "dev",
            true,
        )
        .unwrap();
        // 写入插件设置：纯文本格式、自动写入产物目录
        crate::plugins::write_plugin_settings_for_test(
            &db,
            "office-toolkit",
            &json!({"format": "markdown", "autoWrite": true, "outputDir": "outputs", "batchLimit": 2}),
        );
        sync_from_db(&db, AppMode::Work);

        let ws = temp_ws("exec");
        std::fs::write(ws.join("a.md"), "# 周报\n本周完成登录模块。").unwrap();
        let scope = test_scope(ws.clone());

        // 读类工具：批量摘要
        let entry = find_entry("office_batch_summary").unwrap();
        let out = run_entry(&entry, &scope, &json!({"paths": ["a.md"]})).unwrap();
        assert!(out.result.contains("本周完成登录模块"), "{}", out.result);
        // 动作文案
        assert_eq!(
            label_for("office_batch_summary", &json!({"paths": ["a.md", "b.md"]})).unwrap(),
            "批量文档摘要（2 个文件）"
        );

        // 写类工具：生成周报并写入工作区 outputs，文档产物扫描可发现
        let entry = find_entry("office_compose_report").unwrap();
        assert!(entry.requires_approval);
        let out = run_entry(
            &entry,
            &scope,
            &json!({"template": "weekly", "title": "第 1 周", "notes": "推进发布评审"}),
        )
        .unwrap();
        assert!(out.result.contains("已生成周报并写入工作区产物：/outputs/"), "{}", out.result);
        let docs = crate::workbench::list_documents_blocking(ws.clone(), vec![], 50).unwrap();
        assert!(
            docs.iter().any(|d| d.name.ends_with(".md") && d.path.starts_with("/outputs/")),
            "{docs:?}"
        );

        // 工具调用参数走统一 schema 校验
        let schema = crate::tools::registry::input_schema_for("office_batch_summary").unwrap();
        assert!(schema["properties"]["paths"].is_object());
        let err = crate::tools::args::check_tool_args(
            "office_batch_summary",
            json!({"paths": "not-an-array"}),
        )
        .unwrap_err();
        assert!(!err.is_empty());
        // 缺少 paths 与 dir 时处理器返回可读错误
        let err = run_entry(&entry, &scope, &json!({})).unwrap_err();
        assert!(err.contains("缺少参数") || err.contains("dir"), "{err}");

        clear_all();
        drop(db);
        std::fs::remove_dir_all(&base).ok();
        std::fs::remove_dir_all(&ws).ok();
    }

    /// 通过统一 `tools::execute` 链路执行插件工具（参数校验/分发/工作区产物）
    #[tokio::test]
    async fn plugin_tool_runs_through_unified_execute_pipeline() {
        let _guard = lock_tests();
        let base = temp_base("pipeline");
        let plugin_dir = write_plugin(&base, &["work"]);
        let db = crate::db::open(&base.join("t.db")).unwrap();
        crate::db::upsert_plugin_row(
            &db,
            "office-toolkit",
            "办公工具箱",
            "1.0.0",
            &plugin_dir.to_string_lossy(),
            "dev",
            true,
        )
        .unwrap();
        sync_from_db(&db, AppMode::Work);

        let ws = temp_ws("pipeline");
        std::fs::write(ws.join("a.md"), "本周进展：完成批量摘要工具。").unwrap();
        let scope = test_scope(ws.clone());
        let out = crate::tools::execute(
            scope,
            "office_batch_summary".to_string(),
            json!({"paths": ["a.md"]}),
        )
        .await
        .unwrap();
        assert!(out.label.contains("批量文档摘要（1 个文件）"), "{}", out.label);
        assert!(out.result.contains("本周进展"), "{}", out.result);

        // 参数类型错误走统一 schema 校验并返回可读错误
        let err = crate::tools::execute(
            test_scope(ws.clone()),
            "office_batch_summary".to_string(),
            json!({"paths": "oops"}),
        )
        .await
        .unwrap_err();
        assert!(!err.label.is_empty());
        assert!(!err.error.is_empty());

        clear_all();
        drop(db);
        std::fs::remove_dir_all(&base).ok();
        std::fs::remove_dir_all(&ws).ok();
    }
}
