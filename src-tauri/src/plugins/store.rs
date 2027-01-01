//! 插件目录布局、本地开发目录直扫与界面投影（v0.10.0）。
//!
//! 磁盘是插件实体的事实来源：
//!
//! ```text
//! app_data_dir/plugins/market/<id>/   从市场/外部源下载安装
//! app_data_dir/plugins/local/<id>/    用户自建
//! <开发目录>/<id>/                    debug 构建直扫，不打包 zip
//! ```
//!
//! 本地开发预览只在 debug 构建生效：`plugin_dev_dir` 设置可覆盖，默认取
//! 仓库同级的 `aura-plugin-registry/plugins`。release 构建不读该设置，
//! 避免把开发机路径带进正式版。

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use rusqlite::Connection;

use super::manifest::{self, PluginManifest};

static ROOT: OnceLock<PathBuf> = OnceLock::new();

/// 设置页可覆盖的本地开发插件目录（仅 debug 构建生效）。
pub const DEV_DIR_SETTING: &str = "plugin_dev_dir";

/// 登记插件根目录（`app_data_dir/plugins`）。启动时调用一次。
pub fn set_root(root: PathBuf) {
    let _ = ROOT.set(root);
}

pub fn root() -> Option<PathBuf> {
    ROOT.get().cloned()
}

pub fn market_root() -> Option<PathBuf> {
    root().map(|r| r.join("market"))
}

/// 本地开发目录的默认位置：`<CARGO_MANIFEST_DIR>/../../aura-plugin-registry/plugins`。
///
/// 编译期常量路径，只在 debug 构建返回——release 里 `None`。
pub fn default_dev_dir() -> Option<PathBuf> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    Some(
        manifest_dir
            .parent()?
            .parent()?
            .join("aura-plugin-registry")
            .join("plugins"),
    )
}

/// 当前生效的本地开发目录：设置优先，其次默认路径；release 恒为 `None`。
pub fn dev_dir(conn: &Connection) -> Option<PathBuf> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let configured = crate::db::get_setting(conn, DEV_DIR_SETTING)
        .ok()
        .flatten()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    configured.or_else(default_dev_dir)
}

/// 磁盘上扫描到的一个插件目录。
#[derive(Debug, Clone)]
pub struct ScannedPlugin {
    pub manifest: PluginManifest,
    pub dir: PathBuf,
    pub source: String,
}

/// 扫描一个插件根目录的直接子目录（跳过隐藏目录），读取并校验 `plugin.json`。
///
/// 目录名必须与清单 id 一致——否则市场按 id 安装/更新会落到另一个目录，
/// 卸载也删不掉，留下一堆孤儿。校验失败的目录进 `errors` 而不是静默消失。
pub fn scan_dir(root: &Path, source: &str) -> (Vec<ScannedPlugin>, Vec<String>) {
    let mut found = Vec::new();
    let mut errors = Vec::new();
    let Ok(entries) = std::fs::read_dir(root) else {
        return (found, errors);
    };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    dirs.sort();
    for dir in dirs {
        let dirname = dir
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        match manifest::read_manifest(&dir) {
            Ok(m) => {
                if m.id != dirname {
                    errors.push(format!("{dirname}：插件 id（{}）与目录名不一致", m.id));
                    continue;
                }
                found.push(ScannedPlugin {
                    manifest: m,
                    dir,
                    source: source.to_string(),
                });
            }
            Err(e) => errors.push(format!("{dirname}：{e}")),
        }
    }
    (found, errors)
}

/// 已安装插件的界面投影。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginView {
    #[serde(flatten)]
    pub manifest: PluginManifest,
    pub source: String,
    pub path: String,
    pub enabled: bool,
    pub installed_at: i64,
    pub updated_at: i64,
    pub size: u64,
}

/// 启用插件暴露给前端的运行时描述（只含已启用且清单有效者）。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginRuntime {
    #[serde(flatten)]
    pub manifest: PluginManifest,
    pub source: String,
    /// 清单 styles 声明的 CSS 内容（已做安全检查），前端注入 <style>。
    #[serde(default)]
    pub style_sheets: Vec<manifest::PluginStyleSheet>,
    /// 清单 appearance 声明的配置 JSON（外观面板 schema）。
    #[serde(default)]
    pub appearance_config: Option<serde_json::Value>,
    /// 清单 settingsSchema 指向的通用设置表单 schema（已解析内容，避免与
    /// flattened 清单里的路径字段同名覆盖）。
    #[serde(default)]
    pub settings_schema_config: Option<serde_json::Value>,
    /// 插件包文本资源（模板等），只给后端工具处理器用，不下发前端。
    #[serde(skip)]
    pub resources: Vec<manifest::PluginResource>,
}

/// 已安装插件列表（磁盘重新读清单，读不出的行跳过）。
pub fn installed_views(conn: &Connection) -> Vec<PluginView> {
    let rows = crate::db::load_plugin_rows(conn).unwrap_or_default();
    rows.into_iter()
        .filter_map(|row| {
            let dir = PathBuf::from(&row.path);
            let manifest = manifest::read_manifest(&dir).ok()?;
            Some(PluginView {
                size: crate::package_install::dir_size(&dir),
                manifest,
                source: row.source,
                path: row.path,
                enabled: row.enabled,
                installed_at: row.installed_at,
                updated_at: row.updated_at,
            })
        })
        .collect()
}

/// 启用插件列表：禁用、卸载、目录缺失或清单失效的**一律不返回**，
/// 前端因此立即撤销对应入口（侧栏/命令/设置）。
pub fn runtime_plugins(conn: &Connection) -> Vec<PluginRuntime> {
    let rows = crate::db::load_plugin_rows(conn).unwrap_or_default();
    rows.into_iter()
        .filter(|row| row.enabled)
        .filter_map(|row| {
            let dir = Path::new(&row.path);
            let manifest = manifest::read_manifest(dir).ok()?;
            // 资源缺失/不安全/配置损坏：插件视为不可用，避免残留半套样式
            let assets = manifest::load_plugin_assets(dir, &manifest).ok()?;
            Some(PluginRuntime {
                manifest,
                source: row.source,
                style_sheets: assets.style_sheets,
                appearance_config: assets.appearance_config,
                settings_schema_config: assets.settings_schema,
                resources: assets.resources,
            })
        })
        .collect()
}

/// 本地开发目录里的插件（debug 构建）；目录不存在返回空。
pub fn dev_plugins(conn: &Connection) -> (Vec<ScannedPlugin>, Vec<String>) {
    let Some(dir) = dev_dir(conn) else {
        return (Vec::new(), Vec::new());
    };
    scan_dir(&dir, super::market::DEV_SOURCE)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_plugin(dir: &Path, id: &str, version: &str) {
        std::fs::create_dir_all(dir).unwrap();
        let json = format!(
            r#"{{"id":"{id}","name":"示例","version":"{version}","description":"d","minAppVersion":"0.9.0","modes":["code"],"permissions":[],"commands":[],"settings":[],"entry":"{id}"}}"#
        );
        std::fs::write(dir.join("plugin.json"), json).unwrap();
    }

    #[test]
    fn scan_dir_reads_valid_and_reports_bad_dirs() {
        let root = std::env::temp_dir().join(format!(
            "aura-plugin-scan-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        write_plugin(&root.join("plugin-market"), "plugin-market", "1.0.0");
        write_plugin(&root.join("wrong-name"), "other-id", "1.0.0");
        std::fs::create_dir_all(root.join("broken")).unwrap();
        std::fs::write(root.join("broken/plugin.json"), "{ not json").unwrap();
        // 隐藏目录不扫
        write_plugin(&root.join(".hidden"), ".hidden", "1.0.0");

        let (found, errors) = scan_dir(&root, "dev");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].manifest.id, "plugin-market");
        assert_eq!(found[0].source, "dev");
        assert_eq!(errors.len(), 2, "目录名不符与坏清单都要报出来: {errors:?}");
        assert!(errors.iter().any(|e| e.contains("wrong-name")));
        assert!(errors.iter().any(|e| e.contains("broken")));

        std::fs::remove_dir_all(&root).ok();
    }

    /// 默认开发目录应指向仓库同级的插件注册表（debug 构建下存在）。
    #[test]
    fn default_dev_dir_points_to_sibling_registry() {
        if let Some(dir) = default_dev_dir() {
            assert!(
                dir.ends_with(Path::new("aura-plugin-registry").join("plugins")),
                "{}",
                dir.display()
            );
        }
    }

    /// 运行时带上插件声明的样式与外观配置；禁用/卸载后立即消失（前端据此清理注入）。
    #[test]
    fn runtime_exposes_plugin_assets_and_drops_them_when_disabled() {
        let base = std::env::temp_dir().join(format!(
            "aura-plugin-runtime-assets-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let dir = base.join("appearance-plus");
        std::fs::create_dir_all(&dir).unwrap();
        let manifest_json = r#"{
            "id":"appearance-plus","name":"外观增强","version":"1.0.0",
            "description":"d","minAppVersion":"0.9.0","modes":["code","work"],
            "permissions":["appearance:override"],
            "commands":[],
            "settings":[{"id":"appearance","label":"外观增强","icon":"Palette","order":12,"panel":"appearance"}],
            "entry":"appearance-plus",
            "styles":["theme.css"],"appearance":"appearance.json"
        }"#;
        std::fs::write(dir.join("plugin.json"), manifest_json).unwrap();
        std::fs::write(dir.join("theme.css"), ":root { --ap-radius: 12px; }").unwrap();
        std::fs::write(
            dir.join("appearance.json"),
            r#"{"title":"外观增强","presets":[]}"#,
        )
        .unwrap();

        let db = crate::db::open(&base.join("t.db")).unwrap();
        crate::db::upsert_plugin_row(
            &db,
            "appearance-plus",
            "外观增强",
            "1.0.0",
            &dir.to_string_lossy(),
            "dev",
            true,
        )
        .unwrap();
        let runtime = runtime_plugins(&db);
        assert_eq!(runtime.len(), 1);
        assert_eq!(runtime[0].style_sheets.len(), 1);
        assert!(runtime[0].style_sheets[0].css.contains("--ap-radius"));
        assert_eq!(
            runtime[0].appearance_config.as_ref().unwrap()["title"],
            "外观增强"
        );
        assert_eq!(runtime[0].manifest.settings[0].panel.as_deref(), Some("appearance"));

        // 禁用后运行时不再返回（样式/外观覆盖随之清理）
        crate::db::set_plugin_enabled_row(&db, "appearance-plus", false).unwrap();
        assert!(runtime_plugins(&db).is_empty());

        // 资源被篡改为不安全 CSS：插件不再进入运行时
        crate::db::set_plugin_enabled_row(&db, "appearance-plus", true).unwrap();
        std::fs::write(dir.join("theme.css"), "body { background: url(x.png); }").unwrap();
        assert!(runtime_plugins(&db).is_empty());

        std::fs::remove_dir_all(&base).ok();
    }
}
