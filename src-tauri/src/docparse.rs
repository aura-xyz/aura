//! 本地办公文档解析（v0.9.0 Aura Work 第一阶段）。
//!
//! 支持 `.txt / .md / .docx / .xlsx / .pdf`：
//! - 纯文本 / Markdown：直接读取（带 BOM 去除与 UTF-8 容错）；
//! - DOCX：`zip` 解包 + `quick-xml` 提取 `word/document.xml` 段落文本；
//! - XLSX：`calamine` 读取各工作表并渲染成 Markdown 表格；
//! - PDF：`pdf-extract` 提取文本层。
//!
//! 所有解析都只读：不修改源文件。输出统一做大小/字符数限制，超长截断并
//! 在 `meta.truncated` 标记，避免把整本手册灌进模型上下文。

use std::fs::File;
use std::io::Read;
use std::path::Path;

use serde::Serialize;

/// 单文件大小上限（20 MiB），超过直接拒绝，避免把大文件读进内存。
pub const MAX_DOC_BYTES: u64 = 20 * 1024 * 1024;
/// 返回的正文最大字符数（不含表格单独计量时的总预算）。
pub const MAX_DOC_CHARS: usize = 12_000;
/// ZIP 解压后总大小上限，防 zip 炸弹。
const MAX_ZIP_UNCOMPRESSED: u64 = 64 * 1024 * 1024;
const MAX_ZIP_ENTRIES: usize = 2_000;
/// XLSX 单表最多输出的行 / 列。
const MAX_TABLE_ROWS: usize = 200;
const MAX_TABLE_COLS: usize = 30;

/// 支持的文档扩展名（小写，不含点）。
pub const DOC_EXTENSIONS: &[&str] = &["txt", "md", "markdown", "docx", "xlsx", "pdf"];

/// 解析元信息。
#[derive(Debug, Clone, Serialize, Default)]
pub struct DocMeta {
    /// 正文或表格是否被截断。
    pub truncated: bool,
    /// 截断前的总字符数（正文 + 表格）。
    pub original_chars: usize,
    /// XLSX 的工作表名列表。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sheets: Option<Vec<String>>,
}

/// `parse_document` 的返回结构（与设计文档 `{ kind, text, tables?, meta }` 对齐）。
#[derive(Debug, Clone, Serialize)]
pub struct ParsedDocument {
    /// 文档类型：`text` / `markdown` / `docx` / `xlsx` / `pdf`
    pub kind: String,
    /// 文件名（不含目录）
    pub name: String,
    /// 文件字节大小
    pub size: u64,
    /// 提取的正文（已截断）
    pub text: String,
    /// XLSX 等表格转换出的 Markdown 表格（可选）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tables: Option<String>,
    /// 元信息
    pub meta: DocMeta,
}

/// 按字符数截断，返回 `(截断后的文本, 是否截断, 原始字符数)`。
fn truncate_chars(raw: &str, max: usize) -> (String, bool, usize) {
    let total = raw.chars().count();
    if total <= max {
        return (raw.to_string(), false, total);
    }
    let head: String = raw.chars().take(max).collect();
    (head, true, total)
}

fn extension_of(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

fn kind_of(ext: &str) -> &'static str {
    match ext {
        "txt" => "text",
        "md" | "markdown" => "markdown",
        "docx" => "docx",
        "xlsx" => "xlsx",
        "pdf" => "pdf",
        _ => "text",
    }
}

/// 解析一个本地文档文件。路径应已由调用方解析（工具层走 AccessScope，前端命令由用户选定）。
pub fn parse_document_file(path: &Path) -> Result<ParsedDocument, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("无法读取文件信息：{e}"))?;
    if !meta.is_file() {
        return Err("该路径不是文件".into());
    }
    let ext = extension_of(path);
    if !DOC_EXTENSIONS.contains(&ext.as_str()) {
        return Err(format!(
            "不支持的文档格式：.{}（支持 txt / md / docx / xlsx / pdf）",
            if ext.is_empty() { "无扩展名" } else { &ext }
        ));
    }
    if meta.len() > MAX_DOC_BYTES {
        return Err(format!(
            "文件过大（{:.1} MB），单个文档上限为 {} MB",
            meta.len() as f64 / (1024.0 * 1024.0),
            MAX_DOC_BYTES / (1024 * 1024)
        ));
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("文档")
        .to_string();

    let kind = kind_of(&ext);
    let (text, tables, sheets) = match ext.as_str() {
        "txt" | "md" | "markdown" => (read_plain_text(path)?, None, None),
        "docx" => (read_docx(path)?, None, None),
        "xlsx" => {
            let (summary, tables, sheets) = read_xlsx(path)?;
            (summary, tables, Some(sheets))
        }
        "pdf" => (read_pdf(path)?, None, None),
        _ => unreachable!("extension already validated"),
    };

    let original_chars = text.chars().count() + tables.as_deref().map_or(0, |t| t.chars().count());
    let (text, text_cut, _) = truncate_chars(&text, MAX_DOC_CHARS);
    let mut truncated = text_cut;
    let tables = match tables {
        Some(t) if !t.trim().is_empty() => {
            let remaining = MAX_DOC_CHARS.saturating_sub(text.chars().count());
            let (cut, was_cut, _) = truncate_chars(&t, remaining.max(2_000));
            if was_cut {
                truncated = true;
            }
            Some(cut)
        }
        _ => None,
    };

    Ok(ParsedDocument {
        kind: kind.to_string(),
        name,
        size: meta.len(),
        text,
        tables,
        meta: DocMeta {
            truncated,
            original_chars,
            sheets,
        },
    })
}

/// 纯文本 / Markdown：按 UTF-8 容错读入并去掉 BOM。
fn read_plain_text(path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("读取文件失败：{e}"))?;
    let text = String::from_utf8_lossy(&bytes);
    Ok(text.trim_start_matches('\u{feff}').to_string())
}

/// 打开 zip 并校验条目数量与解压总量（防 zip 炸弹）。
fn open_zip(path: &Path) -> Result<zip::ZipArchive<File>, String> {
    let file = File::open(path).map_err(|e| format!("打开文件失败：{e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("压缩结构损坏：{e}"))?;
    if archive.len() > MAX_ZIP_ENTRIES {
        return Err("文档内部条目过多，已拒绝解析".into());
    }
    let mut total: u64 = 0;
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index_raw(i) {
            total = total.saturating_add(entry.size());
            if total > MAX_ZIP_UNCOMPRESSED {
                return Err("文档解压后体积过大，已拒绝解析".into());
            }
        }
    }
    Ok(archive)
}

/// 从 zip 中读取指定条目为 UTF-8 文本。
fn read_zip_text(archive: &mut zip::ZipArchive<File>, name: &str) -> Result<String, String> {
    let mut file = archive
        .by_name(name)
        .map_err(|_| format!("文档缺少内部文件 {name}"))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|e| format!("读取内部文件失败：{e}"))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// DOCX：提取 `word/document.xml` 中每个 `w:p` 段落的文本。
fn read_docx(path: &Path) -> Result<String, String> {
    let mut archive = open_zip(path)?;
    let xml = read_zip_text(&mut archive, "word/document.xml")?;

    let mut reader = quick_xml::Reader::from_str(&xml);
    let mut paras: Vec<String> = Vec::new();
    let mut para = String::new();
    let mut in_text = false;

    loop {
        match reader.read_event() {
            Ok(quick_xml::events::Event::Start(e)) => match e.local_name().as_ref() {
                "p" => {
                    para.clear();
                }
                "t" => in_text = true,
                "tab" => para.push('\t'),
                "br" | "cr" => para.push('\n'),
                _ => {}
            },
            Ok(quick_xml::events::Event::Empty(e)) => match e.local_name().as_ref() {
                "tab" => para.push('\t'),
                "br" | "cr" => para.push('\n'),
                _ => {}
            },
            Ok(quick_xml::events::Event::Text(e)) => {
                if in_text {
                    para.push_str(&e.into_inner());
                }
            }
            Ok(quick_xml::events::Event::CData(e)) => {
                if in_text {
                    para.push_str(&e.into_inner());
                }
            }
            Ok(quick_xml::events::Event::GeneralRef(e)) => {
                if in_text {
                    if let Ok(Some(c)) = e.resolve_char_ref() {
                        para.push(c);
                    }
                }
            }
            Ok(quick_xml::events::Event::End(e)) => match e.local_name().as_ref() {
                "t" => in_text = false,
                "p" => {
                    in_text = false;
                    let trimmed = para.trim();
                    if !trimmed.is_empty() {
                        paras.push(trimmed.to_string());
                    }
                    para.clear();
                }
                _ => {}
            },
            Ok(quick_xml::events::Event::Eof) => break,
            Err(e) => return Err(format!("DOCX 结构解析失败：{e}")),
            _ => {}
        }
    }

    let out = paras.join("\n");
    if out.trim().is_empty() {
        return Err("文档中没有可提取的文本".into());
    }
    Ok(out)
}

/// XLSX：逐个工作表渲染为 Markdown 表格，返回 `(摘要文本, 表格 Markdown, 表名列表)`。
fn read_xlsx(path: &Path) -> Result<(String, Option<String>, Vec<String>), String> {
    use calamine::{open_workbook_auto, Reader};

    let mut workbook =
        open_workbook_auto(path).map_err(|e| format!("无法打开表格文件：{e}"))?;
    let sheets = workbook.sheet_names();
    let mut summary_lines: Vec<String> = Vec::new();
    let mut table_blocks: Vec<String> = Vec::new();

    for sheet in &sheets {
        let range = match workbook.worksheet_range(sheet) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let mut rows: Vec<Vec<String>> = Vec::new();
        let mut width = 0usize;
        for row in range.rows() {
            if rows.len() >= MAX_TABLE_ROWS {
                break;
            }
            let cells: Vec<String> = row
                .iter()
                .take(MAX_TABLE_COLS)
                .map(|c| {
                    c.to_string()
                        .replace('|', "\\|")
                        .replace(['\r', '\n'], " ")
                        .trim()
                        .to_string()
                })
                .collect();
            if cells.iter().all(|c| c.is_empty()) {
                continue;
            }
            width = width.max(cells.len());
            rows.push(cells);
        }
        if rows.is_empty() {
            continue;
        }
        let col_count = width.min(MAX_TABLE_COLS).max(1);
        summary_lines.push(format!(
            "工作表「{}」：{} 行 × {} 列",
            sheet,
            rows.len(),
            col_count
        ));
        let mut md = String::new();
        md.push_str(&format!("### {sheet}\n\n"));
        for (i, row) in rows.iter().enumerate() {
            let mut cells: Vec<String> = row.clone();
            cells.resize(col_count, String::new());
            md.push_str("| ");
            md.push_str(&cells.join(" | "));
            md.push_str(" |\n");
            if i == 0 {
                md.push('|');
                for _ in 0..col_count {
                    md.push_str(" --- |");
                }
                md.push('\n');
            }
        }
        table_blocks.push(md);
    }

    if summary_lines.is_empty() && table_blocks.is_empty() {
        return Err("表格中没有可提取的数据".into());
    }
    let tables = if table_blocks.is_empty() {
        None
    } else {
        Some(table_blocks.join("\n"))
    };
    Ok((summary_lines.join("\n"), tables, sheets))
}

/// PDF：提取文本层（扫描版无文本层时返回可理解的错误）。
fn read_pdf(path: &Path) -> Result<String, String> {
    let text = pdf_extract::extract_text(path).map_err(|e| format!("PDF 解析失败：{e}"))?;
    let cleaned = text.trim().to_string();
    if cleaned.is_empty() {
        return Err("未从 PDF 中提取到文本（可能是扫描版或纯图片 PDF）".into());
    }
    Ok(cleaned)
}

/// 前端附件条调用的 Tauri 命令：解析用户选择的本地文档。
#[tauri::command]
pub async fn parse_document(path: String) -> Result<ParsedDocument, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        return Err("路径不能为空".into());
    }
    tauri::async_runtime::spawn_blocking(move || parse_document_file(Path::new(&trimmed)))
        .await
        .map_err(|e| format!("解析任务失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn temp_path(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("aura-docparse-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(name)
    }

    fn write_minimal_docx(path: &Path) {
        let file = File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        zip.start_file("word/document.xml", opts).unwrap();
        zip.write_all(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>Hello </w:t></w:r><w:r><w:t>DOCX</w:t></w:r></w:p>
<w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p>
</w:body></w:document>"#.as_bytes(),
        )
        .unwrap();
        zip.finish().unwrap();
    }

    fn write_minimal_xlsx(path: &Path) {
        let file = File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        zip.start_file("[Content_Types].xml", opts).unwrap();
        zip.write_all(r#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#.as_bytes()).unwrap();
        zip.start_file("_rels/.rels", opts).unwrap();
        zip.write_all(r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#.as_bytes()).unwrap();
        zip.start_file("xl/workbook.xml", opts).unwrap();
        zip.write_all(r#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
</workbook>"#.as_bytes()).unwrap();
        zip.start_file("xl/_rels/workbook.xml.rels", opts).unwrap();
        zip.write_all(r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>"#.as_bytes()).unwrap();
        zip.start_file("xl/worksheets/sheet1.xml", opts).unwrap();
        zip.write_all(r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>名称</t></is></c><c r="B1" t="inlineStr"><is><t>数量</t></is></c></row>
<row r="2"><c r="A2" t="inlineStr"><is><t>苹果</t></is></c><c r="B2"><v>3</v></c></row>
</sheetData>
</worksheet>"#.as_bytes()).unwrap();
        zip.finish().unwrap();
    }

    #[test]
    fn parses_text_and_markdown_with_kind() {
        let txt = temp_path("note.txt");
        std::fs::write(&txt, "\u{feff}你好，办公文档").unwrap();
        let doc = parse_document_file(&txt).unwrap();
        assert_eq!(doc.kind, "text");
        assert_eq!(doc.name, "note.txt");
        assert_eq!(doc.text, "你好，办公文档");
        assert!(!doc.meta.truncated);

        let md = temp_path("plan.md");
        std::fs::write(&md, "# 标题\n正文").unwrap();
        let doc = parse_document_file(&md).unwrap();
        assert_eq!(doc.kind, "markdown");
        assert!(doc.text.contains("# 标题"));
    }

    #[test]
    fn truncates_long_input_and_reports_meta() {
        let p = temp_path("long.txt");
        std::fs::write(&p, "字".repeat(MAX_DOC_CHARS + 50)).unwrap();
        let doc = parse_document_file(&p).unwrap();
        assert_eq!(doc.text.chars().count(), MAX_DOC_CHARS);
        assert!(doc.meta.truncated);
        assert_eq!(doc.meta.original_chars, MAX_DOC_CHARS + 50);
    }

    #[test]
    fn rejects_unsupported_extension_and_missing_file() {
        let p = temp_path("bad.exe");
        std::fs::write(&p, "x").unwrap();
        let err = parse_document_file(&p).unwrap_err();
        assert!(err.contains("不支持的文档格式"));
        let err = parse_document_file(&temp_path("missing.txt")).unwrap_err();
        assert!(err.contains("无法读取文件信息"));
    }

    #[test]
    fn parses_docx_paragraphs() {
        let p = temp_path("sample.docx");
        write_minimal_docx(&p);
        let doc = parse_document_file(&p).unwrap();
        assert_eq!(doc.kind, "docx");
        assert!(doc.text.contains("Hello DOCX"), "got: {}", doc.text);
        assert!(doc.text.contains("Second paragraph"));
    }

    #[test]
    fn parses_xlsx_into_markdown_tables() {
        let p = temp_path("sample.xlsx");
        write_minimal_xlsx(&p);
        let doc = parse_document_file(&p).unwrap();
        assert_eq!(doc.kind, "xlsx");
        assert!(doc.text.contains("Sheet1"), "summary: {}", doc.text);
        let tables = doc.tables.expect("xlsx should produce tables");
        assert!(tables.contains("| 名称 | 数量 |"));
        assert!(tables.contains("| --- | --- |"));
        assert!(tables.contains("| 苹果 | 3 |"));
        assert_eq!(doc.meta.sheets.as_deref(), Some(&["Sheet1".to_string()][..]));
    }

    #[test]
    fn invalid_pdf_returns_readable_error() {
        let p = temp_path("broken.pdf");
        std::fs::write(&p, b"not a pdf").unwrap();
        let err = parse_document_file(&p).unwrap_err();
        assert!(err.contains("PDF"), "unexpected: {err}");
    }
}
