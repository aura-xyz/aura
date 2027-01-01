//! 插件办公工具处理器（v0.10.0 office-toolkit）。
//!
//! 插件只声明工具名/说明/参数协议与配置，具体办公能力由宿主这组通用
//! 处理器实现：批量摘要、批量表格提取、周报/会议纪要组装。所有处理器都走：
//! - `AccessScope` 路径校验（工作区 + 授权目录）
//! - 本地 `docparse` 解析（大小 / 解压 / 超时 / 字符截断限制）
//! - 批量上限、摘要长度、输出格式、产物目录与忽略目录来自插件设置
//! - 逐文件错误汇总进结果（不静默丢弃）；全部失败返回可读 `Err`
//! - 写产物走 `resolve_path_for_write` + `atomic_write`，文件落在工作区
//!   文档产物面板可扫描到的目录。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::docparse::{parse_document_file_with_limits, ParseLimits, ParsedDocument, DOC_EXTENSIONS};

use super::scope::AccessScope;
use super::{
    atomic_write, display_path, ensure_allowed, ensure_read_allowed, resolve_path,
    resolve_path_for_write, ToolOutput,
};

/// 单次插件工具回填的最大字符数（runner 统一裁剪前先控在合理体量）。
const MAX_TOOL_RESULT_CHARS: usize = 24_000;
/// 一次批量处理的整体时间预算；单文件解析另有 docparse 8 秒超时。
const BATCH_DEADLINE: Duration = Duration::from_secs(45);
/// 单文件解析超时（比默认 15 秒更短，避免批量时单个坏文件拖死整轮）。
const FILE_PARSE_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_BATCH_LIMIT: usize = 20;
const DEFAULT_BATCH_LIMIT: usize = 6;
const DEFAULT_OUTPUT_DIR: &str = "outputs";
const DEFAULT_IGNORE_DIRS: &str = ".git,node_modules,dist,out";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputFormat {
    Markdown,
    Text,
}

impl OutputFormat {
    fn parse(raw: &str) -> Self {
        if raw.trim().eq_ignore_ascii_case("text") {
            OutputFormat::Text
        } else {
            OutputFormat::Markdown
        }
    }
    fn ext(self) -> &'static str {
        match self {
            OutputFormat::Markdown => "md",
            OutputFormat::Text => "txt",
        }
    }
}

#[derive(Debug, Clone)]
pub struct OfficeSettings {
    pub format: OutputFormat,
    pub batch_limit: usize,
    /// 每个文档摘要的字符上限：简短 300 / 标准 800 / 详细 1800
    pub summary_chars: usize,
    pub template: String,
    pub auto_write: bool,
    pub output_dir: String,
    pub ignore_dirs: Vec<String>,
}

impl OfficeSettings {
    pub fn from_value(v: &Value) -> Self {
        let get = |k: &str| v.get(k);
        let format = OutputFormat::parse(
            get("format").and_then(Value::as_str).unwrap_or("markdown"),
        );
        let batch_limit = get("batchLimit")
            .and_then(Value::as_u64)
            .map(|n| (n as usize).clamp(1, MAX_BATCH_LIMIT))
            .unwrap_or(DEFAULT_BATCH_LIMIT);
        let summary_chars = match get("summaryLength").and_then(Value::as_str).unwrap_or("standard") {
            "short" => 300,
            "detailed" => 1800,
            _ => 800,
        };
        let template = match get("template").and_then(Value::as_str).unwrap_or("weekly") {
            "meeting" => "meeting".to_string(),
            _ => "weekly".to_string(),
        };
        let auto_write = get("autoWrite").and_then(Value::as_bool).unwrap_or(true);
        let output_dir = sanitize_output_dir(
            get("outputDir").and_then(Value::as_str).unwrap_or(DEFAULT_OUTPUT_DIR),
        )
        .unwrap_or_else(|_| DEFAULT_OUTPUT_DIR.to_string());
        let ignore_dirs = get("ignoreDirs")
            .and_then(Value::as_str)
            .unwrap_or(DEFAULT_IGNORE_DIRS)
            .split([',', '，', ';', '；'])
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && !s.contains('/') && !s.contains('\\') && s != "." && s != "..")
            .collect();
        Self {
            format,
            batch_limit,
            summary_chars,
            template,
            auto_write,
            output_dir,
            ignore_dirs,
        }
    }
}

/// 产物目录必须是工作区内的安全相对路径。
fn sanitize_output_dir(raw: &str) -> Result<String, String> {
    let p = raw.trim().replace('\\', "/");
    if p.is_empty() {
        return Ok(DEFAULT_OUTPUT_DIR.to_string());
    }
    if p.starts_with('/') || p.contains(':') {
        return Err(format!("产物目录必须是工作区内的相对路径：{raw}"));
    }
    let mut parts = Vec::new();
    for seg in p.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!("产物目录不能包含 ..：{raw}"));
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        return Ok(DEFAULT_OUTPUT_DIR.to_string());
    }
    Ok(parts.join("/"))
}

/// 工具参数 JSON Schema（原生 tools 与参数校验共用）。
pub fn schema_for(handler: &str) -> Option<Value> {
    match handler {
        "office.batch_summary" | "office.batch_tables" => Some(json!({
            "type": "object",
            "properties": {
                "paths": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "待处理文档路径列表（工作区相对路径如 /docs/a.docx，或已授权目录绝对路径；支持 .md/.txt/.docx/.xlsx/.pdf）"
                },
                "dir": {
                    "type": "string",
                    "description": "可选：不传 paths 时扫描该工作区目录内支持的文档（跳过设置的忽略目录与隐藏目录）"
                }
            }
        })),
        "office.compose_report" => Some(json!({
            "type": "object",
            "properties": {
                "template": { "type": "string", "enum": ["weekly", "meeting"], "description": "模板：weekly 周报 / meeting 会议纪要；缺省用插件设置" },
                "title": { "type": "string", "description": "文档标题" },
                "notes": { "type": "string", "description": "已整理的文字要点 / 会议记录（可选）" },
                "source_paths": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "结合生成的参考文档路径（可选）"
                },
                "dir": { "type": "string", "description": "可选：扫描工作区目录作为参考文档" },
                "write": { "type": "boolean", "description": "是否写入工作区产物文件；缺省按插件设置" }
            }
        })),
        _ => None,
    }
}

struct InputFile {
    shown: String,
    result: Result<PathBuf, String>,
}

fn parse_paths_arg(args: &Value, key: &str) -> Result<Vec<String>, String> {
    let arr = args
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("缺少参数 `{key}`（字符串数组）"))?;
    let mut out = Vec::new();
    for (i, item) in arr.iter().enumerate() {
        let Some(s) = item.as_str() else {
            return Err(format!("参数 `{key}` 第 {} 项不是字符串", i + 1));
        };
        if !s.trim().is_empty() {
            out.push(s.trim().to_string());
        }
    }
    if out.is_empty() {
        return Err(format!("参数 `{key}` 不能为空"));
    }
    Ok(out)
}

fn scan_dir_docs(
    scope: &AccessScope,
    dir_arg: &str,
    settings: &OfficeSettings,
) -> Result<Vec<String>, String> {
    let dir_path = resolve_path(scope, dir_arg)?;
    let allowed = ensure_allowed(scope, &dir_path)
        .map_err(|e| format!("目录不可访问（{dir_arg}）：{e}"))?;
    if !allowed.is_dir() {
        return Err(format!("`{dir_arg}` 不是目录"));
    }
    let mut found: Vec<String> = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(allowed.clone(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        if depth > 4 {
            continue;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let Ok(ft) = entry.file_type() else { continue };
            let path = entry.path();
            if ft.is_dir() {
                if settings.ignore_dirs.iter().any(|ig| ig == &name) {
                    continue;
                }
                stack.push((path, depth + 1));
            } else if ft.is_file() {
                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if DOC_EXTENSIONS.contains(&ext.as_str()) {
                    let rel = path.strip_prefix(&allowed).unwrap_or(&path);
                    let shown = format!("/{}", rel.to_string_lossy().replace('\\', "/"));
                    found.push(format!("{}/{}", dir_arg.trim_end_matches('/'), shown.trim_start_matches('/')));
                }
            }
        }
    }
    found.sort();
    if found.is_empty() {
        return Err(format!("目录 `{dir_arg}` 内没有可处理的文档（支持 md/txt/docx/xlsx/pdf）"));
    }
    if found.len() > settings.batch_limit {
        return Err(format!(
            "目录内找到 {} 个文档，超过批量上限 {}（请在插件设置中调大「批量文件上限」或缩小目录）",
            found.len(),
            settings.batch_limit
        ));
    }
    Ok(found)
}

fn collect_inputs(
    scope: &AccessScope,
    args: &Value,
    settings: &OfficeSettings,
    paths_key: &str,
) -> Result<Vec<InputFile>, String> {
    let paths: Vec<String> = match args.get(paths_key).and_then(Value::as_array) {
        Some(arr) if !arr.is_empty() => {
            let p = parse_paths_arg(args, paths_key)?;
            if p.len() > settings.batch_limit {
                return Err(format!(
                    "批量文件数 {} 超过上限 {}（可在插件设置中调大「批量文件上限」）",
                    p.len(),
                    settings.batch_limit
                ));
            }
            p
        }
        _ => {
            let dir = args
                .get("dir")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    format!("缺少参数 `{paths_key}`（字符串数组）或 `dir`（工作区目录）")
                })?;
            scan_dir_docs(scope, dir, settings)?
        }
    };

    let mut out = Vec::new();
    for raw in paths {
        let shown = display_path(&raw);
        let result = resolve_path(scope, &raw).and_then(|p| ensure_read_allowed(scope, &p));
        out.push(InputFile {
            shown,
            result,
        });
    }
    Ok(out)
}

fn char_limit(s: &str, max: usize) -> String {
    let count = s.chars().count();
    if count <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    out.push('…');
    out
}

fn summarize_text(parsed: &ParsedDocument, max_chars: usize) -> String {
    let raw = if !parsed.text.trim().is_empty() {
        parsed.text.trim().to_string()
    } else if let Some(t) = parsed.tables.as_deref().filter(|t| !t.trim().is_empty()) {
        t.trim().to_string()
    } else {
        String::new()
    };
    if raw.is_empty() {
        return "（未提取到文本内容）".to_string();
    }
    // 保留段落可读性：先按字符截断，再折叠过多空行
    let mut text = char_limit(&raw, max_chars);
    while text.contains("\n\n\n") {
        text = text.replace("\n\n\n", "\n\n");
    }
    if parsed.meta.truncated {
        text.push_str("\n（原文超出解析上限，已截断）");
    }
    text
}

fn parse_file(path: &Path) -> Result<ParsedDocument, String> {
    let limits = ParseLimits {
        timeout: FILE_PARSE_TIMEOUT,
        ..ParseLimits::default()
    };
    parse_document_file_with_limits(path, &limits)
}

fn batch_parse<F>(inputs: &[InputFile], mut f: F) -> Result<(Vec<String>, Vec<String>), String>
where
    F: FnMut(&InputFile, &ParsedDocument) -> Result<String, String>,
{
    let started = Instant::now();
    let mut ok: Vec<String> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for (idx, input) in inputs.iter().enumerate() {
        if started.elapsed() > BATCH_DEADLINE {
            errors.push(format!(
                "{}：批量处理超时（超过 {} 秒），剩余 {} 个文件未处理",
                input.shown,
                BATCH_DEADLINE.as_secs(),
                inputs.len() - idx
            ));
            break;
        }
        let path = match &input.result {
            Ok(p) => p,
            Err(e) => {
                errors.push(format!("{}：{e}", input.shown));
                continue;
            }
        };
        match parse_file(path).and_then(|doc| f(input, &doc)) {
            Ok(body) => ok.push(body),
            Err(e) => errors.push(format!("{}：{e}", input.shown)),
        }
    }
    if ok.is_empty() && !errors.is_empty() {
        return Err(format!("全部文件处理失败：\n{}", errors.join("\n")));
    }
    Ok((ok, errors))
}

fn cap_result(text: String) -> String {
    let count = text.chars().count();
    if count <= MAX_TOOL_RESULT_CHARS {
        return text;
    }
    let mut out: String = text.chars().take(MAX_TOOL_RESULT_CHARS).collect();
    out.push_str("\n\n（结果过长已截断，请缩小批量范围或拆分处理）");
    out
}

fn human_size(bytes: u64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / 1024.0 / 1024.0)
    } else if bytes >= 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{bytes} B")
    }
}

/// 批量提取摘要。
fn run_batch_summary(
    scope: &AccessScope,
    args: &Value,
    settings: &OfficeSettings,
    label: &str,
) -> Result<ToolOutput, String> {
    let inputs = collect_inputs(scope, args, settings, "paths")?;
    let (mut bodies, errors) = batch_parse(&inputs, |_, doc| {
        let summary = summarize_text(doc, settings.summary_chars);
        Ok(match settings.format {
            OutputFormat::Markdown => format!(
                "### {}\n- 类型：{} ｜ 大小：{}\n\n{}\n",
                doc.name,
                doc.kind,
                human_size(doc.size),
                summary
            ),
            OutputFormat::Text => format!(
                "文件：{}\n类型：{} ｜ 大小：{}\n摘要：{}\n",
                doc.name,
                doc.kind,
                human_size(doc.size),
                summary.replace('\n', " ")
            ),
        })
    })?;
    if !errors.is_empty() {
        let mut tail = String::from("\n### 失败的文件\n");
        for e in &errors {
            tail.push_str(&format!("- {e}\n"));
        }
        ok_append(&mut bodies, tail);
    }
    let mut result = match settings.format {
        OutputFormat::Markdown => format!(
            "# 批量文档摘要（{} 个文件，摘要长度 {} 字）\n\n{}",
            inputs.len(),
            settings.summary_chars,
            bodies.join("\n")
        ),
        OutputFormat::Text => format!(
            "批量文档摘要（{} 个文件，摘要长度 {} 字）\n\n{}",
            inputs.len(),
            settings.summary_chars,
            bodies.join("\n")
        ),
    };
    result = cap_result(result);
    Ok(ToolOutput::new(label.to_string(), result))
}

fn ok_append(bodies: &mut Vec<String>, tail: String) {
    if let Some(last) = bodies.last_mut() {
        last.push_str(&tail);
    } else {
        bodies.push(tail);
    }
}

/// 从 Markdown 文本里提取表格块（连续 `|` 行）。
fn extract_markdown_tables(text: &str) -> Option<String> {
    let mut blocks: Vec<String> = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('|') && trimmed.matches('|').count() >= 2 {
            current.push(trimmed);
        } else if !current.is_empty() {
            if current.len() >= 2 {
                blocks.push(current.join("\n"));
            }
            current.clear();
        }
    }
    if current.len() >= 2 {
        blocks.push(current.join("\n"));
    }
    if blocks.is_empty() {
        None
    } else {
        Some(blocks.join("\n\n"))
    }
}

/// 批量提取表格并转 Markdown。
fn run_batch_tables(
    scope: &AccessScope,
    args: &Value,
    settings: &OfficeSettings,
    label: &str,
) -> Result<ToolOutput, String> {
    let inputs = collect_inputs(scope, args, settings, "paths")?;
    let (mut bodies, errors) = batch_parse(&inputs, |_, doc| {
        let ext = Path::new(&doc.name)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let body = if let Some(t) = doc.tables.as_deref().filter(|t| !t.trim().is_empty()) {
            t.trim().to_string()
        } else if ext == "md" || ext == "markdown" || ext == "txt" || ext == "text" {
            extract_markdown_tables(&doc.text)
                .ok_or_else(|| "文档中未识别到 Markdown 表格（需要包含 | 表头与分隔行）".to_string())?
        } else if matches!(ext.as_str(), "docx" | "pdf") {
            format!(
                "（未能从 {} 结构化提取表格，附正文节选）\n\n{}",
                ext,
                char_limit(doc.text.trim(), settings.summary_chars.min(1200))
            )
        } else {
            let extracted = extract_markdown_tables(&doc.text)
                .ok_or_else(|| "文档中未识别到表格数据".to_string())?;
            extracted
        };
        Ok(format!("### {}\n\n{body}\n", doc.name))
    })?;
    if !errors.is_empty() {
        let mut tail = String::from("\n### 失败的文件\n");
        for e in &errors {
            tail.push_str(&format!("- {e}\n"));
        }
        ok_append(&mut bodies, tail);
    }
    let result = cap_result(format!(
        "# 批量表格提取（{} 个文件）\n\n{}",
        inputs.len(),
        bodies.join("\n")
    ));
    Ok(ToolOutput::new(label.to_string(), result))
}

fn contains_resource<'a>(
    resources: &'a HashMap<String, String>,
    suffix: &str,
) -> Option<&'a str> {
    resources
        .iter()
        .find(|(p, _)| p.replace('\\', "/").ends_with(suffix))
        .map(|(_, c)| c.as_str())
}

fn today_string() -> String {
    let now = time::OffsetDateTime::now_local()
        .unwrap_or_else(|_| time::OffsetDateTime::now_utc());
    format!(
        "{:04}-{:02}-{:02}",
        now.year(),
        u8::from(now.month()),
        now.day()
    )
}

fn markdown_to_plain(md: &str) -> String {
    let mut out = String::new();
    for line in md.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('#') {
            let title = trimmed.trim_start_matches('#').trim();
            out.push_str(title);
            out.push('\n');
        } else if let Some(rest) = trimmed.strip_prefix("> ") {
            out.push_str(rest);
            out.push('\n');
        } else if let Some(rest) = trimmed.strip_prefix("- ") {
            out.push_str("· ");
            out.push_str(rest);
            out.push('\n');
        } else {
            out.push_str(line);
            out.push('\n');
        }
    }
    out
}

fn fill_template(template: &str, vars: &[(&str, String)]) -> String {
    let mut out = template.to_string();
    for (k, v) in vars {
        out = out.replace(&format!("{{{{{k}}}}}"), v);
    }
    out
}

fn unique_artifact_path(
    scope: &AccessScope,
    dir: &str,
    title: &str,
    date: &str,
    ext: &str,
) -> Result<(String, PathBuf), String> {
    let base_raw: String = title
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let base = base_raw
        .trim_matches('-')
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let stem = if base.is_empty() {
        "report".to_string()
    } else {
        char_limit(&base, 32).trim_matches('-').to_string()
    };
    let stem = if stem.is_empty() { "report".to_string() } else { stem };
    for n in 1..=99 {
        let file = if n == 1 {
            format!("{stem}-{date}.{ext}")
        } else {
            format!("{stem}-{date}-{n}.{ext}")
        };
        let rel = format!("{}/{}", dir.trim_end_matches('/'), file);
        let target = resolve_path_for_write(scope, &rel)?;
        if !target.exists() {
            // 已存在祖先必须仍在允许范围内（resolve_path_for_write 已校验）
            return Ok((rel, target));
        }
    }
    Err("同名产物文件过多，请更换标题后重试".into())
}

/// 组装周报 / 会议纪要并可选写入工作区产物。
fn run_compose_report(
    scope: &AccessScope,
    args: &Value,
    settings: &OfficeSettings,
    resources: &HashMap<String, String>,
    label: &str,
) -> Result<ToolOutput, String> {
    let template_id = args
        .get("template")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| settings.template.clone());
    let (template_suffix, default_title, kind_zh) = match template_id.as_str() {
        "weekly" => ("templates/weekly-report.md", "周报", "周报"),
        "meeting" => ("templates/meeting-notes.md", "会议纪要", "会议纪要"),
        other => {
            return Err(format!(
                "未知模板 `{other}`（可选 weekly / meeting）"
            ))
        }
    };
    let template = contains_resource(resources, template_suffix)
        .ok_or_else(|| format!("插件缺少模板资源：{template_suffix}"))?;

    let title = args
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| default_title.to_string());
    let notes = args
        .get("notes")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();

    let has_sources = args
        .get("source_paths")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty())
        || args
            .get("dir")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());

    let mut source_summaries: Vec<(String, String)> = Vec::new();
    let mut tables_found: Vec<String> = Vec::new();
    let mut source_errors: Vec<String> = Vec::new();
    if has_sources {
        let inputs = collect_inputs(scope, args, settings, "source_paths")?;
        let (bodies, errors) = batch_parse(&inputs, |input, doc| {
            if let Some(t) = doc.tables.as_deref().filter(|t| !t.trim().is_empty()) {
                tables_found.push(format!("### {}\n\n{}", doc.name, t.trim()));
            }
            source_summaries.push((
                input.shown.clone(),
                summarize_text(doc, settings.summary_chars),
            ));
            Ok(String::new())
        })?;
        let _ = bodies;
        source_errors = errors;
    }
    if source_summaries.is_empty() && notes.trim().is_empty() {
        if !source_errors.is_empty() {
            return Err(format!(
                "没有可用内容来源（参考文档全部解析失败）：\n{}",
                source_errors.join("\n")
            ));
        }
        return Err(
            "缺少内容来源：请提供 notes（文字要点）、source_paths（参考文档路径）或 dir（工作区目录）"
                .to_string(),
        );
    }

    let date = today_string();
    let source_names = if source_summaries.is_empty() {
        "无参考文档（仅文字要点）".to_string()
    } else {
        source_summaries
            .iter()
            .map(|(n, _)| n.clone())
            .collect::<Vec<_>>()
            .join("、")
    };
    let notes_block = if notes.trim().is_empty() {
        String::new()
    } else {
        notes.trim().to_string()
    };
    let summary_bullets = source_summaries
        .iter()
        .map(|(name, summary)| {
            let one = summary
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .take(3)
                .collect::<Vec<_>>()
                .join(" ");
            format!("- {name}：{one}")
        })
        .collect::<Vec<_>>()
        .join("\n");
    let tables_block = if tables_found.is_empty() {
        "（未提供表格数据）".to_string()
    } else {
        tables_found.join("\n\n")
    };
    let references = if source_summaries.is_empty() {
        "（无参考文档）".to_string()
    } else {
        source_summaries
            .iter()
            .map(|(n, _)| format!("- {n}"))
            .collect::<Vec<_>>()
            .join("\n")
    };
    let failures = if source_errors.is_empty() {
        String::new()
    } else {
        let mut s = String::from("\n> 解析失败的文件：\n");
        for e in &source_errors {
            s.push_str(&format!("> - {e}\n"));
        }
        s
    };
    let notes_or_summary = match (notes_block.is_empty(), summary_bullets.is_empty()) {
        (false, false) => format!("{notes_block}\n\n{summary_bullets}"),
        (false, true) => notes_block.clone(),
        (true, false) => summary_bullets.clone(),
        (true, true) => "（无内容）".to_string(),
    };

    let mut filled = if template_id == "weekly" {
        fill_template(
            template,
            &[
                ("title", title.clone()),
                ("date", date.clone()),
                ("sources", source_names.clone()),
                ("overview", notes_or_summary.clone()),
                ("highlights", if summary_bullets.is_empty() { "待补充".into() } else { summary_bullets.clone() }),
                ("tables", tables_block.clone()),
                ("risks", "待补充（可结合上述要点补充风险与阻塞项）".into()),
                ("next", "待补充（可结合上述要点补充下周计划）".into()),
            ],
        )
    } else {
        fill_template(
            template,
            &[
                ("title", title.clone()),
                ("date", date.clone()),
                ("sources", source_names.clone()),
                ("info", format!("日期：{date} ｜ 资料来源：{source_names}")),
                ("conclusions", notes_or_summary.clone()),
                ("actions", "待补充（行动项：事项 / 负责人 / 截止时间）".into()),
                ("pending", "待补充（待确认事项）".into()),
                ("references", references.clone()),
            ],
        )
    };
    if !failures.is_empty() {
        filled.push_str(&failures);
    }
    let content = match settings.format {
        OutputFormat::Markdown => filled,
        OutputFormat::Text => markdown_to_plain(&filled),
    };

    let should_write = args
        .get("write")
        .and_then(Value::as_bool)
        .unwrap_or(settings.auto_write);
    let mut result = String::new();
    let out_path_note;
    if should_write {
        let dir = sanitize_output_dir(&settings.output_dir)?;
        let (rel, target) = unique_artifact_path(scope, &dir, &title, &date, settings.format.ext())?;
        // 已存在父子路径可能不在允许范围时 resolve 已校验；再走一次 ensure_allowed 兜底
        if let Some(parent) = target.parent() {
            let _ = ensure_allowed_or_existing(scope, parent);
        }
        atomic_write(&target, &content)?;
        out_path_note = format!("/{rel}");
        result.push_str(&format!(
            "已生成{}并写入工作区产物：{}\n\n",
            kind_zh, out_path_note
        ));
    } else {
        out_path_note = "（未写入文件）".to_string();
        result.push_str(&format!("已生成{}内容（未写入文件）：\n\n", kind_zh));
    }
    result.push_str(&content);
    let _ = out_path_note;
    let result = cap_result(result);
    let mut out = ToolOutput::new(label.to_string(), result);
    if should_write {
        out.diff = Some(super::FileDiff {
            path: out_path_note,
            before: String::new(),
            after: content,
        });
    }
    Ok(out)
}

fn ensure_allowed_or_existing(scope: &AccessScope, path: &Path) -> Result<(), String> {
    if path.exists() {
        ensure_allowed(scope, path).map(|_| ())?;
    }
    Ok(())
}

/// 统一入口：按插件声明的 handler 分发。
pub fn run(
    handler: &str,
    scope: &AccessScope,
    args: &Value,
    settings: &Value,
    resources: &HashMap<String, String>,
    label: &str,
) -> Result<ToolOutput, String> {
    let s = OfficeSettings::from_value(settings);
    match handler {
        "office.batch_summary" => run_batch_summary(scope, args, &s, label),
        "office.batch_tables" => run_batch_tables(scope, args, &s, label),
        "office.compose_report" => run_compose_report(scope, args, &s, resources, label),
        other => Err(format!("未知的插件工具处理器：{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::scope::testutil::scope as test_scope;
    use serde_json::json;
    use std::io::Write;

    fn temp_ws(case: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "aura-office-toolkit-{}-{}",
            std::process::id(),
            case
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_docx(path: &Path, paragraphs: &[&str]) {
        let file = std::fs::File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        zip.start_file("word/document.xml", opts).unwrap();
        let mut xml = String::from(
            r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>"#,
        );
        for p in paragraphs {
            xml.push_str(&format!("<w:p><w:r><w:t>{p}</w:t></w:r></w:p>"));
        }
        xml.push_str("</w:body></w:document>");
        zip.write_all(xml.as_bytes()).unwrap();
        zip.finish().unwrap();
    }

    fn write_xlsx(path: &Path) {
        let file = std::fs::File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        zip.start_file("[Content_Types].xml", opts).unwrap();
        zip.write_all(br#"<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>"#).unwrap();
        zip.start_file("_rels/.rels", opts).unwrap();
        zip.write_all(br#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#).unwrap();
        zip.start_file("xl/workbook.xml", opts).unwrap();
        zip.write_all(br#"<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>"#).unwrap();
        zip.start_file("xl/_rels/workbook.xml.rels", opts).unwrap();
        zip.write_all(br#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#).unwrap();
        zip.start_file("xl/worksheets/sheet1.xml", opts).unwrap();
        zip.write_all(r#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>项目</t></is></c><c r="B1" t="inlineStr"><is><t>数量</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>蓝鲸</t></is></c><c r="B2"><v>120</v></c></row></sheetData></worksheet>"#.as_bytes()).unwrap();
        zip.finish().unwrap();
    }

    fn resources() -> HashMap<String, String> {
        let mut map = HashMap::new();
        map.insert(
            "templates/weekly-report.md".into(),
            "# {{title}}\n\n> 周期：{{date}} ｜ 资料来源：{{sources}}\n\n## 本周概览\n{{overview}}\n\n## 重点进展\n{{highlights}}\n\n## 数据与表格\n{{tables}}\n\n## 风险与待办\n{{risks}}\n\n## 下周计划\n{{next}}\n".into(),
        );
        map.insert(
            "templates/meeting-notes.md".into(),
            "# {{title}}\n\n> 日期：{{date}} ｜ 资料来源：{{sources}}\n\n## 会议信息\n{{info}}\n\n## 议题与结论\n{{conclusions}}\n\n## 行动项\n{{actions}}\n\n## 待确认事项\n{{pending}}\n\n## 参考资料\n{{references}}\n".into(),
        );
        map
    }

    #[test]
    fn batch_summary_handles_markdown_docx_and_xlsx() {
        let ws = temp_ws("summary");
        std::fs::write(ws.join("note.md"), "# 周报\n完成登录模块，修复两个缺陷。\n").unwrap();
        write_docx(&ws.join("plan.docx"), &["项目计划", "第一阶段交付蓝鲸模块"]);
        write_xlsx(&ws.join("data.xlsx"));
        let scope = test_scope(ws.clone());
        let args = json!({"paths": ["note.md", "plan.docx", "data.xlsx"]});
        let out = run(
            "office.batch_summary",
            &scope,
            &args,
            &json!({"format": "markdown", "summaryLength": "standard", "batchLimit": 6}),
            &resources(),
            "批量文档摘要",
        )
        .unwrap();
        assert!(out.result.contains("批量文档摘要（3 个文件"), "{}", out.result);
        assert!(out.result.contains("完成登录模块"));
        assert!(out.result.contains("第一阶段交付蓝鲸模块"));
        assert!(out.result.contains("蓝鲸"));
        std::fs::remove_dir_all(&ws).ok();
    }

    #[test]
    fn batch_limit_and_failures_are_readable() {
        let ws = temp_ws("limits");
        std::fs::write(ws.join("a.md"), "内容 A").unwrap();
        std::fs::write(ws.join("b.md"), "内容 B").unwrap();
        std::fs::write(ws.join("bad.md"), "").unwrap();
        std::fs::write(ws.join("broken.docx"), "not zip").unwrap();
        let scope = test_scope(ws.clone());

        let err = run(
            "office.batch_summary",
            &scope,
            &json!({"paths": ["a.md", "b.md"]}),
            &json!({"batchLimit": 1}),
            &resources(),
            "批量摘要",
        )
        .unwrap_err();
        assert!(err.contains("超过上限 1"), "{err}");

        // 部分成功 + 部分失败：结果里明确列出失败原因
        let out = run(
            "office.batch_summary",
            &scope,
            &json!({"paths": ["a.md", "broken.docx", "missing.md"]}),
            &json!({"batchLimit": 6}),
            &resources(),
            "批量摘要",
        )
        .unwrap();
        assert!(out.result.contains("内容 A"));
        assert!(out.result.contains("失败的文件"));
        assert!(out.result.contains("broken.docx"));
        assert!(out.result.contains("missing.md"));

        // 全部失败返回可读 Err
        let err = run(
            "office.batch_summary",
            &scope,
            &json!({"paths": ["broken.docx"]}),
            &json!({}),
            &resources(),
            "批量摘要",
        )
        .unwrap_err();
        assert!(err.contains("全部文件处理失败"), "{err}");
        std::fs::remove_dir_all(&ws).ok();
    }

    #[test]
    fn batch_tables_extracts_xlsx_and_markdown_tables() {
        let ws = temp_ws("tables");
        write_xlsx(&ws.join("data.xlsx"));
        std::fs::write(
            ws.join("table.md"),
            "# 表\n\n| 名称 | 数值 |\n| --- | --- |\n| 甲 | 1 |\n",
        )
        .unwrap();
        let scope = test_scope(ws.clone());
        let out = run(
            "office.batch_tables",
            &scope,
            &json!({"paths": ["data.xlsx", "table.md"]}),
            &json!({}),
            &resources(),
            "批量表格",
        )
        .unwrap();
        assert!(out.result.contains("| 名称 | 数值 |"), "{}", out.result);
        assert!(out.result.contains("蓝鲸"));
        assert!(out.result.contains("| 甲 | 1 |"));
        std::fs::remove_dir_all(&ws).ok();
    }

    #[test]
    fn compose_weekly_report_writes_artifact_into_workspace() {
        let ws = temp_ws("weekly");
        std::fs::write(ws.join("work.md"), "本周完成登录模块联调，修复 2 个缺陷。").unwrap();
        let scope = test_scope(ws.clone());
        let out = run(
            "office.compose_report",
            &scope,
            &json!({
                "template": "weekly",
                "title": "第 1 周周报",
                "source_paths": ["work.md"],
                "notes": "下周计划推进发布评审"
            }),
            &json!({"format": "markdown", "autoWrite": true, "outputDir": "outputs", "summaryLength": "short"}),
            &resources(),
            "生成周报",
        )
        .unwrap();
        assert!(out.result.contains("已生成周报并写入工作区产物：/outputs/"), "{}", out.result);
        assert!(out.result.contains("第 1 周周报"));
        assert!(out.result.contains("本周完成登录模块联调"));
        let written: Vec<_> = std::fs::read_dir(ws.join("outputs"))
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .collect();
        assert_eq!(written.len(), 1);
        let content = std::fs::read_to_string(&written[0]).unwrap();
        assert!(content.contains("# 第 1 周周报"));
        assert!(content.contains("## 本周概览"));
        assert!(content.contains("下周计划推进发布评审"));
        assert!(content.ends_with('\n'));
        std::fs::remove_dir_all(&ws).ok();
    }

    #[test]
    fn compose_meeting_notes_supports_text_format_and_no_write() {
        let ws = temp_ws("meeting");
        let scope = test_scope(ws.clone());
        let out = run(
            "office.compose_report",
            &scope,
            &json!({
                "template": "meeting",
                "title": "评审会",
                "notes": "决定采用方案 B；负责人张三周五前完成",
                "write": false
            }),
            &json!({"format": "text", "template": "meeting"}),
            &resources(),
            "生成会议纪要",
        )
        .unwrap();
        assert!(out.result.contains("已生成会议纪要内容（未写入文件）"));
        assert!(out.result.contains("评审会"));
        assert!(!out.result.contains("##"), "纯文本格式不应含 markdown 标题: {}", out.result);
        assert!(!ws.join("outputs").exists());
        std::fs::remove_dir_all(&ws).ok();
    }

    #[test]
    fn compose_report_errors_when_no_input_or_missing_template() {
        let ws = temp_ws("compose-err");
        let scope = test_scope(ws.clone());
        let err = run(
            "office.compose_report",
            &scope,
            &json!({"template": "weekly"}),
            &json!({}),
            &resources(),
            "生成周报",
        )
        .unwrap_err();
        assert!(err.contains("缺少内容来源"), "{err}");

        let err = run(
            "office.compose_report",
            &scope,
            &json!({"template": "weekly", "notes": "有内容"}),
            &json!({}),
            &HashMap::new(),
            "生成周报",
        )
        .unwrap_err();
        assert!(err.contains("缺少模板资源"), "{err}");
        std::fs::remove_dir_all(&ws).ok();
    }

    #[test]
    fn dir_scan_skips_ignored_dirs_and_reports_limit() {
        let ws = temp_ws("scan");
        std::fs::create_dir_all(ws.join("docs")).unwrap();
        std::fs::create_dir_all(ws.join("node_modules")).unwrap();
        std::fs::write(ws.join("docs/a.md"), "A 文档").unwrap();
        std::fs::write(ws.join("node_modules/ignored.md"), "不应被读取").unwrap();
        let scope = test_scope(ws.clone());
        let out = run(
            "office.batch_summary",
            &scope,
            &json!({"dir": "docs"}),
            &json!({"ignoreDirs": ".git,node_modules"}),
            &resources(),
            "批量摘要",
        )
        .unwrap();
        assert!(out.result.contains("A 文档"));
        assert!(!out.result.contains("不应被读取"));
        std::fs::remove_dir_all(&ws).ok();
    }
}
