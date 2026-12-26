//! 办公文档解析工具（v0.9.0 Aura Work）。
//!
//! 模型调用 `parse_document` 读取工作区/授权目录内的 txt/md/docx/xlsx/pdf。
//! 路径校验沿用 [`resolve_path`] + [`ensure_allowed`]，与其它读工具同一套沙盒；
//! 具体格式解析在 [`crate::docparse`]。

use serde_json::Value;

use super::{display_path, ensure_read_allowed, resolve_path, scope::AccessScope, ToolOutput};

/// `parse_document` 的工具执行体。
pub fn parse_document(scope: &AccessScope, args: &Value) -> Result<ToolOutput, String> {
    let path = args
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if path.is_empty() {
        return Err("缺少参数 `path` 或类型错误".into());
    }
    let resolved = resolve_path(scope, path)?;
    let allowed = ensure_read_allowed(scope, &resolved)?;
    let doc = crate::docparse::parse_document_file(&allowed)?;

    let mut result = format!(
        "文档：{}（{}，{} 字节）\n",
        doc.name, doc.kind, doc.size
    );
    if !doc.text.trim().is_empty() {
        result.push_str(&doc.text);
    }
    if let Some(tables) = doc.tables.as_deref().filter(|t| !t.trim().is_empty()) {
        if !result.ends_with('\n') {
            result.push('\n');
        }
        result.push_str("\n");
        result.push_str(tables);
    }
    if doc.meta.truncated {
        result.push_str(&format!(
            "\n\n（内容过长已截断，原始约 {} 字；如需更多内容请用 read_file 指定行区间读取）",
            doc.meta.original_chars
        ));
    }

    Ok(ToolOutput {
        label: format!("Parse {}", display_path(path)),
        result,
        diff: None,
    })
}


#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    fn tmp(case: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "aura_doc_ops_test_{}_{}",
            std::process::id(),
            case
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parse_document_tool_reads_inside_workspace() {
        let ws = tmp("inside");
        std::fs::write(ws.join("plan.md"), "# 周报\n本周完成项").unwrap();
        let scope = AccessScope::workspace_only(ws.clone()).unwrap();

        let out = parse_document(&scope, &json!({"path": "plan.md"})).unwrap();
        assert!(out.result.contains("# 周报"), "got: {}", out.result);
        assert!(out.result.contains("本周完成项"));
        assert_eq!(out.label, "Parse plan.md");
    }

    #[test]
    fn parse_document_tool_rejects_paths_outside_scope() {
        let ws = tmp("scope_ws");
        let outside = tmp("scope_outside");
        std::fs::write(ws.join("note.md"), "允许访问").unwrap();
        std::fs::write(outside.join("secret.md"), "越权内容").unwrap();
        let scope = AccessScope::workspace_only(ws.clone()).unwrap();

        // 相对目录回溯直接拒绝
        let err = parse_document(&scope, &json!({"path": "../secret.md"})).unwrap_err();
        assert!(err.contains("..") || err.contains("范围"), "got: {err}");

        // 绝对路径不在工作区/白名单内同样拒绝
        let abs = crate::paths::display(&outside.join("secret.md"));
        let err = parse_document(&scope, &json!({"path": abs})).unwrap_err();
        assert!(!err.is_empty(), "越界路径应返回可读错误");
        assert!(!err.contains("越权内容"));

        // 加入白名单后可读
        let with_extra = AccessScope::new(ws, vec![outside.clone()]).unwrap();
        let out = parse_document(&with_extra, &json!({"path": abs})).unwrap();
        assert!(out.result.contains("越权内容"));
    }

    #[test]
    fn parse_document_tool_returns_readable_errors() {
        let ws = tmp("errors");
        std::fs::write(ws.join("bad.exe"), "x").unwrap();
        std::fs::write(ws.join("broken.docx"), "not a zip").unwrap();
        let scope = AccessScope::workspace_only(ws).unwrap();

        let err = parse_document(&scope, &json!({"path": "bad.exe"})).unwrap_err();
        assert!(err.contains("不支持的文档格式"), "got: {err}");
        let err = parse_document(&scope, &json!({"path": "broken.docx"})).unwrap_err();
        assert!(err.contains("Office") || err.contains("损坏"), "got: {err}");
    }
}
