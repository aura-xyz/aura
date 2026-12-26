//! 本地办公文档解析（v0.9.0 Aura Work 第一阶段；v0.10.0 第 2 批加固）。
//!
//! 支持 `.txt / .md / .docx / .xlsx / .pdf`：
//! - 纯文本 / Markdown：直接读取（带 BOM 去除与 UTF-8 容错）；
//! - DOCX：`zip` 解包 + `quick-xml` 提取 `word/document.xml` 段落文本；
//! - XLSX：`calamine` 读取各工作表并渲染成 Markdown 表格；
//! - PDF：`pdf-extract` 提取文本层。
//!
//! 所有解析都只读：不修改源文件。输出统一做大小/字符数限制，超长截断并
//! 在 `meta.truncated` 标记，避免把整本手册灌进模型上下文。
//!
//! 安全边界（v0.10.0 第 2 批）：
//! - 文件大小上限（默认 20 MiB），读取过程也按上限截断；
//! - ZIP 解压总大小 / 条目数上限（防 zip bomb），实际解压读取同样受限；
//! - 解析整体超时（默认 15 秒），循环内检查截止时间，PDF 解析在线程内限时等待；
//! - 加密 / 损坏 / 旧版 OLE 格式给出可读错误，不静默产出空内容；
//! - 模型工具入口走 `AccessScope`（工作区 + 路径白名单），前端命令入口拒绝
//!   系统目录与密钥目录；解析过程不执行任何脚本。

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;

/// 单文件大小上限（20 MiB），超过直接拒绝，避免把大文件读进内存。
pub const MAX_DOC_BYTES: u64 = 20 * 1024 * 1024;
/// 返回的正文最大字符数（不含表格单独计量时的总预算）。
pub const MAX_DOC_CHARS: usize = 12_000;
/// ZIP 解压后总大小上限，防 zip 炸弹。
pub const MAX_ZIP_UNCOMPRESSED: u64 = 64 * 1024 * 1024;
const MAX_ZIP_ENTRIES: usize = 2_000;
/// 单次解析总超时。
pub const MAX_PARSE_TIME: Duration = Duration::from_secs(15);
/// XLSX 单表最多输出的行 / 列。
const MAX_TABLE_ROWS: usize = 200;
const MAX_TABLE_COLS: usize = 30;
/// 压缩包内单个条目的读取缓冲。
const READ_CHUNK: usize = 64 * 1024;

/// 支持的文档扩展名（小写，不含点）。
pub const DOC_EXTENSIONS: &[&str] = &["txt", "md", "markdown", "docx", "xlsx", "pdf"];

/// 解析边界配置。默认值即线上策略；单测可传入自定义上限验证边界。
#[derive(Debug, Clone)]
pub struct ParseLimits {
    pub max_file_bytes: u64,
    pub max_uncompressed_bytes: u64,
    pub max_zip_entries: usize,
    pub max_chars: usize,
    pub timeout: Duration,
}

impl Default for ParseLimits {
    fn default() -> Self {
        Self {
            max_file_bytes: MAX_DOC_BYTES,
            max_uncompressed_bytes: MAX_ZIP_UNCOMPRESSED,
            max_zip_entries: MAX_ZIP_ENTRIES,
            max_chars: MAX_DOC_CHARS,
            timeout: MAX_PARSE_TIME,
        }
    }
}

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

fn human_bytes(n: u64) -> String {
    if n >= 1024 * 1024 {
        format!("{:.1} MB", n as f64 / (1024.0 * 1024.0))
    } else if n >= 1024 {
        format!("{:.1} KB", n as f64 / 1024.0)
    } else {
        format!("{n} B")
    }
}

fn too_large_error(actual: u64, max: u64) -> String {
    format!(
        "文件过大（{}），单个文档上限为 {}",
        human_bytes(actual),
        human_bytes(max)
    )
}

fn describe_timeout(timeout: Duration) -> String {
    if timeout.as_secs() > 0 {
        format!("{} 秒", timeout.as_secs())
    } else if timeout.as_millis() > 0 {
        format!("{} 毫秒", timeout.as_millis())
    } else {
        "0 秒".to_string()
    }
}

/// 解析截止时间：所有循环都调用 [`Deadline::check`]，避免复杂文件长时间占用。
struct Deadline {
    started: Instant,
    timeout: Duration,
}

impl Deadline {
    fn new(timeout: Duration) -> Self {
        Self {
            started: Instant::now(),
            timeout,
        }
    }

    fn remaining(&self) -> Duration {
        self.timeout.saturating_sub(self.started.elapsed())
    }

    fn check(&self) -> Result<(), String> {
        if self.started.elapsed() >= self.timeout {
            Err(format!(
                "解析超时（超过 {}），文件可能过于复杂或已损坏",
                describe_timeout(self.timeout)
            ))
        } else {
            Ok(())
        }
    }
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

/// 解析一个本地文档文件（使用默认边界）。路径应已由调用方解析
/// （工具层走 AccessScope，前端命令由用户选定并做危险目录判定）。
pub fn parse_document_file(path: &Path) -> Result<ParsedDocument, String> {
    parse_document_file_with_limits(path, &ParseLimits::default())
}

/// 按自定义边界解析本地文档（单测验证超时/大小/解压上限用）。
pub fn parse_document_file_with_limits(
    path: &Path,
    limits: &ParseLimits,
) -> Result<ParsedDocument, String> {
    let deadline = Deadline::new(limits.timeout);
    deadline.check()?;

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
    if meta.len() > limits.max_file_bytes {
        return Err(too_large_error(meta.len(), limits.max_file_bytes));
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("文档")
        .to_string();

    let kind = kind_of(&ext);
    let (text, tables, sheets, format_limited) = match ext.as_str() {
        "txt" | "md" | "markdown" => (read_plain_text(path, limits, &deadline)?, None, None, false),
        "docx" => (read_docx(path, limits, &deadline)?, None, None, false),
        "xlsx" => {
            let (summary, tables, sheets, limited) = read_xlsx(path, limits, &deadline)?;
            (summary, tables, Some(sheets), limited)
        }
        "pdf" => (read_pdf(path, limits, &deadline)?, None, None, false),
        _ => unreachable!("extension already validated"),
    };

    deadline.check()?;
    let original_chars =
        text.chars().count() + tables.as_deref().map_or(0, |t| t.chars().count());
    let (text, text_cut, _) = truncate_chars(&text, limits.max_chars);
    let mut truncated = text_cut || format_limited;
    let tables = match tables {
        Some(t) if !t.trim().is_empty() => {
            let remaining = limits.max_chars.saturating_sub(text.chars().count());
            // 表格单独给一小块预算（默认 2000 字）；即使正文已占满也让 xlsx 至少有表头。
            let table_budget = remaining.max(limits.max_chars.min(2_000));
            let (cut, was_cut, _) = truncate_chars(&t, table_budget);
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
fn read_plain_text(
    path: &Path,
    limits: &ParseLimits,
    deadline: &Deadline,
) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("读取文件失败：{e}"))?;
    let mut bytes = Vec::new();
    let mut buf = [0u8; READ_CHUNK];
    loop {
        deadline.check()?;
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取文件失败：{e}"))?;
        if n == 0 {
            break;
        }
        if bytes.len() as u64 + n as u64 > limits.max_file_bytes {
            return Err(too_large_error(
                bytes.len() as u64 + n as u64,
                limits.max_file_bytes,
            ));
        }
        bytes.extend_from_slice(&buf[..n]);
    }
    let text = String::from_utf8_lossy(&bytes);
    Ok(text.trim_start_matches('\u{feff}').to_string())
}

/// OLE2 复合文档魔数：加密的 Office 文件与旧版 .doc/.xls 都是这个结构。
const OLE_MAGIC: &[u8; 8] = &[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];

fn is_ole_file(path: &Path) -> bool {
    let mut head = [0u8; 8];
    File::open(path)
        .and_then(|mut f| f.read_exact(&mut head))
        .map(|_| &head == OLE_MAGIC)
        .unwrap_or(false)
}

/// 打开 zip 并校验条目数量与解压总量（防 zip bomb）。
fn open_zip(
    path: &Path,
    limits: &ParseLimits,
    deadline: &Deadline,
) -> Result<zip::ZipArchive<File>, String> {
    deadline.check()?;
    if is_ole_file(path) {
        return Err(
            "文档已加密或为旧版 OLE 格式（如受密码保护的 Office 文件 / .doc / .xls），\
             请解密或另存为未加密的 docx/xlsx 后重试"
                .into(),
        );
    }
    let file = File::open(path).map_err(|e| format!("打开文件失败：{e}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| format!("文档结构损坏或不是有效的 Office 文档（可能已损坏）：{e}"))?;
    if archive.len() > limits.max_zip_entries {
        return Err(format!(
            "文档内部条目过多（{} 项，上限 {}），已拒绝解析",
            archive.len(),
            limits.max_zip_entries
        ));
    }
    let mut total: u64 = 0;
    for i in 0..archive.len() {
        deadline.check()?;
        if let Ok(entry) = archive.by_index_raw(i) {
            total = total.saturating_add(entry.size());
            if total > limits.max_uncompressed_bytes {
                return Err(format!(
                    "文档解压后体积超过上限（{}），已拒绝解析（可能为压缩炸弹）",
                    human_bytes(limits.max_uncompressed_bytes)
                ));
            }
        }
    }
    Ok(archive)
}

/// 从 zip 中读取指定条目为 UTF-8 文本，实际解压字节同样受上限与超时约束。
fn read_zip_text(
    archive: &mut zip::ZipArchive<File>,
    name: &str,
    limits: &ParseLimits,
    deadline: &Deadline,
) -> Result<String, String> {
    deadline.check()?;
    let file = archive
        .by_name(name)
        .map_err(|_| format!("文档缺少内部文件 {name}（可能不是有效的 Office 文档）"))?;
    if file.size() > limits.max_uncompressed_bytes {
        return Err(format!(
            "文档解压后体积超过上限（{}），已拒绝解析（可能为压缩炸弹）",
            human_bytes(limits.max_uncompressed_bytes)
        ));
    }
    let mut reader = file.take(limits.max_uncompressed_bytes.saturating_add(1));
    let mut bytes = Vec::new();
    let mut buf = [0u8; READ_CHUNK];
    loop {
        deadline.check()?;
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("解压内部文件失败：{e}"))?;
        if n == 0 {
            break;
        }
        if bytes.len() as u64 + n as u64 > limits.max_uncompressed_bytes {
            return Err(format!(
                "文档解压后体积超过上限（{}），已拒绝解析（可能为压缩炸弹）",
                human_bytes(limits.max_uncompressed_bytes)
            ));
        }
        bytes.extend_from_slice(&buf[..n]);
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// DOCX：提取 `word/document.xml` 中每个 `w:p` 段落的文本。
fn read_docx(path: &Path, limits: &ParseLimits, deadline: &Deadline) -> Result<String, String> {
    let mut archive = open_zip(path, limits, deadline)?;
    let xml = read_zip_text(&mut archive, "word/document.xml", limits, deadline)?;
    drop(archive);

    let mut reader = quick_xml::Reader::from_str(&xml);
    let mut paras: Vec<String> = Vec::new();
    let mut para = String::new();
    let mut in_text = false;
    let mut events: usize = 0;

    loop {
        if events % 1024 == 0 {
            deadline.check()?;
        }
        events += 1;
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
            Err(e) => return Err(format!("DOCX 结构解析失败（文件可能已损坏）：{e}")),
            _ => {}
        }
    }

    let out = paras.join("\n");
    if out.trim().is_empty() {
        return Err("文档中没有可提取的文本（可能为空白文档或仅包含图片）".into());
    }
    Ok(out)
}

/// XLSX：逐个工作表渲染为 Markdown 表格，返回 `(摘要, 表格 Markdown, 表名列表, 是否受行列上限限制)`。
fn read_xlsx(
    path: &Path,
    limits: &ParseLimits,
    deadline: &Deadline,
) -> Result<(String, Option<String>, Vec<String>, bool), String> {
    use calamine::{open_workbook_auto, Reader};

    // calamine 内部自行解包：先按 zip 头校验条目数/解压总量/加密魔数，
    // 再交给它读取，避免压缩炸弹绕过我们自己的读取限制。
    {
        let _zip = open_zip(path, limits, deadline)?;
    }
    deadline.check()?;
    let mut workbook = open_workbook_auto(path)
        .map_err(|e| format!("无法打开表格文件（可能已损坏或加密）：{e}"))?;
    let sheets = workbook.sheet_names();
    let mut summary_lines: Vec<String> = Vec::new();
    let mut table_blocks: Vec<String> = Vec::new();
    let mut limited = false;

    for sheet in &sheets {
        deadline.check()?;
        let range = match workbook.worksheet_range(sheet) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let mut rows: Vec<Vec<String>> = Vec::new();
        let mut width = 0usize;
        for (row_idx, row) in range.rows().enumerate() {
            if row_idx % 64 == 0 {
                deadline.check()?;
            }
            if rows.len() >= MAX_TABLE_ROWS {
                limited = true;
                break;
            }
            if row.len() > MAX_TABLE_COLS {
                limited = true;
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
        return Err("表格中没有可提取的数据（可能为空表）".into());
    }
    let tables = if table_blocks.is_empty() {
        None
    } else {
        Some(table_blocks.join("\n"))
    };
    Ok((summary_lines.join("\n"), tables, sheets, limited))
}

struct PdfMarkers {
    has_header: bool,
    encrypted: bool,
}

/// 扫描 PDF 头与 `/Encrypt` 标记（流式读取，受大小上限与超时约束）。
fn scan_pdf_markers(
    path: &Path,
    limits: &ParseLimits,
    deadline: &Deadline,
) -> Result<PdfMarkers, String> {
    let mut file = File::open(path).map_err(|e| format!("打开 PDF 失败：{e}"))?;
    let mut buf = [0u8; READ_CHUNK];
    let mut total: u64 = 0;
    let mut has_header = false;
    let mut encrypted = false;
    let mut tail: Vec<u8> = Vec::new();
    let needle = b"/Encrypt";

    loop {
        deadline.check()?;
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取 PDF 失败：{e}"))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > limits.max_file_bytes {
            return Err(too_large_error(total, limits.max_file_bytes));
        }
        if total == n as u64 {
            // PDF 规范要求 %PDF- 出现在前 1024 字节内
            let head = &buf[..n.min(1024)];
            has_header = head
                .windows(b"%PDF-".len())
                .any(|w| w == b"%PDF-");
        }
        let mut scan = Vec::with_capacity(tail.len() + n);
        scan.extend_from_slice(&tail);
        scan.extend_from_slice(&buf[..n]);
        if scan.windows(needle.len()).any(|w| w == needle) {
            encrypted = true;
        }
        // 保留末尾 needle.len()-1 字节，处理跨块边界
        let keep = needle.len().saturating_sub(1);
        tail = scan[scan.len().saturating_sub(keep)..].to_vec();
    }

    Ok(PdfMarkers {
        has_header,
        encrypted,
    })
}

fn classify_pdf_error(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("encrypt") || lower.contains("password") {
        "PDF 已加密（受密码保护），请先解除密码保护后重试".into()
    } else {
        format!("PDF 解析失败（文件可能已损坏或格式不受支持）：{raw}")
    }
}

/// PDF：提取文本层（扫描版无文本层时返回可理解的错误）。
fn read_pdf(path: &Path, limits: &ParseLimits, deadline: &Deadline) -> Result<String, String> {
    deadline.check()?;
    let markers = scan_pdf_markers(path, limits, deadline)?;
    if !markers.has_header {
        return Err("PDF 解析失败：不是有效的 PDF 文件（可能已损坏）".into());
    }
    if markers.encrypted {
        return Err("PDF 已加密（受密码保护），请先解除密码保护后重试".into());
    }
    deadline.check()?;

    // pdf-extract 没有内部超时：放到独立线程里限时等待，避免损坏文件挂住解析。
    let remaining = deadline.remaining();
    let path_buf: PathBuf = path.to_path_buf();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let res = pdf_extract::extract_text(&path_buf)
            .map_err(|e| classify_pdf_error(&e.to_string()));
        let _ = tx.send(res);
    });
    let extracted = match rx.recv_timeout(remaining) {
        Ok(res) => res?,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            return Err(format!(
                "解析超时（超过 {}），PDF 文件可能过于复杂",
                describe_timeout(limits.timeout)
            ))
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            return Err("PDF 解析失败：解析任务异常退出".into())
        }
    };

    let cleaned = extracted.trim().to_string();
    if cleaned.is_empty() {
        return Err("未从 PDF 中提取到文本（可能是扫描版或纯图片 PDF）".into());
    }
    Ok(cleaned)
}

/// 校验前端传入的待解析路径：归一化 + 拒绝系统/密钥目录（含符号链接落到敏感目录）。
fn validate_parse_path(path: &str) -> Result<PathBuf, String> {
    let raw = path.trim();
    if raw.is_empty() {
        return Err("路径不能为空".into());
    }
    let normalized = crate::paths::normalize(raw)?;
    reject_dangerous_parse_path(&normalized)?;
    if let Ok(canon) = normalized.canonicalize() {
        reject_dangerous_parse_path(&canon)?;
        return Ok(canon);
    }
    Ok(normalized)
}

fn reject_dangerous_parse_path(path: &Path) -> Result<(), String> {
    if let crate::paths::Verdict::Reject { reason } = crate::paths::classify(path) {
        return Err(format!("不能解析该路径：{reason}"));
    }
    Ok(())
}

/// 前端附件条调用的 Tauri 命令：解析用户选择的本地文档。
///
/// 用户通过系统文件选择器 / 拖放显式选定文件，因此不要求文件位于工作区
/// 或路径白名单内（与「模型自主访问」的 `parse_document` 工具不同：工具
/// 入口仍严格走 `AccessScope`）。这里仍拒绝系统目录、密钥目录等硬拒路径。
#[tauri::command]
pub async fn parse_document(path: String) -> Result<ParsedDocument, String> {
    let target = validate_parse_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || parse_document_file(&target))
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

    fn write_xlsx_with_rows(path: &Path, data_rows: usize) {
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
        let mut sheet = String::from(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>名称</t></is></c><c r="B1" t="inlineStr"><is><t>数量</t></is></c></row>
"#,
        );
        for i in 0..data_rows {
            sheet.push_str(&format!(
                "<row r=\"{}\"><c r=\"A{}\" t=\"inlineStr\"><is><t>项目{}</t></is></c><c r=\"B{}\"><v>{}</v></c></row>\n",
                i + 2,
                i + 2,
                i + 1,
                i + 2,
                i + 1
            ));
        }
        sheet.push_str("</sheetData></worksheet>");
        zip.write_all(sheet.as_bytes()).unwrap();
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

    /// 生成最小有效 PDF（Helvetica 文本层），用于验证 PDF 成功解析路径。
    fn write_minimal_pdf(path: &Path) {
        let stream = "BT /F1 12 Tf 72 720 Td (Hello PDF 2026) Tj ET";
        let objects = vec![
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>".to_string(),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
            format!(
                "<< /Length {} >>\nstream\n{}\nendstream",
                stream.len(),
                stream
            ),
        ];

        let mut pdf = String::from("%PDF-1.4\n");
        let mut offsets: Vec<usize> = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf.push_str(&format!("{} 0 obj\n{}\nendobj\n", i + 1, body));
        }
        let xref_at = pdf.len();
        pdf.push_str(&format!("xref\n0 {}\n", objects.len() + 1));
        pdf.push_str("0000000000 65535 f \n");
        for off in &offsets {
            pdf.push_str(&format!("{off:010} 00000 n \n"));
        }
        pdf.push_str(&format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
            objects.len() + 1,
            xref_at
        ));
        std::fs::write(path, pdf).unwrap();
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
    fn rejects_file_over_size_limit() {
        let p = temp_path("over.txt");
        std::fs::write(&p, "0123456789").unwrap();
        let limits = ParseLimits {
            max_file_bytes: 4,
            ..ParseLimits::default()
        };
        let err = parse_document_file_with_limits(&p, &limits).unwrap_err();
        assert!(err.contains("文件过大"), "got: {err}");
        assert!(err.contains("上限"), "got: {err}");
    }

    #[test]
    fn rejects_timeout_budget_exhausted() {
        let p = temp_path("timeout.txt");
        std::fs::write(&p, "内容").unwrap();
        let limits = ParseLimits {
            timeout: Duration::ZERO,
            ..ParseLimits::default()
        };
        let err = parse_document_file_with_limits(&p, &limits).unwrap_err();
        assert!(err.contains("解析超时"), "got: {err}");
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
    fn rejects_corrupted_docx_and_xlsx() {
        let bad_docx = temp_path("broken.docx");
        std::fs::write(&bad_docx, "not a zip").unwrap();
        let err = parse_document_file(&bad_docx).unwrap_err();
        assert!(err.contains("结构损坏") || err.contains("Office"), "got: {err}");

        let bad_xlsx = temp_path("broken.xlsx");
        std::fs::write(&bad_xlsx, "not a zip").unwrap();
        let err = parse_document_file(&bad_xlsx).unwrap_err();
        assert!(err.contains("结构损坏") || err.contains("Office"), "got: {err}");
    }

    #[test]
    fn rejects_encrypted_office_and_pdf_with_readable_errors() {
        // 加密 OOXML 与旧版 .doc/.xls 都是 OLE2 复合文档
        let enc = temp_path("encrypted.docx");
        let mut ole = OLE_MAGIC.to_vec();
        ole.extend_from_slice(&[0u8; 64]);
        std::fs::write(&enc, ole).unwrap();
        let err = parse_document_file(&enc).unwrap_err();
        assert!(err.contains("已加密"), "got: {err}");

        // 带 /Encrypt 标记的 PDF 应在解析库前就被明确识别
        let pdf = temp_path("encrypted.pdf");
        std::fs::write(
            &pdf,
            b"%PDF-1.4\n1 0 obj\n<< /Filter /Standard >>\nendobj\ntrailer\n<< /Encrypt 2 0 R >>\n%%EOF\n",
        )
        .unwrap();
        let err = parse_document_file(&pdf).unwrap_err();
        assert!(err.contains("已加密"), "got: {err}");
    }

    #[test]
    fn rejects_zip_bomb_by_uncompressed_and_entry_limits() {
        let p = temp_path("bomb.docx");
        write_minimal_docx(&p);

        let limits = ParseLimits {
            max_uncompressed_bytes: 16,
            ..ParseLimits::default()
        };
        let err = parse_document_file_with_limits(&p, &limits).unwrap_err();
        assert!(err.contains("解压后体积超过上限"), "got: {err}");
        assert!(err.contains("压缩炸弹"), "got: {err}");

        let limits = ParseLimits {
            max_zip_entries: 0,
            ..ParseLimits::default()
        };
        let err = parse_document_file_with_limits(&p, &limits).unwrap_err();
        assert!(err.contains("条目过多"), "got: {err}");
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
        assert!(!doc.meta.truncated);
    }

    #[test]
    fn xlsx_row_limit_marks_truncated() {
        let p = temp_path("many_rows.xlsx");
        write_xlsx_with_rows(&p, MAX_TABLE_ROWS + 5);
        let doc = parse_document_file(&p).unwrap();
        assert!(doc.meta.truncated, "超过行上限应标记截断");
        let tables = doc.tables.expect("tables");
        assert!(tables.contains("### Sheet1"));
        assert!(!tables.contains("项目205"), "超出上限的行不应输出");
    }

    #[test]
    fn invalid_pdf_returns_readable_error() {
        let p = temp_path("broken.pdf");
        std::fs::write(&p, b"not a pdf").unwrap();
        let err = parse_document_file(&p).unwrap_err();
        assert!(err.contains("PDF"), "unexpected: {err}");
        assert!(err.contains("不是有效的 PDF"), "unexpected: {err}");
    }

    #[test]
    fn parses_pdf_text_layer() {
        let p = temp_path("sample.pdf");
        write_minimal_pdf(&p);
        let doc = parse_document_file(&p).unwrap();
        assert_eq!(doc.kind, "pdf");
        assert!(doc.text.contains("Hello PDF 2026"), "got: {}", doc.text);
    }

    #[test]
    fn validate_parse_path_blocks_dangerous_dirs_and_accepts_normal_file() {
        let err = validate_parse_path("C:/Windows/System32/secret.txt").unwrap_err();
        assert!(err.contains("不能解析该路径"), "got: {err}");
        let err = validate_parse_path("C:/Users/x/.ssh/config").unwrap_err();
        assert!(err.contains("不能解析该路径"), "got: {err}");

        let ok = temp_path("user-doc.md");
        std::fs::write(&ok, "# 正常文档").unwrap();
        let target = validate_parse_path(ok.to_str().unwrap()).unwrap();
        assert_eq!(parse_document_file(&target).unwrap().kind, "markdown");
    }
}
