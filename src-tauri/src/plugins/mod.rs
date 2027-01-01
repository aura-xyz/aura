//! 插件系统核心（v0.10.0）：清单、扫描、市场与 Tauri 命令。
//!
//! 设计要点：
//! - 插件实体在磁盘，SQLite 只存元信息与启停；`get_plugin_runtime` 只返回
//!   **已启用且清单有效**的插件，前端据此即时注册/撤销侧栏、设置与命令入口。
//! - 插件页面的渲染器随主包内置（本轮不做 JS 沙箱执行），但入口完全由已安装
//!   插件的 `plugin.json` 声明；没装对应插件时入口不存在。
//! - 安装/卸载/更新先 `inspect_plugin` 给出权限与审查报告，用户确认后再
//!   `install_plugin(accept_risky)`；后端按 id 重新解析清单，不信任前端地址。

pub mod manifest;
pub mod market;
pub mod store;

use std::collections::HashMap;

use rusqlite::Connection;
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};

use crate::commands::AppState;
use crate::providers::github::{normalize_repo, repo_label, RegistrySource};

use market::{
    InstalledInfo, PluginInspection, PluginInstallSummary, PluginMarketList, PluginSourceView,
    PluginUpdateReport,
};
use store::{PluginRuntime, PluginView};

fn lock_err<T>(_: T) -> String {
    "内部状态锁损坏".to_string()
}

/// 插件设置（通用设置面板 schema 表单）在 settings 表的键前缀。
pub const SETTINGS_KEY_PREFIX: &str = "plugin_settings.";
/// 单个插件设置的序列化大小上限。
pub const MAX_PLUGIN_SETTINGS_BYTES: usize = 64 * 1024;

pub fn settings_key(id: &str) -> String {
    format!("{SETTINGS_KEY_PREFIX}{id}")
}

/// 读取插件设置；未保存过或内容损坏返回空对象（前端按 schema 默认值补齐）。
pub fn read_plugin_settings(db: &Connection, id: &str) -> Value {
    let raw = crate::db::get_setting(db, &settings_key(id))
        .ok()
        .flatten()
        .unwrap_or_default();
    serde_json::from_str::<Value>(&raw)
        .ok()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| Value::Object(Default::default()))
}

fn validate_settings_value(value: &Value) -> Result<String, String> {
    if !value.is_object() {
        return Err("插件设置必须是 JSON 对象".into());
    }
    let raw = serde_json::to_string(value).map_err(|e| format!("插件设置序列化失败：{e}"))?;
    if raw.len() > MAX_PLUGIN_SETTINGS_BYTES {
        return Err(format!(
            "插件设置过大（{} KB，上限 {} KB）",
            raw.len() / 1024,
            MAX_PLUGIN_SETTINGS_BYTES / 1024
        ));
    }
    Ok(raw)
}

/// 通用设置面板读取：返回已保存的增量设置（未保存返回 `{}`）。
#[tauri::command]
pub fn get_plugin_settings(state: State<'_, AppState>, plugin_id: String) -> Result<Value, String> {
    let id = plugin_id.trim();
    if !manifest::valid_plugin_id(id) {
        return Err(format!("插件 id 不合法：{plugin_id}"));
    }
    let db = state.db.lock().map_err(lock_err)?;
    Ok(read_plugin_settings(&db, id))
}

/// 通用设置面板保存：只允许已安装插件写入，限制为 JSON 对象且 ≤64KB。
#[tauri::command]
pub fn set_plugin_settings(
    state: State<'_, AppState>,
    plugin_id: String,
    settings: Value,
) -> Result<(), String> {
    let id = plugin_id.trim();
    if !manifest::valid_plugin_id(id) {
        return Err(format!("插件 id 不合法：{plugin_id}"));
    }
    let raw = validate_settings_value(&settings)?;
    let db = state.db.lock().map_err(lock_err)?;
    if crate::db::load_plugin_row(&db, id)
        .map_err(|e| e.to_string())?
        .is_none()
    {
        return Err(format!("插件 {id} 未安装，无法保存设置"));
    }
    crate::db::set_setting(&db, &settings_key(id), &raw).map_err(|e| e.to_string())
}

#[cfg(test)]
pub fn write_plugin_settings_for_test(db: &Connection, id: &str, value: &Value) {
    let raw = serde_json::to_string(value).unwrap();
    crate::db::set_setting(db, &settings_key(id), &raw).unwrap();
}

/// 官方源 + 用户自定义源，官方永远排第一（合并去重依赖该顺序）。
pub fn collect_sources(db: &Connection) -> Vec<(RegistrySource, bool)> {
    let official = market::official_source();
    let mut out = vec![(official.clone(), true)];
    for row in crate::db::load_plugin_sources(db).unwrap_or_default() {
        if row.url == official.url {
            continue; // 用户把官方仓库又加了一遍：忽略，避免重复请求
        }
        out.push((
            RegistrySource {
                name: row.name,
                url: row.url,
            },
            false,
        ));
    }
    out
}

/// 已安装插件的 DB 快照（id → 版本/启用），给市场列表标注用。
fn installed_map(db: &Connection) -> HashMap<String, InstalledInfo> {
    crate::db::load_plugin_rows(db)
        .unwrap_or_default()
        .into_iter()
        .map(|r| {
            (
                r.id,
                InstalledInfo {
                    version: r.version,
                    enabled: r.enabled,
                },
            )
        })
        .collect()
}

/// 本地开发插件候选的界面投影。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevPluginView {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub modes: Vec<String>,
    pub permissions: Vec<String>,
    pub path: String,
    pub installed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginList {
    pub installed: Vec<PluginView>,
    pub dev: Vec<DevPluginView>,
    pub dev_dir: String,
    pub dev_build: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDevDirView {
    /// 当前生效的开发目录（未设置时为默认路径）
    pub path: String,
    pub default_path: String,
    pub dev_build: bool,
}

fn dev_dir_view(db: &Connection) -> PluginDevDirView {
    let cur = store::dev_dir(db)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    let def = store::default_dev_dir()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    PluginDevDirView {
        path: cur,
        default_path: def,
        dev_build: cfg!(debug_assertions),
    }
}

/// 已启用插件的运行时描述。前端据此注册侧栏入口、设置分区与命令面板项。
#[tauri::command]
pub fn get_plugin_runtime(state: State<'_, AppState>) -> Result<Vec<PluginRuntime>, String> {
    let db = state.db.lock().map_err(lock_err)?;
    Ok(store::runtime_plugins(&db))
}

/// 已安装插件 + 本地开发候选（设置→插件与插件市场页用）。
#[tauri::command]
pub fn list_plugins(state: State<'_, AppState>) -> Result<PluginList, String> {
    let db = state.db.lock().map_err(lock_err)?;
    let installed = store::installed_views(&db);
    let (scanned, _errors) = store::dev_plugins(&db);
    let dev_ids: Vec<String> = crate::db::load_plugin_rows(&db)
        .unwrap_or_default()
        .into_iter()
        .filter(|r| r.source == market::DEV_SOURCE)
        .map(|r| r.id)
        .collect();
    let dev = scanned
        .into_iter()
        .map(|sp| DevPluginView {
            installed: dev_ids.contains(&sp.manifest.id),
            path: sp.dir.to_string_lossy().replace('\\', "/"),
            id: sp.manifest.id.clone(),
            name: sp.manifest.name.clone(),
            version: sp.manifest.version.clone(),
            description: sp.manifest.description.clone(),
            modes: sp.manifest.modes.clone(),
            permissions: sp.manifest.permissions.clone(),
        })
        .collect();
    Ok(PluginList {
        installed,
        dev,
        dev_dir: store::dev_dir(&db)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default(),
        dev_build: cfg!(debug_assertions),
    })
}

/// 聚合官方源、外部源与本地开发目录的插件清单。
#[tauri::command]
pub async fn list_plugin_market(
    state: State<'_, AppState>,
    provider_id: Option<String>,
    query: Option<String>,
) -> Result<PluginMarketList, String> {
    let (sources, installed, dev_scanned, dev_errors) = {
        let db = state.db.lock().map_err(lock_err)?;
        let sources = collect_sources(&db);
        let installed = installed_map(&db);
        let (dev_scanned, dev_errors) = store::dev_plugins(&db);
        (sources, installed, dev_scanned, dev_errors)
    };
    Ok(market::list_market(
        &sources,
        dev_scanned,
        dev_errors,
        &installed,
        provider_id.as_deref(),
        query.as_deref(),
    )
    .await)
}

/// 下载并审查一个插件（不写入任何东西）。`id` 按当前源重新解析，不接受前端地址。
#[tauri::command]
pub async fn inspect_plugin(
    state: State<'_, AppState>,
    id: String,
) -> Result<PluginInspection, String> {
    let (sources, installed, dev_scanned) = {
        let db = state.db.lock().map_err(lock_err)?;
        let installed = crate::db::load_plugin_row(&db, &id)
            .ok()
            .flatten()
            .map(|r| InstalledInfo {
                version: r.version,
                enabled: r.enabled,
            });
        (collect_sources(&db), installed, store::dev_plugins(&db).0)
    };
    let root = store::market_root().ok_or_else(|| "插件目录未初始化，请重启应用".to_string())?;
    let entry = market::resolve_entry(&sources, dev_scanned, &id).await?;
    market::inspect_entry(&root, &entry, installed.as_ref()).await
}

/// 安装/更新插件。`accept_risky` 只是用户确认位，不能跳过审查。
///
/// 过程通过 `plugin:progress` 事件推送阶段（下载/校验/解压/审查/写入/完成）。
#[tauri::command]
pub async fn install_plugin(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    accept_risky: bool,
    update: bool,
) -> Result<PluginInstallSummary, String> {
    let (sources, installed, dev_scanned) = {
        let db = state.db.lock().map_err(lock_err)?;
        let installed = crate::db::load_plugin_row(&db, &id)
            .ok()
            .flatten()
            .is_some();
        (collect_sources(&db), installed, store::dev_plugins(&db).0)
    };
    let root = store::market_root().ok_or_else(|| "插件目录未初始化，请重启应用".to_string())?;
    let entry = market::resolve_entry(&sources, dev_scanned, &id).await?;

    let emit_id = id.clone();
    let emit_app = app.clone();
    let progress = move |stage: &str, message: &str| {
        let _ = emit_app.emit(
            "plugin:progress",
            serde_json::json!({ "id": emit_id, "stage": stage, "message": message }),
        );
    };

    let installed_plugin = market::install_entry(
        &root,
        &entry,
        accept_risky,
        installed,
        update,
        &progress,
    )
    .await?;

    {
        let db = state.db.lock().map_err(lock_err)?;
        crate::db::upsert_plugin_row(
            &db,
            &installed_plugin.manifest.id,
            &installed_plugin.manifest.name,
            &installed_plugin.manifest.version,
            &installed_plugin.path.to_string_lossy(),
            &installed_plugin.source,
            true,
        )
        .map_err(|e| format!("保存插件信息失败：{e}"))?;
    }
    // 安全事件在释放 DB 锁之后记（sink 内部会再锁一次 DB）
    let reason = if installed_plugin.summary.updated {
        format!(
            "更新插件（{} {}）",
            installed_plugin.manifest.name, installed_plugin.manifest.version
        )
    } else {
        format!(
            "安装插件（{} {}）",
            installed_plugin.manifest.name, installed_plugin.manifest.version
        )
    };
    // 新装/更新后清空动态工具表，下一轮对话按新清单重建
    crate::tools::plugin_tools::clear_all();
    crate::security::log_simple(
        crate::security::Kind::PluginChange,
        "",
        &installed_plugin.manifest.id,
        &reason,
        if installed_plugin.summary.updated {
            "plugin_update"
        } else {
            "plugin_install"
        },
    );
    Ok(installed_plugin.summary)
}

/// 卸载插件：删除受管目录与登记行；本地开发插件只删登记行，不动开发目录。
#[tauri::command]
pub fn uninstall_plugin(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let root = store::market_root().ok_or_else(|| "插件目录未初始化，请重启应用".to_string())?;
    let removed = {
        let db = state.db.lock().map_err(lock_err)?;
        let Some(row) = crate::db::load_plugin_row(&db, &id).map_err(|e| e.to_string())? else {
            return Err(format!("插件 {id} 未安装"));
        };
        market::remove_installed_dir(&row.source, &row.path, &root)?;
        crate::db::remove_plugin_row(&db, &id).map_err(|e| e.to_string())?;
        // 卸载清理：插件设置随卸载移除；禁用则保留（重新启用可恢复）
        crate::db::delete_setting(&db, &settings_key(&id)).map_err(|e| e.to_string())?;
        row
    };
    crate::tools::plugin_tools::clear_all();
    crate::security::log_simple(
        crate::security::Kind::PluginChange,
        "",
        &removed.id,
        &format!("卸载插件（{}）", removed.name),
        "plugin_uninstall",
    );
    Ok(())
}

/// 启用/禁用插件。禁用后 `get_plugin_runtime` 不再返回它，前端立即撤掉入口。
#[tauri::command]
pub fn set_plugin_enabled(
    state: State<'_, AppState>,
    id: String,
    enabled: bool,
) -> Result<(), String> {
    let db = state.db.lock().map_err(lock_err)?;
    let updated = crate::db::set_plugin_enabled_row(&db, &id, enabled).map_err(|e| e.to_string())?;
    if !updated {
        return Err(format!("插件 {id} 未安装"));
    }
    // 禁用/启用立即失效旧的动态工具表，下一轮对话重建
    crate::tools::plugin_tools::clear_all();
    Ok(())
}

/// 重新读盘：刷新已安装插件的名称/版本快照，清掉目录或清单已失效的行。
#[tauri::command]
pub fn reload_plugins(state: State<'_, AppState>) -> Result<usize, String> {
    let db = state.db.lock().map_err(lock_err)?;
    let rows = crate::db::load_plugin_rows(&db).map_err(|e| e.to_string())?;
    let mut loaded = 0usize;
    for row in rows {
        match manifest::read_manifest(std::path::Path::new(&row.path)) {
            Ok(m) if m.id == row.id => {
                crate::db::upsert_plugin_row(
                    &db, &m.id, &m.name, &m.version, &row.path, &row.source, row.enabled,
                )
                .map_err(|e| e.to_string())?;
                loaded += 1;
            }
            // 目录缺失/清单损坏/id 对不上：清掉行，不让失效入口残留
            _ => {
                let _ = crate::db::remove_plugin_row(&db, &row.id);
            }
        }
    }
    crate::tools::plugin_tools::clear_all();
    Ok(loaded)
}

/// 检查每个已安装插件的更新：当前版本 vs 最新版本 + 更新日志。
#[tauri::command]
pub async fn check_plugin_updates(
    state: State<'_, AppState>,
) -> Result<PluginUpdateReport, String> {
    let (sources, installed, dev_scanned) = {
        let db = state.db.lock().map_err(lock_err)?;
        let mut list = Vec::new();
        for row in crate::db::load_plugin_rows(&db).unwrap_or_default() {
            let version = manifest::read_manifest(std::path::Path::new(&row.path))
                .map(|m| m.version)
                .unwrap_or_else(|_| row.version.clone());
            list.push((row.id, row.name, version, row.source));
        }
        (collect_sources(&db), list, store::dev_plugins(&db).0)
    };
    let (registry, errors) = market::fetch_all_sources(&sources).await;
    let dev: Vec<market::MarketEntry> =
        dev_scanned.into_iter().map(market::entry_from_dev).collect();
    let merged = market::merge_entries(registry, dev);
    Ok(market::build_update_report(&installed, &merged, errors))
}

/// 列出全部插件源（官方 + 自定义）。
#[tauri::command]
pub fn list_plugin_sources(state: State<'_, AppState>) -> Result<Vec<PluginSourceView>, String> {
    let db = state.db.lock().map_err(lock_err)?;
    Ok(market::source_views(&collect_sources(&db)))
}

/// 添加自定义插件源（只接受 GitHub 仓库地址，归一化为 raw 基址）。
#[tauri::command]
pub fn add_plugin_source(
    state: State<'_, AppState>,
    url: String,
) -> Result<Vec<PluginSourceView>, String> {
    let normalized = normalize_repo(&url)?;
    let official = market::official_source();
    if normalized == official.url {
        return Err("这就是官方源，无需重复添加".into());
    }
    let name = repo_label(&url)?;
    let db = state.db.lock().map_err(lock_err)?;
    crate::db::add_plugin_source(&db, &normalized, &name).map_err(|e| e.to_string())?;
    Ok(market::source_views(&collect_sources(&db)))
}

/// 删除自定义插件源（官方源不可删）。
#[tauri::command]
pub fn remove_plugin_source(
    state: State<'_, AppState>,
    url: String,
) -> Result<Vec<PluginSourceView>, String> {
    if url == market::official_source().url {
        return Err("官方源不可删除".into());
    }
    let db = state.db.lock().map_err(lock_err)?;
    crate::db::remove_plugin_source(&db, &url).map_err(|e| e.to_string())?;
    Ok(market::source_views(&collect_sources(&db)))
}

/// 读取本地开发插件目录（debug 构建生效）。
#[tauri::command]
pub fn get_plugin_dev_dir(state: State<'_, AppState>) -> Result<PluginDevDirView, String> {
    let db = state.db.lock().map_err(lock_err)?;
    Ok(dev_dir_view(&db))
}

/// 设置本地开发插件目录；传空串恢复默认。
#[tauri::command]
pub fn set_plugin_dev_dir(
    state: State<'_, AppState>,
    path: String,
) -> Result<PluginDevDirView, String> {
    let trimmed = path.trim().to_string();
    let db = state.db.lock().map_err(lock_err)?;
    crate::db::set_setting(&db, store::DEV_DIR_SETTING, &trimmed).map_err(|e| e.to_string())?;
    Ok(dev_dir_view(&db))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn write_plugin_dir(dir: &Path, version: &str) {
        std::fs::create_dir_all(dir).unwrap();
        let manifest = serde_json::json!({
            "id": "plugin-market",
            "name": "插件市场",
            "version": version,
            "description": "浏览、安装与更新 Aura 插件",
            "minAppVersion": "0.9.0",
            "modes": ["code", "work"],
            "permissions": ["plugin:install", "plugin:manage"],
            "commands": [{ "id": "open", "label": "打开插件市场", "action": "open-view" }],
            "settings": [],
            "entry": "plugin-market",
            "sidebar": { "label": "插件市场", "icon": "Store" }
        });
        std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
        std::fs::write(dir.join("README.md"), "插件市场说明文档").unwrap();
    }

    fn temp_base(tag: &str) -> std::path::PathBuf {
        let base = std::env::temp_dir().join(format!(
            "aura-plugin-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&base).unwrap();
        base
    }

    /// 本地开发插件的完整生命周期：审查 → 启用登记 → 运行时可见 → 禁用立即失效
    /// → 更新 → 卸载（保留开发目录、清掉登记行）。
    #[tokio::test]
    async fn dev_plugin_lifecycle_inspect_install_update_uninstall() {
        let base = temp_base("lifecycle");
        let dev_root = base.join("dev");
        let market_root = base.join("market");
        let plugin_dir = dev_root.join("plugin-market");
        write_plugin_dir(&plugin_dir, "1.0.0");

        let db = crate::db::open(&base.join("t.db")).unwrap();
        let (scanned, errors) = store::scan_dir(&dev_root, market::DEV_SOURCE);
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(scanned.len(), 1);
        let entry = market::entry_from_dev(scanned[0].clone());
        let noop = |_: &str, _: &str| {};

        let insp = market::inspect_entry(&market_root, &entry, None)
            .await
            .unwrap();
        assert!(insp.dev);
        assert_eq!(insp.version, "1.0.0");
        assert_eq!(insp.permissions, vec!["plugin:install", "plugin:manage"]);
        assert!(!insp.already_installed);

        let inst = market::install_entry(&market_root, &entry, false, false, false, &noop)
            .await
            .unwrap();
        assert_eq!(inst.source, market::DEV_SOURCE);
        assert_eq!(inst.path, plugin_dir);
        crate::db::upsert_plugin_row(
            &db,
            "plugin-market",
            "插件市场",
            &inst.manifest.version,
            &inst.path.to_string_lossy(),
            &inst.source,
            true,
        )
        .unwrap();

        // 启用后运行时暴露完整声明（侧栏/命令）
        let runtime = store::runtime_plugins(&db);
        assert_eq!(runtime.len(), 1);
        assert_eq!(runtime[0].manifest.entry, "plugin-market");
        assert_eq!(runtime[0].manifest.sidebar.as_ref().unwrap().label, "插件市场");
        assert_eq!(runtime[0].manifest.commands.len(), 1);

        // 禁用后立即从运行时消失（前端据此撤掉入口）
        assert!(crate::db::set_plugin_enabled_row(&db, "plugin-market", false).unwrap());
        assert!(store::runtime_plugins(&db).is_empty());
        crate::db::set_plugin_enabled_row(&db, "plugin-market", true).unwrap();

        // 修订本地版本：未带 update 必须拒绝，带 update 才覆盖登记
        write_plugin_dir(&plugin_dir, "1.1.0");
        let (scanned2, _) = store::scan_dir(&dev_root, market::DEV_SOURCE);
        let entry2 = market::entry_from_dev(scanned2[0].clone());
        let err = market::install_entry(&market_root, &entry2, false, true, false, &noop)
            .await
            .unwrap_err();
        assert!(err.contains("已安装"), "{err}");
        let inst2 = market::install_entry(&market_root, &entry2, false, true, true, &noop)
            .await
            .unwrap();
        assert!(inst2.summary.updated);
        assert_eq!(inst2.manifest.version, "1.1.0");
        crate::db::upsert_plugin_row(
            &db,
            "plugin-market",
            "插件市场",
            &inst2.manifest.version,
            &inst2.path.to_string_lossy(),
            &inst2.source,
            true,
        )
        .unwrap();

        // 更新检查：1.0.0 → 1.1.0 提示可更新
        let installed = vec![(
            "plugin-market".to_string(),
            "插件市场".to_string(),
            "1.0.0".to_string(),
            "dev".to_string(),
        )];
        let report = market::build_update_report(&installed, &[entry2], vec![]);
        assert!(report.items[0].update_available);
        assert_eq!(report.items[0].latest_version, "1.1.0");

        // 卸载 dev 插件：开发目录保留，登记行删除
        market::remove_installed_dir(
            market::DEV_SOURCE,
            &inst2.path.to_string_lossy(),
            &market_root,
        )
        .unwrap();
        assert!(plugin_dir.join("plugin.json").is_file());
        crate::db::remove_plugin_row(&db, "plugin-market").unwrap();
        assert!(store::runtime_plugins(&db).is_empty());
        assert!(store::installed_views(&db).is_empty());

        std::fs::remove_dir_all(&base).ok();
    }

    /// 官方源必须永远排第一；添加自定义源后仍如此，并拒绝重复添加官方仓库。
    #[tokio::test]
    async fn collect_sources_puts_official_first() {
        let base = temp_base("sources");
        let db = crate::db::open(&base.join("t.db")).unwrap();
        let sources = collect_sources(&db);
        assert_eq!(sources.len(), 1);
        assert!(sources[0].1, "只有官方源时它是 official");

        crate::db::add_plugin_source(
            &db,
            "https://raw.githubusercontent.com/team/plugins/HEAD/",
            "team",
        )
        .unwrap();
        let sources = collect_sources(&db);
        assert_eq!(sources.len(), 2);
        assert!(sources[0].1);
        assert_eq!(sources[0].0.name, market::OFFICIAL_NAME);
        assert!(!sources[1].1);
        assert_eq!(sources[1].0.url, "https://raw.githubusercontent.com/team/plugins/HEAD/");

        let views = market::source_views(&sources);
        assert!(!views[0].removable);
        assert_eq!(views[1].repo, "https://github.com/team/plugins");
        std::fs::remove_dir_all(&base).ok();
    }

    /// 插件设置读写与卸载清理：未保存返回空对象；保存对象可读回；删除后清空。
    #[test]
    fn plugin_settings_round_trip_and_cleanup() {
        let base = temp_base("settings");
        let db = crate::db::open(&base.join("t.db")).unwrap();
        assert_eq!(read_plugin_settings(&db, "office-toolkit"), serde_json::json!({}));

        let raw = validate_settings_value(&serde_json::json!({
            "format": "text",
            "batchLimit": 8,
            "autoWrite": false
        }))
        .unwrap();
        crate::db::set_setting(&db, &settings_key("office-toolkit"), &raw).unwrap();
        let loaded = read_plugin_settings(&db, "office-toolkit");
        assert_eq!(loaded["format"], "text");
        assert_eq!(loaded["batchLimit"], 8);
        assert_eq!(loaded["autoWrite"], false);

        // 非对象 / 过大设置拒绝
        assert!(validate_settings_value(&serde_json::json!(["x"])).is_err());
        let huge = serde_json::json!({ "blob": "x".repeat(70 * 1024) });
        assert!(validate_settings_value(&huge).unwrap_err().contains("过大"));

        // 卸载清理：删掉设置键后读回空对象
        crate::db::delete_setting(&db, &settings_key("office-toolkit")).unwrap();
        assert_eq!(read_plugin_settings(&db, "office-toolkit"), serde_json::json!({}));

        std::fs::remove_dir_all(&base).ok();
    }
}
