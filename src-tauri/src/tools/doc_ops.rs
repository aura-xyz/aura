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
