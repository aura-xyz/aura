//! 右侧工作台后端能力（v0.9.0 P1）。
//!
//! - 只读：工作区全文搜索（`search_workspace_files`）；
//! - 写入：新建 / 覆盖文件、重命名、删除（全部先做 AccessScope 校验）；
//! - 重命名 / 删除 / 覆盖写走通用 UI 审批：复用 `agent:approval` 事件与
//!   `ApprovalManager`，由前端现有 `ApprovalCard` 决议，超时按拒绝处理。
//!
//! 纯磁盘函数与 Tauri 命令分离，便于脱离 AppState 单测。

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use tauri::Emitter;

use crate::agent::approval::{
    next_request_id, Decision, APPROVAL_TIMEOUT, EV_APPROVAL,
};
use crate::commands::AppState;
use crate::tools::AccessScope;

#[derive(Debug, Clone, Serialize)]
pub struct SearchHit {
    /// 工作区相对路径（前导 `/`）或白名单目录的盘符绝对路径
    pub path: String,
    /// 1 起始行号
    pub line: u32,
    /// 命中行（截断）的文本片段
    pub snippet: String,
}

const MAX_SEARCH_FILES: usize = 2000;
const MAX_SEARCH_FILE_BYTES: u64 = 512 * 1024;
const MAX_SEARCH_DEPTH: usize = 8;
const MAX_SNIPPET_CHARS: usize = 200;
const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".cache",
    ".venv",
    "venv",
    "__pycache__",
];

fn scope_for(workspace: PathBuf, allowlist: Vec<PathBuf>) -> Result<AccessScope, String> {
    if workspace.as_os_str().is_empty() || !workspace.is_dir() {
        return Err("尚未选择工作区".into());
    }
    AccessScope::new(workspace, allowlist)
}

/// 去掉 Windows canonicalize 带来的 `\\?\` 前缀（仅用于比较与展示）。
fn strip_verbatim(p: &Path) -> &Path {
    if let Some(s) = p.to_str() {
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return Path::new(rest);
        }
    }
    p
}

fn display_rel(root: &Path, path: &Path) -> String {
    let p_norm = strip_verbatim(path);
    let r_norm = strip_verbatim(root);
    if let Ok(rel) = p_norm.strip_prefix(r_norm) {
        return rel.to_string_lossy().replace('\\', "/");
    }
    // Windows 下盘符大小写可能不一致：再按规范化和忽略大小写剥一次前缀
    let p_s = p_norm.to_string_lossy().replace('\\', "/");
    let r_s = r_norm.to_string_lossy().replace('\\', "/");
    if p_s.len() > r_s.len()
        && p_s.as_bytes()[..r_s.len()].eq_ignore_ascii_case(r_s.as_bytes())
    {
        return p_s[r_s.len()..].trim_start_matches('/').to_string();
    }
    p_s
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    out.push('…');
    out
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8192).any(|b| *b == 0)
}

/// 递归收集工作区内可搜索文件（跳过构建产物与超限文件）。
fn collect_search_files(
    dir: &Path,
    root: &Path,
    depth: usize,
    out: &mut Vec<PathBuf>,
) {
    if depth > MAX_SEARCH_DEPTH || out.len() >= MAX_SEARCH_FILES {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        if out.len() >= MAX_SEARCH_FILES {
            break;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') && name != ".env.example" {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            if SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            collect_search_files(&path, root, depth + 1, out);
        } else if ft.is_file() {
            if let Ok(meta) = entry.metadata() {
                if meta.len() <= MAX_SEARCH_FILE_BYTES {
                    out.push(path);
                }
            }
        }
    }
}

/// 纯函数：在工作区（及白名单根）内按不区分大小写的子串搜索文本内容。
pub fn search_blocking(
    workspace: PathBuf,
    allowlist: Vec<PathBuf>,
    query: &str,
    limit: usize,
) -> Result<Vec<SearchHit>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let q_lower = q.to_lowercase();
    let limit = limit.clamp(1, 100);
    let scope = scope_for(workspace.clone(), allowlist)?;
    let root = scope.workspace.clone();

    let mut files = Vec::new();
    collect_search_files(&root, &root, 0, &mut files);

    let mut hits = Vec::new();
    'files: for file in files {
        let Ok(bytes) = std::fs::read(&file) else {
            continue;
        };
        if looks_binary(&bytes) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let rel = display_rel(&root, &file);
        let shown = format!("/{}", rel.trim_start_matches('/'));
        for (idx, line) in text.lines().enumerate() {
            if line.to_lowercase().contains(&q_lower) {
                hits.push(SearchHit {
                    path: shown.clone(),
                    line: (idx + 1) as u32,
                    snippet: truncate_chars(line.trim(), MAX_SNIPPET_CHARS),
                });
                if hits.len() >= limit {
                    break 'files;
                }
            }
        }
    }
    Ok(hits)
}

/// 纯函数：新建文件（父目录不存在时自动创建；目标已存在则报错）。
pub fn create_blocking(
    workspace: PathBuf,
    allowlist: Vec<PathBuf>,
    path: &str,
    content: &str,
) -> Result<String, String> {
    let scope = scope_for(workspace.clone(), allowlist)?;
    let target = crate::tools::resolve_path_for_write(&scope, path)?;
    if target.exists() {
        return Err("目标文件已存在".into());
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    std::fs::write(&target, content).map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(format!("/{}", display_rel(&workspace, &target).trim_start_matches('/')))
}

/// 纯函数：覆盖写入已有文件（不存在时创建）。
pub fn write_blocking(
    workspace: PathBuf,
    allowlist: Vec<PathBuf>,
    path: &str,
    content: &str,
) -> Result<String, String> {
    let scope = scope_for(workspace.clone(), allowlist)?;
    let target = crate::tools::resolve_path_for_write(&scope, path)?;
    if target.is_dir() {
        return Err("目标是目录，无法写入".into());
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    std::fs::write(&target, content).map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(format!("/{}", display_rel(&workspace, &target).trim_start_matches('/')))
}

/// 纯函数：重命名文件或目录（新名字不能含路径分隔符）。
pub fn rename_blocking(
    workspace: PathBuf,
    allowlist: Vec<PathBuf>,
    path: &str,
    new_name: &str,
) -> Result<String, String> {
    let name = new_name.trim();
    if name.is_empty() {
        return Err("新名称不能为空".into());
    }
    if name.contains('/') || name.contains('\\') || name.contains(':') || name == "." || name == ".." {
        return Err("新名称只能是单个文件名，不能含路径分隔符".into());
    }
    let scope = scope_for(workspace.clone(), allowlist)?;
    let src = crate::tools::resolve_path(&scope, path)?;
    let src = crate::tools::ensure_allowed(&scope, &src)?;
    let root = scope.workspace.canonicalize().map_err(|e| e.to_string())?;
    if src == root {
        return Err("不能重命名工作区根目录".into());
    }
    let dst = src
        .parent()
        .ok_or_else(|| "无法确定父目录".to_string())?
        .join(name);
    if dst.exists() {
        return Err("同名文件或目录已存在".into());
    }
    // 先确认目标父目录仍在允许范围内（src 的父目录已由 ensure_allowed 保证）
    if let Some(parent) = dst.parent() {
        let parent_c = parent.canonicalize().map_err(|e| format!("父目录不可访问: {e}"))?;
        if !scope.allows(&parent_c) {
            return Err("目标路径越出允许访问的范围".into());
        }
    }
    std::fs::rename(&src, &dst).map_err(|e| format!("重命名失败: {e}"))?;
    let rel = dst
        .strip_prefix(&root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| display_rel(&workspace, &dst));
    Ok(format!("/{}", rel.trim_start_matches('/')))
}

/// 纯函数：删除文件或目录（禁止删除工作区根）。
pub fn delete_blocking(
    workspace: PathBuf,
    allowlist: Vec<PathBuf>,
    path: &str,
) -> Result<(), String> {
    let scope = scope_for(workspace.clone(), allowlist)?;
    let target = crate::tools::resolve_path(&scope, path)?;
    let target = crate::tools::ensure_allowed(&scope, &target)?;
    let root = scope.workspace.canonicalize().map_err(|e| e.to_string())?;
    if target == root {
        return Err("不能删除工作区根目录".into());
    }
    if target.is_dir() {
        std::fs::remove_dir_all(&target).map_err(|e| format!("删除目录失败: {e}"))
    } else {
        std::fs::remove_file(&target).map_err(|e| format!("删除文件失败: {e}"))
    }
}

/// 文档 / 产物条目（v0.9.0 P4）。
#[derive(Debug, Clone, Serialize)]
pub struct WorkspaceDocument {
    /// 供 read_file_stream 使用的路径：工作区文件为 `/相对路径`，白名单目录为绝对路径
    pub path: String,
    pub name: String,
    /// 小写扩展名（不含点）
    pub ext: String,
    pub size: u64,
    pub modified_ms: u64,
    pub absolute_path: String,
    /// `workspace` 或 `allowlist`
    pub root: String,
    /// `ready` / `empty`
    pub status: String,
}

const DOC_EXTS: &[&str] = &[
    "md", "markdown", "txt", "doc", "docx", "pdf", "xls", "xlsx", "ppt", "pptx", "csv",
    "html", "htm", "json",
];
const MAX_DOC_SCAN: usize = 400;
const MAX_DOC_DEPTH: usize = 8;

fn modified_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn collect_documents(
    dir: &Path,
    root: &Path,
    workspace: &Path,
    is_workspace: bool,
    depth: usize,
    out: &mut Vec<WorkspaceDocument>,
) {
    if depth > MAX_DOC_DEPTH || out.len() >= MAX_DOC_SCAN {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        if out.len() >= MAX_DOC_SCAN {
            break;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            if SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            collect_documents(&path, root, workspace, is_workspace, depth + 1, out);
        } else if ft.is_file() {
            let ext = path
                .extension()
                .map(|e| e.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            if !DOC_EXTS.contains(&ext.as_str()) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let size = meta.len();
            let abs = strip_verbatim(&path).to_string_lossy().replace('\\', "/");
            let display = if is_workspace {
                format!("/{}", display_rel(workspace, &path).trim_start_matches('/'))
            } else {
                let _ = root;
                abs.clone()
            };
            out.push(WorkspaceDocument {
                path: display,
                name,
                ext,
                size,
                modified_ms: modified_ms(&meta),
                absolute_path: abs,
                root: if is_workspace {
                    "workspace".into()
                } else {
                    "allowlist".into()
                },
                status: if size == 0 { "empty".into() } else { "ready".into() },
            });
        }
    }
}

/// 纯函数：列出工作区与白名单目录内的文档 / 产物（按修改时间倒序）。
pub fn list_documents_blocking(
    workspace: PathBuf,
    allowlist: Vec<PathBuf>,
    limit: usize,
) -> Result<Vec<WorkspaceDocument>, String> {
    let scope = scope_for(workspace.clone(), allowlist)?;
    let mut out = Vec::new();
    for (i, root) in scope.roots().to_vec().iter().enumerate() {
        let is_workspace = i == 0;
        collect_documents(root, root, &workspace, is_workspace, 0, &mut out);
    }
    out.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms).then(a.name.cmp(&b.name)));
    out.truncate(limit.clamp(1, 200));
    Ok(out)
}

/// 通用 UI 审批：复用 `agent:approval` 与现有 `ApprovalCard`。
pub async fn require_ui_approval(
    app: &tauri::AppHandle,
    state: &AppState,
    session_id: &str,
    tool: &str,
    command: &str,
    preview: &str,
    reason: &str,
) -> Result<(), String> {
    let id = next_request_id();
    let rx = state.approvals.register(&id, session_id);
    let payload = serde_json::json!({
        "id": id,
        "session_id": session_id,
        "tool": tool,
        "command": command,
        "preview": preview,
        "rule_id": "workbench_file",
        "reason": reason,
        "timeout_ms": APPROVAL_TIMEOUT.as_millis() as u64,
    });
    app.emit(EV_APPROVAL, payload)
        .map_err(|e| format!("发送审批请求失败: {e}"))?;

    let outcome = tokio::time::timeout(APPROVAL_TIMEOUT, rx).await;
    match outcome {
        Ok(Ok(Decision { approved: true, .. })) => {
            crate::security::log_simple(
                crate::security::Kind::ApprovalAllowed,
                session_id,
                command,
                reason,
                "workbench_file",
            );
            Ok(())
        }
        _ => {
            state.approvals.forget(&id);
            crate::security::log_simple(
                crate::security::Kind::ApprovalDenied,
                session_id,
                command,
                reason,
                "workbench_file",
            );
            Err("操作未获批准或审批超时".into())
        }
    }
}

/// 把工作台关键动作（如附加当前上下文）写入操作时间线（Notice 条目）。
#[tauri::command]
pub fn record_workbench_action(
    state: tauri::State<'_, AppState>,
    session_id: String,
    title: String,
    detail: Option<String>,
) -> Result<(), String> {
    let sid = session_id.trim();
    if sid.is_empty() {
        return Ok(());
    }
    let title = title.trim();
    if title.is_empty() {
        return Err("标题不能为空".into());
    }
    let db = state
        .db
        .lock()
        .map_err(|_| "数据库状态锁已损坏".to_string())?;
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
        crate::timeline::EntryKind::Notice,
        title,
    );
    entry.detail = detail.filter(|d| !d.trim().is_empty());
    crate::db::add_timeline_entry(&db, &entry)
        .map_err(|e| format!("记录时间线失败：{e}"))?;
    Ok(())
}

/// 列出当前会话工作区（及授权目录）内的文档 / 产物。
#[tauri::command]
pub async fn list_workspace_documents(
    state: tauri::State<'_, AppState>,
    session_id: String,
    limit: Option<usize>,
) -> Result<Vec<WorkspaceDocument>, String> {
    let (workspace, allowlist) = crate::commands::panel_context(&state, &session_id)?;
    let limit = limit.unwrap_or(60);
    tokio::task::spawn_blocking(move || list_documents_blocking(workspace, allowlist, limit))
        .await
        .map_err(|e| format!("读取文档列表异常: {e}"))?
}

#[tauri::command]
pub async fn search_workspace_files(
    state: tauri::State<'_, AppState>,
    session_id: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SearchHit>, String> {
    let (workspace, allowlist) = crate::commands::panel_context(&state, &session_id)?;
    let limit = limit.unwrap_or(30);
    tokio::task::spawn_blocking(move || search_blocking(workspace, allowlist, &query, limit))
        .await
        .map_err(|e| format!("全文搜索异常: {e}"))?
}

#[tauri::command]
pub async fn create_workspace_file(
    state: tauri::State<'_, AppState>,
    session_id: String,
    path: String,
    content: String,
) -> Result<String, String> {
    let (workspace, allowlist) = crate::commands::panel_context(&state, &session_id)?;
    tokio::task::spawn_blocking(move || create_blocking(workspace, allowlist, &path, &content))
        .await
        .map_err(|e| format!("新建文件异常: {e}"))?
}

#[tauri::command]
pub async fn write_workspace_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    session_id: String,
    path: String,
    content: String,
) -> Result<String, String> {
    let (workspace, allowlist) = crate::commands::panel_context(&state, &session_id)?;
    // 覆盖已有文件需要审批；新建由 create_workspace_file 负责
    let exists = {
        let w = workspace.clone();
        let a = allowlist.clone();
        let p = path.clone();
        tokio::task::spawn_blocking(move || {
            scope_for(w, a)
                .ok()
                .and_then(|scope| crate::tools::resolve_path(&scope, &p).ok())
                .map(|t| t.exists())
                .unwrap_or(false)
        })
        .await
        .unwrap_or(false)
    };
    if exists {
        require_ui_approval(
            &app,
            state.inner(),
            &session_id,
            "write_file",
            &format!("覆盖写入 /{}", path.trim_start_matches('/')),
            &format!("覆盖文件 /{}", path.trim_start_matches('/')),
            "覆盖工作区文件需要确认",
        )
        .await?;
    }
    tokio::task::spawn_blocking(move || write_blocking(workspace, allowlist, &path, &content))
        .await
        .map_err(|e| format!("写入文件异常: {e}"))?
}

#[tauri::command]
pub async fn rename_workspace_entry(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    session_id: String,
    path: String,
    new_name: String,
) -> Result<String, String> {
    let (workspace, allowlist) = crate::commands::panel_context(&state, &session_id)?;
    require_ui_approval(
        &app,
        state.inner(),
        &session_id,
        "rename_file",
        &format!("/{} → {}", path.trim_start_matches('/'), new_name),
        &format!("重命名 /{} 为 {}", path.trim_start_matches('/'), new_name),
        "重命名工作区条目需要确认",
    )
    .await?;
    tokio::task::spawn_blocking(move || rename_blocking(workspace, allowlist, &path, &new_name))
        .await
        .map_err(|e| format!("重命名异常: {e}"))?
}

#[tauri::command]
pub async fn delete_workspace_entry(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    session_id: String,
    path: String,
) -> Result<(), String> {
    let (workspace, allowlist) = crate::commands::panel_context(&state, &session_id)?;
    require_ui_approval(
        &app,
        state.inner(),
        &session_id,
        "delete_file",
        &format!("/{}", path.trim_start_matches('/')),
        &format!("删除 /{}", path.trim_start_matches('/')),
        "删除工作区条目不可撤销，需要确认",
    )
    .await?;
    tokio::task::spawn_blocking(move || delete_blocking(workspace, allowlist, &path))
        .await
        .map_err(|e| format!("删除异常: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "aura-wb-{}-{}-{}",
            tag,
            std::process::id(),
            next_request_id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn search_matches_text_case_insensitively_and_skips_binary() {
        let ws = temp_dir("search");
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(ws.join("src/a.ts"), "const Foo = 1;\nlet bar = 2;\n").unwrap();
        std::fs::write(ws.join("bin.dat"), b"foo\0bar").unwrap();
        let hits = search_blocking(ws.clone(), vec![], "foo", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "/src/a.ts");
        assert_eq!(hits[0].line, 1);
        assert!(hits[0].snippet.contains("Foo"));
        let _ = std::fs::remove_dir_all(ws);
    }

    #[test]
    fn create_rename_delete_roundtrip_and_guards() {
        let ws = temp_dir("ops");
        let p = create_blocking(ws.clone(), vec![], "/docs/a.md", "hello").unwrap();
        assert_eq!(p, "/docs/a.md");
        assert!(create_blocking(ws.clone(), vec![], "/docs/a.md", "x").is_err());
        let renamed = rename_blocking(ws.clone(), vec![], "/docs/a.md", "b.md").unwrap();
        assert_eq!(renamed, "/docs/b.md");
        assert!(rename_blocking(ws.clone(), vec![], "/docs/b.md", "../x").is_err());
        assert!(delete_blocking(ws.clone(), vec![], "/").is_err());
        delete_blocking(ws.clone(), vec![], "/docs/b.md").unwrap();
        assert!(!ws.join("docs/b.md").exists());
        let _ = std::fs::remove_dir_all(ws);
    }

    #[test]
    fn rejects_paths_outside_workspace() {
        let ws = temp_dir("scope");
        assert!(create_blocking(ws.clone(), vec![], "C:/Windows/evil.txt", "x").is_err());
        assert!(delete_blocking(ws.clone(), vec![], "../outside.txt").is_err());
        let _ = std::fs::remove_dir_all(ws);
    }

    #[test]
    fn list_documents_filters_extensions_and_sorts_recent_first() {
        let ws = temp_dir("docs");
        std::fs::create_dir_all(ws.join("notes")).unwrap();
        std::fs::write(ws.join("notes/old.md"), "old doc").unwrap();
        std::fs::write(ws.join("data.xlsx"), "binary").unwrap();
        std::fs::write(ws.join("ignore.rs"), "code").unwrap();
        std::fs::write(ws.join(".hidden.md"), "hidden").unwrap();
        let docs = list_documents_blocking(ws.clone(), vec![], 50).unwrap();
        let names: Vec<&str> = docs.iter().map(|d| d.name.as_str()).collect();
        assert!(names.contains(&"old.md"));
        assert!(names.contains(&"data.xlsx"));
        assert!(!names.contains(&"ignore.rs"));
        assert!(!names.contains(&".hidden.md"));
        assert!(docs.iter().all(|d| d.path.starts_with('/')));
        assert_eq!(
            docs.iter().find(|d| d.name == "old.md").unwrap().path,
            "/notes/old.md"
        );
        let _ = std::fs::remove_dir_all(ws);
    }

    #[test]
    fn list_documents_covers_office_artifacts_and_skips_heavy_dirs() {
        let ws = temp_dir("office");
        std::fs::create_dir_all(ws.join("node_modules")).unwrap();
        std::fs::write(ws.join("report.pdf"), "%PDF-1.4").unwrap();
        std::fs::write(ws.join("memo.docx"), "PK").unwrap();
        std::fs::write(ws.join("slides.pptx"), "PK").unwrap();
        std::fs::write(ws.join("image.png"), "png").unwrap();
        std::fs::write(ws.join("node_modules/hidden.md"), "code").unwrap();

        let docs = list_documents_blocking(ws.clone(), vec![], 50).unwrap();
        let names: Vec<&str> = docs.iter().map(|d| d.name.as_str()).collect();
        assert!(names.contains(&"report.pdf"));
        assert!(names.contains(&"memo.docx"));
        assert!(names.contains(&"slides.pptx"));
        assert!(!names.contains(&"image.png"));
        assert!(!names.contains(&"hidden.md"));
        let _ = std::fs::remove_dir_all(ws);
    }

    #[test]
    fn approval_timeout_is_reject() {
        // 只验证超时常量语义存在；真实等待由命令层覆盖
        assert!(Duration::from_millis(1) < APPROVAL_TIMEOUT);
    }
}
