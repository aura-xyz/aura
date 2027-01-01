//! 插件市场：多源清单聚合、检查更新、inspect → install → uninstall（v0.10.0）。
//!
//! 与技能市场的分工一致：清单拉取/下载复用 `providers::github` 的多镜像
//! 与 Contents API 回退、`providers::http` 的并发抢答；落盘安全链路复用
//! `package_install`（sha256 → zip-slip 防护 → 审查确认 → 原子换目录 → 保留集）。
//!
//! # 来源规则
//!
//! - 官方源 `aura-xyz/aura-plugin-registry` 永远排第一且不可删；
//! - 用户自定义 GitHub 源追加在后，按插件 id 去重、先到先得（官方优先）；
//! - 单源失败只进 `errors`，不影响其它源；
//! - 本地开发目录（debug）里的插件按 id **覆盖**同名条目，方便边改边预览，
//!   界面用「本地开发」来源标注区分。
//!
//! # 本模块不碰数据库连接
//!
//! 网络请求期间不能抱着 `MutexGuard`（异步命令要求 future Send），所以这里
//! 的函数只接收已取出的纯数据（源列表、已安装信息），DB 读写留给命令层。

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::audit::{self, Audit};
use crate::package_install::{
    atomic_swap, dir_size, ensure_acceptable, extract_zip, preserved_paths, read_record,
    rel_files, unique_work_dir, verify_sha256, write_record, InstallRecord,
};
use crate::providers::github::{self, RegistrySource};
use crate::providers::http;

use super::manifest::{self, PluginCommand, PluginManifest, PluginSetting, PluginSidebar};

/// 官方插件注册表仓库的 raw 基址。
pub const OFFICIAL_REPO_RAW: &str =
    "https://raw.githubusercontent.com/aura-xyz/aura-plugin-registry/main/";
pub const OFFICIAL_NAME: &str = "官方";
pub const REGISTRY_JSON: &str = "recommended.json";
/// 本地开发来源的固定标识与展示名。
pub const DEV_SOURCE: &str = "dev";
pub const DEV_NAME: &str = "本地开发";
/// 插件包安装记录文件名（与技能的 `.aura-install.json` 区分）。
pub const PLUGIN_RECORD: &str = ".aura-plugin.json";

pub fn official_source() -> RegistrySource {
    RegistrySource {
        name: OFFICIAL_NAME.to_string(),
        url: OFFICIAL_REPO_RAW.to_string(),
    }
}

/// 源的稳定标识（界面筛选用）：官方固定 `official`，自定义按仓库地址区分。
pub fn provider_id_for(src: &RegistrySource, official: bool) -> String {
    if official {
        "official".to_string()
    } else {
        format!("github:{}", src.url)
    }
}

/// 源仓库的 GitHub 展示地址。
pub fn repo_display(raw_base: &str) -> String {
    if let Some(rest) = raw_base.strip_prefix("https://raw.githubusercontent.com/") {
        let rest = rest.trim_end_matches('/').trim_end_matches("/HEAD");
        let mut parts = rest.split('/');
        if let (Some(owner), Some(repo)) = (parts.next(), parts.next()) {
            return format!("https://github.com/{owner}/{repo}");
        }
    }
    raw_base.to_string()
}

/// 清单里的一条插件登记。
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryEntry {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub min_app_version: String,
    #[serde(default)]
    pub changelog: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub modes: Vec<String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    /// 插件包 zip：绝对 https 或相对注册表基址的路径
    #[serde(default)]
    pub source: String,
    /// zip 的 sha256，必填（空值拒绝安装）
    #[serde(default)]
    pub sha256: String,
}

#[derive(Debug, Default, serde::Deserialize)]
struct PluginsRegistry {
    #[serde(default)]
    plugins: Vec<RegistryEntry>,
}

/// 拉取并解析某个源的 `recommended.json`。
pub async fn fetch_registry(
    src: &RegistrySource,
    official: bool,
) -> Result<Vec<RegistryEntry>, String> {
    let bytes = github::fetch_registry_bytes(src, official).await?;
    let parsed: PluginsRegistry =
        serde_json::from_slice(&bytes).map_err(|e| format!("插件清单格式不对：{e}"))?;
    Ok(parsed
        .plugins
        .into_iter()
        .filter(|e| manifest::valid_plugin_id(&e.id))
        .collect())
}

/// 归一化后的市场条目（注册表条目与本地开发插件共用）。
#[derive(Debug, Clone)]
pub struct MarketEntry {
    pub id: String,
    pub name: String,
    pub description: String,
    pub version: String,
    pub min_app_version: String,
    pub changelog: String,
    pub author: String,
    pub modes: Vec<String>,
    pub permissions: Vec<String>,
    pub source_url: String,
    pub sha256: String,
    pub provider_id: String,
    pub provider_label: String,
    pub official: bool,
    /// 非 dev：注册表仓库源
    pub repo: Option<RegistrySource>,
    /// dev：本地开发目录
    pub dev_dir: Option<PathBuf>,
    pub dev_manifest: Option<PluginManifest>,
}

fn entry_from_registry(e: RegistryEntry, src: &RegistrySource, official: bool) -> MarketEntry {
    MarketEntry {
        provider_id: provider_id_for(src, official),
        provider_label: src.name.clone(),
        official,
        repo: Some(src.clone()),
        id: e.id,
        name: e.name,
        description: e.description,
        version: e.version,
        min_app_version: e.min_app_version,
        changelog: e.changelog,
        author: e.author,
        modes: e.modes,
        permissions: e.permissions,
        source_url: e.source,
        sha256: e.sha256,
        dev_dir: None,
        dev_manifest: None,
    }
}

pub fn entry_from_dev(sp: super::store::ScannedPlugin) -> MarketEntry {
    let m = sp.manifest;
    MarketEntry {
        id: m.id.clone(),
        name: m.name.clone(),
        description: m.description.clone(),
        version: m.version.clone(),
        min_app_version: m.min_app_version.clone(),
        changelog: String::new(),
        author: String::new(),
        modes: m.modes.clone(),
        permissions: m.permissions.clone(),
        source_url: String::new(),
        sha256: String::new(),
        provider_id: DEV_SOURCE.to_string(),
        provider_label: DEV_NAME.to_string(),
        official: false,
        repo: None,
        dev_dir: Some(sp.dir),
        dev_manifest: Some(m),
    }
}

/// 合并多源条目：官方/自定义按顺序、同 id 先到先得；本地开发条目按 id
/// 覆盖同名条目（原地替换保持展示位置）或追加。
pub fn merge_entries(registry: Vec<MarketEntry>, dev: Vec<MarketEntry>) -> Vec<MarketEntry> {
    let mut out: Vec<MarketEntry> = Vec::new();
    for e in registry {
        if out.iter().any(|x| x.id == e.id) {
            continue;
        }
        out.push(e);
    }
    for d in dev {
        if let Some(slot) = out.iter_mut().find(|x| x.id == d.id) {
            *slot = d;
        } else {
            out.push(d);
        }
    }
    out
}

/// 从各源拉清单并合并（不含 dev，dev 由调用方传入以保持纯函数可测）。
pub async fn fetch_all_sources(
    sources: &[(RegistrySource, bool)],
) -> (Vec<MarketEntry>, Vec<String>) {
    let mut entries: Vec<MarketEntry> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for (src, official) in sources {
        match fetch_registry(src, *official).await {
            Ok(list) => {
                entries.extend(
                    list.into_iter()
                        .map(|e| entry_from_registry(e, src, *official)),
                );
            }
            Err(e) => errors.push(format!("{}：{e}", src.name)),
        }
    }
    (entries, errors)
}

/// 已安装插件的一份快照（命令层从 DB 读出后传入）。
#[derive(Debug, Clone, Default)]
pub struct InstalledInfo {
    pub version: String,
    pub enabled: bool,
}

/// 界面投影：市场里的一个插件。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginMarketItem {
    pub id: String,
    pub name: String,
    pub description: String,
    pub version: String,
    pub min_app_version: String,
    pub changelog: String,
    pub author: String,
    pub modes: Vec<String>,
    pub permissions: Vec<String>,
    pub provider_id: String,
    pub provider_label: String,
    /// 来源仓库展示地址（dev 为空串）
    pub repo: String,
    pub integrity_verified: bool,
    pub installed: bool,
    pub installed_version: String,
    pub installed_enabled: bool,
    pub dev: bool,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginMarketList {
    pub items: Vec<PluginMarketItem>,
    pub errors: Vec<String>,
    pub sources: Vec<PluginSourceView>,
    pub dev_build: bool,
}

/// 一个插件来源（界面筛选与来源管理用）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSourceView {
    pub id: String,
    pub label: String,
    pub repo: String,
    pub url: String,
    pub removable: bool,
    pub official: bool,
}

pub fn source_views(sources: &[(RegistrySource, bool)]) -> Vec<PluginSourceView> {
    sources
        .iter()
        .map(|(src, official)| PluginSourceView {
            id: provider_id_for(src, *official),
            label: src.name.clone(),
            repo: repo_display(&src.url),
            url: src.url.clone(),
            removable: !official,
            official: *official,
        })
        .collect()
}

/// 聚合列表：按来源筛选 + 关键词过滤 + 安装状态标注。
#[allow(clippy::too_many_arguments)]
pub async fn list_market(
    sources: &[(RegistrySource, bool)],
    dev_scanned: Vec<super::store::ScannedPlugin>,
    dev_errors: Vec<String>,
    installed: &std::collections::HashMap<String, InstalledInfo>,
    provider_id: Option<&str>,
    query: Option<&str>,
) -> PluginMarketList {
    let (raw_registry, mut errors) = fetch_all_sources(sources).await;

    let pid_filter = provider_id.map(|s| s.trim()).filter(|s| !s.is_empty());
    let include_dev = pid_filter.is_none() || pid_filter == Some(DEV_SOURCE);

    let mut registry: Vec<MarketEntry> = raw_registry;
    if let Some(pid) = pid_filter {
        registry.retain(|e| e.provider_id == pid);
    }
    let mut dev: Vec<MarketEntry> = Vec::new();
    if include_dev {
        errors.extend(dev_errors);
        if pid_filter.is_some() {
            // 只选了 dev 源：不混入其它源结果（registry 已被上面过滤成空）
        }
        dev = dev_scanned.into_iter().map(entry_from_dev).collect();
    } else {
        // 选了别的源：dev 不参与
    }

    let merged = merge_entries(registry, dev);

    let q = query.unwrap_or("").trim().to_lowercase();
    let items = merged
        .into_iter()
        .filter(|e| {
            q.is_empty()
                || e.id.to_lowercase().contains(&q)
                || e.name.to_lowercase().contains(&q)
                || e.description.to_lowercase().contains(&q)
        })
        .map(|e| {
            let inst = installed.get(&e.id);
            PluginMarketItem {
                dev: e.dev_dir.is_some(),
                integrity_verified: e.dev_dir.is_none() && !e.sha256.trim().is_empty(),
                repo: e
                    .repo
                    .as_ref()
                    .map(|r| repo_display(&r.url))
                    .unwrap_or_default(),
                installed: inst.is_some(),
                installed_version: inst.map(|i| i.version.clone()).unwrap_or_default(),
                installed_enabled: inst.map(|i| i.enabled).unwrap_or(false),
                id: e.id,
                name: e.name,
                description: e.description,
                version: e.version,
                min_app_version: e.min_app_version,
                changelog: e.changelog,
                author: e.author,
                modes: e.modes,
                permissions: e.permissions,
                provider_id: e.provider_id,
                provider_label: e.provider_label,
            }
        })
        .collect();

    PluginMarketList {
        items,
        errors,
        sources: source_views(sources),
        dev_build: cfg!(debug_assertions),
    }
}

/// 按 id 重新从当前源解析条目（安装/审查时用，不信任前端传来的地址与哈希）。
pub async fn resolve_entry(
    sources: &[(RegistrySource, bool)],
    dev_scanned: Vec<super::store::ScannedPlugin>,
    id: &str,
) -> Result<MarketEntry, String> {
    if !manifest::valid_plugin_id(id) {
        return Err(format!("插件 id 不合法：{id}"));
    }
    let (registry, errors) = fetch_all_sources(sources).await;
    let dev: Vec<MarketEntry> = dev_scanned.into_iter().map(entry_from_dev).collect();
    let merged = merge_entries(registry, dev);
    merged.into_iter().find(|e| e.id == id).ok_or_else(|| {
        if errors.is_empty() {
            format!("插件清单里没有插件 {id}，请刷新后重试")
        } else {
            format!("插件清单里没有插件 {id}（{}）", errors.join("；"))
        }
    })
}

/// 下载注册表条目的插件包字节。
pub async fn download_entry(entry: &MarketEntry) -> Result<Vec<u8>, String> {
    let repo = entry
        .repo
        .as_ref()
        .ok_or_else(|| format!("插件 {} 缺少来源仓库", entry.id))?;
    let urls = github::download_urls(repo, entry.official, &entry.source_url)?;
    http::download_bytes(&urls).await
}

/// 找到插件根目录：`plugin.json` 在本层，或**唯一**一层包装目录里有它。
pub fn plugin_root(dir: &Path) -> Option<PathBuf> {
    if dir.join(manifest::MANIFEST_FILE).is_file() {
        return Some(dir.to_path_buf());
    }
    let mut dirs = std::fs::read_dir(dir)
        .ok()?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.is_dir());
    let first = dirs.next()?;
    if dirs.next().is_some() {
        return None;
    }
    if first.join(manifest::MANIFEST_FILE).is_file() {
        Some(first)
    } else {
        None
    }
}

fn check_manifest_matches(manifest: &PluginManifest, entry: &MarketEntry) -> Result<(), String> {
    if manifest.id != entry.id {
        return Err(format!(
            "插件清单 id（{}）与市场条目 id（{}）不一致",
            manifest.id, entry.id
        ));
    }
    if !entry.version.trim().is_empty() && manifest.version != entry.version {
        return Err(format!(
            "插件清单版本（{}）与市场清单版本（{}）不一致，请刷新后重试",
            manifest.version, entry.version
        ));
    }
    Ok(())
}

/// 安装前审查报告（不写入任何东西）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInspection {
    pub id: String,
    pub name: String,
    pub description: String,
    pub version: String,
    pub changelog: String,
    pub min_app_version: String,
    pub modes: Vec<String>,
    pub permissions: Vec<String>,
    pub commands: Vec<PluginCommand>,
    pub settings: Vec<PluginSetting>,
    pub sidebar: Option<PluginSidebar>,
    pub entry: String,
    pub provider_id: String,
    pub provider_label: String,
    pub registry: String,
    pub integrity_verified: bool,
    pub integrity_note: String,
    pub already_installed: bool,
    pub installed_version: String,
    pub package_files: Vec<String>,
    pub bytes: u64,
    pub audit: Audit,
    pub dev: bool,
}

/// 下载 + 校验 + 解包 + 审查（市场条目）或直接读盘审查（本地开发条目）。
pub async fn inspect_entry(
    market_root: &Path,
    entry: &MarketEntry,
    installed: Option<&InstalledInfo>,
) -> Result<PluginInspection, String> {
    if !manifest::valid_plugin_id(&entry.id) {
        return Err(format!("插件 id 不合法：{}", entry.id));
    }
    let already_installed = installed.is_some();
    let installed_version = installed.map(|i| i.version.clone()).unwrap_or_default();

    if let Some(dir) = &entry.dev_dir {
        let manifest = manifest::read_manifest(dir)?;
        if manifest.id != entry.id {
            return Err(format!(
                "插件清单 id（{}）与市场条目 id（{}）不一致",
                manifest.id, entry.id
            ));
        }
        let audit_result = audit::scan(dir);
        return Ok(PluginInspection {
            id: entry.id.clone(),
            name: manifest.name.clone(),
            description: manifest.description.clone(),
            version: manifest.version.clone(),
            changelog: String::new(),
            min_app_version: manifest.min_app_version.clone(),
            modes: manifest.modes.clone(),
            permissions: manifest.permissions.clone(),
            commands: manifest.commands.clone(),
            settings: manifest.settings.clone(),
            sidebar: manifest.sidebar.clone(),
            entry: manifest.entry.clone(),
            provider_id: entry.provider_id.clone(),
            provider_label: entry.provider_label.clone(),
            registry: entry.provider_label.clone(),
            integrity_verified: false,
            integrity_note: "本地开发目录，跳过 sha256 校验".to_string(),
            already_installed,
            installed_version,
            package_files: rel_files(dir),
            bytes: dir_size(dir),
            audit: audit_result,
            dev: true,
        });
    }

    if entry.sha256.trim().is_empty() {
        return Err("插件清单缺少 sha256，拒绝安装".into());
    }
    let bytes = download_entry(entry).await?;
    verify_sha256(&bytes, &entry.sha256)?;

    std::fs::create_dir_all(market_root).map_err(|e| format!("创建插件目录失败：{e}"))?;
    let tmp = unique_work_dir(market_root, "inspect", &entry.id);
    std::fs::create_dir_all(&tmp).map_err(|e| format!("创建临时目录失败：{e}"))?;

    let result = (|| -> Result<PluginInspection, String> {
        extract_zip(&bytes, &tmp)?;
        let root = plugin_root(&tmp).ok_or_else(|| "插件包里没有 plugin.json".to_string())?;
        let manifest = manifest::read_manifest(&root)?;
        check_manifest_matches(&manifest, entry)?;
        let audit_result = audit::scan(&root);
        Ok(PluginInspection {
            id: entry.id.clone(),
            name: manifest.name.clone(),
            description: manifest.description.clone(),
            version: manifest.version.clone(),
            changelog: entry.changelog.clone(),
            min_app_version: manifest.min_app_version.clone(),
            modes: manifest.modes.clone(),
            permissions: manifest.permissions.clone(),
            commands: manifest.commands.clone(),
            settings: manifest.settings.clone(),
            sidebar: manifest.sidebar.clone(),
            entry: manifest.entry.clone(),
            provider_id: entry.provider_id.clone(),
            provider_label: entry.provider_label.clone(),
            registry: entry.provider_label.clone(),
            integrity_verified: true,
            integrity_note: "已校验 sha256".to_string(),
            already_installed,
            installed_version,
            package_files: rel_files(&root),
            bytes: bytes.len() as u64,
            audit: audit_result,
            dev: false,
        })
    })();

    let _ = std::fs::remove_dir_all(&tmp);
    result
}

/// 安装/更新结果回执。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInstallSummary {
    pub id: String,
    pub name: String,
    pub version: String,
    pub kept: Vec<String>,
    pub high: usize,
    pub medium: usize,
    pub has_scripts: bool,
    pub file_count: usize,
    pub bytes: u64,
    pub dev: bool,
    pub updated: bool,
}

/// 安装完成后由命令层写入 DB 的最终落点。
#[derive(Debug, Clone)]
pub struct InstalledPlugin {
    pub summary: PluginInstallSummary,
    pub manifest: PluginManifest,
    pub path: PathBuf,
    pub source: String,
}

/// 下载并安装市场条目，或登记本地开发插件（不复制文件）。
///
/// - `installed`：DB 里是否已有该 id 的行（决定是否算「已安装」需 `update`）
/// - `accept_risky`：用户已看过高危清单并确认
/// - `update`：允许覆盖已安装插件（保留用户自加文件）
/// - `progress`：阶段回调（stage, message），供前端展示进度
pub async fn install_entry(
    market_root: &Path,
    entry: &MarketEntry,
    accept_risky: bool,
    installed: bool,
    update: bool,
    progress: &(dyn Fn(&str, &str) + Send + Sync),
) -> Result<InstalledPlugin, String> {
    if !manifest::valid_plugin_id(&entry.id) {
        return Err(format!("插件 id 不合法：{}", entry.id));
    }

    // ── 本地开发插件：直接登记目录，不打包不复制 ──
    if let Some(dir) = &entry.dev_dir {
        if installed && !update {
            return Err(format!("插件 {} 已安装，请使用更新", entry.id));
        }
        progress("audit", "正在检查本地开发插件…");
        let manifest = manifest::read_manifest(dir)?;
        if manifest.id != entry.id {
            return Err(format!(
                "插件清单 id（{}）与市场条目 id（{}）不一致",
                manifest.id, entry.id
            ));
        }
        let audit_result = audit::scan(dir);
        ensure_acceptable(&audit_result, accept_risky)?;
        let bytes = dir_size(dir);
        let summary = PluginInstallSummary {
            id: entry.id.clone(),
            name: manifest.name.clone(),
            version: manifest.version.clone(),
            kept: Vec::new(),
            high: audit_result.high(),
            medium: audit_result.count(audit::Severity::Medium),
            has_scripts: audit_result.has_scripts,
            file_count: audit_result.file_count,
            bytes,
            dev: true,
            updated: installed,
        };
        progress("done", "本地开发插件已启用");
        return Ok(InstalledPlugin {
            summary,
            manifest,
            path: dir.clone(),
            source: DEV_SOURCE.to_string(),
        });
    }

    // ── 市场条目：校验 → 解包 → 审查 → 原子落盘 ──
    let target = market_root.join(&entry.id);
    let exists = target.is_dir();
    if (exists || installed) && !update {
        return Err(format!("插件 {} 已安装，请使用更新", entry.id));
    }
    if entry.sha256.trim().is_empty() {
        return Err("插件清单缺少 sha256，拒绝安装".into());
    }

    progress("download", "正在下载插件包…");
    let bytes = download_entry(entry).await?;
    progress("verify", "正在校验 sha256…");
    verify_sha256(&bytes, &entry.sha256)?;

    std::fs::create_dir_all(market_root).map_err(|e| format!("创建插件目录失败：{e}"))?;
    let tmp = unique_work_dir(market_root, "tmp", &entry.id);
    std::fs::create_dir_all(&tmp).map_err(|e| format!("创建临时目录失败：{e}"))?;

    let result = (|| -> Result<InstalledPlugin, String> {
        progress("extract", "正在解压插件包…");
        extract_zip(&bytes, &tmp)?;
        let root = plugin_root(&tmp).ok_or_else(|| "插件包里没有 plugin.json".to_string())?;
        let manifest = manifest::read_manifest(&root)?;
        check_manifest_matches(&manifest, entry)?;

        progress("audit", "正在审查插件内容…");
        let audit_result = audit::scan(&root);
        ensure_acceptable(&audit_result, accept_risky)?;

        progress("install", "正在写入插件目录…");
        let new_files = rel_files(&root);
        let old_files = if exists { rel_files(&target) } else { Vec::new() };
        let old_pkg = read_record(&target, PLUGIN_RECORD)
            .map(|r| r.files)
            .unwrap_or_default();
        let kept = preserved_paths(&old_files, &old_pkg, &new_files, PLUGIN_RECORD);
        let record = InstallRecord {
            id: entry.id.clone(),
            version: manifest.version.clone(),
            sha256: entry.sha256.trim().to_ascii_lowercase(),
            files: new_files,
        };
        let backup = unique_work_dir(market_root, "bak", &entry.id);
        atomic_swap(&target, &root, &backup, if exists { &kept } else { &[] })?;
        // 记录写不进去不致命：下次更新退化成「保留新包之外的一切」，更保守
        let _ = write_record(&target, PLUGIN_RECORD, &record);

        let summary = PluginInstallSummary {
            id: entry.id.clone(),
            name: manifest.name.clone(),
            version: manifest.version.clone(),
            kept: kept.clone(),
            high: audit_result.high(),
            medium: audit_result.count(audit::Severity::Medium),
            has_scripts: audit_result.has_scripts,
            file_count: audit_result.file_count,
            bytes: bytes.len() as u64,
            dev: false,
            updated: exists || installed,
        };
        progress("done", "插件已安装");
        Ok(InstalledPlugin {
            summary,
            manifest,
            path: target.clone(),
            source: entry.provider_id.clone(),
        })
    })();

    let _ = std::fs::remove_dir_all(&tmp);
    result
}

/// 删除受管安装目录。本地开发插件只删登记行、**不动开发目录**；
/// 目录不在 `market_root` 之下时拒绝删除（防脏数据误删任意路径）。
pub fn remove_installed_dir(
    source: &str,
    path: &str,
    market_root: &Path,
) -> Result<(), String> {
    if source == DEV_SOURCE {
        return Ok(());
    }
    let dir = PathBuf::from(path);
    if !dir.exists() {
        return Ok(());
    }
    let canon_market = std::fs::canonicalize(market_root).unwrap_or_else(|_| market_root.to_path_buf());
    let canon_dir = std::fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
    if !canon_dir.starts_with(&canon_market) {
        return Err(format!(
            "插件目录不在受管目录内，拒绝删除：{}",
            dir.display()
        ));
    }
    std::fs::remove_dir_all(&dir).map_err(|e| format!("删除插件目录失败：{e}"))
}

/// 单个插件的更新检查结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginUpdateView {
    pub id: String,
    pub name: String,
    pub current_version: String,
    pub latest_version: String,
    pub changelog: String,
    pub update_available: bool,
    pub source: String,
    /// 清单里找不到该插件时的说明（正常为空）
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PluginUpdateReport {
    pub items: Vec<PluginUpdateView>,
    pub errors: Vec<String>,
}

/// 已安装插件（id, name, current_version, source）在合并后的市场清单里逐个比版本。
pub fn build_update_report(
    installed: &[(String, String, String, String)],
    entries: &[MarketEntry],
    errors: Vec<String>,
) -> PluginUpdateReport {
    let mut items = Vec::new();
    for (id, name, current, source) in installed {
        match entries.iter().find(|e| e.id == *id) {
            Some(e) => {
                let update_available = manifest::compare_versions(&e.version, current)
                    .map(|o| o == std::cmp::Ordering::Greater)
                    .unwrap_or(false);
                items.push(PluginUpdateView {
                    id: id.clone(),
                    name: name.clone(),
                    current_version: current.clone(),
                    latest_version: e.version.clone(),
                    changelog: e.changelog.clone(),
                    update_available,
                    source: source.clone(),
                    error: String::new(),
                });
            }
            None => items.push(PluginUpdateView {
                id: id.clone(),
                name: name.clone(),
                current_version: current.clone(),
                latest_version: String::new(),
                changelog: String::new(),
                update_available: false,
                source: source.clone(),
                error: "当前来源清单里找不到该插件".to_string(),
            }),
        }
    }
    PluginUpdateReport { items, errors }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::manifest::PluginManifest;

    fn entry(id: &str, version: &str, provider_id: &str, label: &str, official: bool) -> MarketEntry {
        MarketEntry {
            id: id.into(),
            name: id.into(),
            description: String::new(),
            version: version.into(),
            min_app_version: "0.9.0".into(),
            changelog: String::new(),
            author: String::new(),
            modes: vec!["code".into()],
            permissions: vec![],
            source_url: format!("plugins/{id}.zip"),
            sha256: "ab".repeat(32),
            provider_id: provider_id.into(),
            provider_label: label.into(),
            official,
            repo: None,
            dev_dir: None,
            dev_manifest: None,
        }
    }

    fn dev_entry(id: &str, version: &str) -> MarketEntry {
        let manifest = PluginManifest {
            id: id.into(),
            name: format!("{id} dev"),
            version: version.into(),
            description: String::new(),
            min_app_version: "0.9.0".into(),
            modes: vec!["code".into()],
            permissions: vec![],
            commands: vec![],
            settings: vec![],
            entry: id.into(),
            sidebar: None,
            styles: vec![],
            appearance: None,
            settings_schema: None,
            resources: vec![],
            tools: vec![],
        };
        MarketEntry {
            id: id.into(),
            name: manifest.name.clone(),
            description: String::new(),
            version: version.into(),
            min_app_version: "0.9.0".into(),
            changelog: String::new(),
            author: String::new(),
            modes: vec!["code".into()],
            permissions: vec![],
            source_url: String::new(),
            sha256: String::new(),
            provider_id: DEV_SOURCE.into(),
            provider_label: DEV_NAME.into(),
            official: false,
            repo: None,
            dev_dir: Some(std::env::temp_dir()),
            dev_manifest: Some(manifest),
        }
    }

    /// 官方优先：外部源同 id 条目被官方挡住，其余条目正常保留。
    #[test]
    fn merge_keeps_official_first_and_dedupes_by_id() {
        let official = vec![entry("plugin-market", "1.0.0", "official", "官方", true)];
        let external = vec![
            entry("plugin-market", "9.9.9", "github:x", "外部", false),
            entry("helper", "0.1.0", "github:x", "外部", false),
        ];
        let merged = merge_entries([official, external].concat(), vec![]);
        assert_eq!(merged.len(), 2, "同 id 只留一条: {merged:?}");
        let market = merged.iter().find(|e| e.id == "plugin-market").unwrap();
        assert_eq!(market.provider_label, "官方");
        assert_eq!(market.version, "1.0.0", "官方条目不能被外部源顶掉");
        assert!(merged.iter().any(|e| e.id == "helper"));
    }

    /// 本地开发插件覆盖同 id 条目，便于边改边预览（仅 debug 源）。
    #[test]
    fn dev_entries_override_same_id_for_preview() {
        let registry = vec![entry("plugin-market", "1.0.0", "official", "官方", true)];
        let dev = vec![dev_entry("plugin-market", "1.1.0-dev")];
        let merged = merge_entries(registry, dev);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].provider_id, DEV_SOURCE);
        assert_eq!(merged[0].version, "1.1.0-dev");
        assert!(merged[0].dev_dir.is_some());
    }

    /// 更新报告：版本更高才提示更新；清单缺失给出原因而不是静默当作最新。
    #[test]
    fn update_report_flags_newer_versions_and_reports_missing() {
        let entries = vec![
            entry("plugin-market", "1.1.0", "official", "官方", true),
            entry("helper", "0.1.0", "official", "官方", true),
        ];
        let installed = vec![
            ("plugin-market".to_string(), "插件市场".into(), "1.0.0".into(), "official".into()),
            ("helper".to_string(), "辅助".into(), "0.2.0".into(), "official".into()),
            ("gone".to_string(), "已下架".into(), "1.0.0".into(), "official".into()),
        ];
        let report = build_update_report(&installed, &entries, vec![]);
        let m = report.items.iter().find(|i| i.id == "plugin-market").unwrap();
        assert!(m.update_available);
        assert_eq!(m.latest_version, "1.1.0");
        assert_eq!(m.changelog, "");
        // 本地版本更高（开发版）不提示降级
        let h = report.items.iter().find(|i| i.id == "helper").unwrap();
        assert!(!h.update_available);
        let gone = report.items.iter().find(|i| i.id == "gone").unwrap();
        assert!(!gone.update_available);
        assert!(!gone.error.is_empty());
    }

    /// 删除受管目录外的路径必须被拒绝，dev 源不删文件。
    #[test]
    fn remove_installed_dir_guards_path_and_keeps_dev_files() {
        let root = std::env::temp_dir().join(format!(
            "aura-plugin-remove-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let market = root.join("market");
        let target = market.join("demo");
        let outside = root.join("outside");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(target.join("plugin.json"), "{}").unwrap();
        std::fs::write(outside.join("keep.txt"), "keep").unwrap();

        // dev 源：什么都不删
        remove_installed_dir(DEV_SOURCE, &target.to_string_lossy(), &market).unwrap();
        assert!(target.join("plugin.json").is_file());

        // 越界路径拒绝
        let err = remove_installed_dir("official", &outside.to_string_lossy(), &market).unwrap_err();
        assert!(err.contains("拒绝删除"), "{err}");
        assert!(outside.join("keep.txt").is_file());

        // 受管目录正常删除
        remove_installed_dir("official", &target.to_string_lossy(), &market).unwrap();
        assert!(!target.exists());

        std::fs::remove_dir_all(&root).ok();
    }
}
