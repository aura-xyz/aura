//! 工具结果统一裁剪、完整输出落盘与历史旧结果可逆裁剪。
//!
//! 工具本体返回完整文本；runner 在回填前统一治理：
//! - 超过约 2000 行或 50 KiB 时保留头尾、省略中间，并明确标注省略行数/字节数；
//! - 完整输出写入应用日志目录（未初始化时回退临时目录）下的 `tool-output/`，
//!   不写入工作区；裁剪文本携带可读路径，并可通过该路径恢复完整内容；
//! - 历史中旧的大工具结果同样可被裁剪一次（幂等跳过已裁剪结果），
//!   保留 `<tool_result>` 标签与配对顺序，避免每轮重复占用上下文；
//! - 落盘失败只降级为“无路径的裁剪文本”，绝不把工具判失败。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

/// 触发裁剪的行数阈值（超过才处理）。
pub const MAX_LINES: usize = 2000;
/// 触发裁剪的字节阈值（超过才处理）。
pub const MAX_BYTES: usize = 50 * 1024;
/// 裁剪后头/尾每侧的字节预算：给 marker 与路径预留约 1 KiB。
const SIDE_BYTE_BUDGET: usize = (MAX_BYTES - 1024) / 2;
/// 裁剪后头/尾每侧的行数预算：中间保留两行 marker，总行数不超过上限。
const SIDE_LINE_BUDGET: usize = (MAX_LINES - 2) / 2;
/// 稳定标记片段：用于识别已裁剪结果（历史 pruner 幂等跳过）。
const MARKER_KEY: &str = "工具输出已裁剪：省略中间";
const MARKER_LINE_PREFIX: &str = "完整输出：";

/// 一次裁剪的结果（不含 I/O；完整输出保存由调用方提供路径/错误）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PruneOutcome {
    pub text: String,
    pub omitted_lines: usize,
    pub omitted_bytes: usize,
    /// 完整输出文件路径（展示为可读绝对路径）。
    pub saved_path: Option<String>,
    /// 落盘失败原因（此时 `saved_path` 为空，但仍返回裁剪文本）。
    pub save_error: Option<String>,
}

/// 行数统计：空串 0 行；带末尾换行的内容不额外计空行。
pub fn count_lines(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    text.split_inclusive('\n').count()
}

/// 是否超过统一治理阈值。
pub fn exceeds_limits(content: &str) -> bool {
    count_lines(content) > MAX_LINES || content.len() > MAX_BYTES
}

/// 内容是否已是裁剪后的 marker 文本。
pub fn is_pruned_content(content: &str) -> bool {
    content.contains(MARKER_KEY)
}

/// 默认完整输出目录：应用日志目录下的 `tool-output`，未登记日志目录时用临时目录。
pub fn default_output_dir() -> PathBuf {
    crate::update_log::log_dir()
        .map(|d| d.join("tool-output"))
        .unwrap_or_else(|| std::env::temp_dir().join("aura-tool-output"))
}

/// 展示用可读路径（统一正斜杠，Windows 分叉分隔符在提示里也易读）。
pub fn display_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn sanitize_tool_name(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(48)
        .collect();
    if s.trim_matches('_').is_empty() {
        "tool".to_string()
    } else {
        s
    }
}

/// 把完整输出写入指定目录，返回绝对/可读路径。
pub fn save_full_output(dir: &Path, tool: &str, content: &str) -> Result<PathBuf, String> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    fs::create_dir_all(dir).map_err(|e| format!("创建完整输出目录失败：{e}"))?;
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let file = dir.join(format!(
        "tool_{}_{}_{}_{}.txt",
        std::process::id(),
        nanos,
        seq,
        sanitize_tool_name(tool)
    ));
    fs::write(&file, content).map_err(|e| format!("写入完整输出失败：{e}"))?;
    Ok(file)
}

fn utf8_prefix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn utf8_suffix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut start = s.len() - max_bytes;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    &s[start..]
}

/// 纯裁剪：按头尾预算保留内容并标注省略行数/字节数（不做文件 I/O）。
///
/// `saved` 为完整输出路径；`save_error` 为落盘失败原因（二选一即可）。
pub fn prune_content(
    content: &str,
    saved: Option<&str>,
    save_error: Option<&str>,
) -> PruneOutcome {
    if !exceeds_limits(content) {
        return PruneOutcome {
            text: content.to_string(),
            omitted_lines: 0,
            omitted_bytes: 0,
            saved_path: saved.map(str::to_string),
            save_error: save_error.map(str::to_string),
        };
    }

    let parts: Vec<&str> = content.split_inclusive('\n').collect();
    let total_lines = parts.len();
    let total_bytes = content.len();

    // —— 头部：行数与字节双预算 ——
    let mut head_end = 0usize;
    let mut head_bytes = 0usize;
    while head_end < parts.len() && head_end < SIDE_LINE_BUDGET {
        let line = parts[head_end];
        if head_bytes + line.len() > SIDE_BYTE_BUDGET {
            break;
        }
        head_bytes += line.len();
        head_end += 1;
    }
    let mut head = parts[..head_end].concat();
    let mut head_lines = head_end;
    if head.is_empty() && !parts.is_empty() {
        // 单行本身超预算：按 UTF-8 字符边界保留前缀
        let prefix = utf8_prefix(parts[0], SIDE_BYTE_BUDGET);
        if !prefix.is_empty() {
            head = prefix.to_string();
            head_lines = 1;
        }
    }

    // —— 尾部：从末尾向前按同一预算 ——
    let mut tail_start = parts.len();
    let mut tail_bytes = 0usize;
    while tail_start > 0 && parts.len() - tail_start < SIDE_LINE_BUDGET {
        let line = parts[tail_start - 1];
        if tail_bytes + line.len() > SIDE_BYTE_BUDGET {
            break;
        }
        tail_bytes += line.len();
        tail_start -= 1;
    }
    let mut tail = parts[tail_start..].concat();
    let mut tail_lines = parts.len() - tail_start;
    if tail.is_empty() && !parts.is_empty() {
        let last = parts[parts.len() - 1];
        let suffix = utf8_suffix(last, SIDE_BYTE_BUDGET);
        if !suffix.is_empty() {
            tail = suffix.to_string();
            tail_lines = 1;
        }
    }

    let kept_bytes = head.len() + tail.len();
    let omitted_bytes = total_bytes.saturating_sub(kept_bytes);
    let omitted_lines = total_lines.saturating_sub(head_lines + tail_lines);

    let marker_tail = match (saved, save_error) {
        (Some(path), _) if !path.trim().is_empty() => {
            format!("{MARKER_LINE_PREFIX}{}", path.trim())
        }
        (None, Some(err)) if !err.trim().is_empty() => {
            format!("完整输出保存失败：{}", err.trim())
        }
        _ => "完整输出未保存".to_string(),
    };
    let marker = format!(
        "…（{MARKER_KEY} {omitted_lines} 行 / {omitted_bytes} 字节）…\n{marker_tail}"
    );

    let mut text = String::with_capacity(head.len() + marker.len() + tail.len() + 4);
    text.push_str(&head);
    if !head.is_empty() && !head.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(&marker);
    if !tail.is_empty() && !tail.starts_with('\n') {
        text.push('\n');
    }
    text.push_str(&tail);

    PruneOutcome {
        text,
        omitted_lines,
        omitted_bytes,
        saved_path: saved.map(str::to_string),
        save_error: save_error.map(str::to_string),
    }
}

/// 统一治理工具结果：超限时落盘完整输出并返回头尾裁剪文本；否则原样返回。
///
/// 落盘失败不会导致工具失败：仍返回裁剪文本，仅标注保存失败原因。
pub fn govern_tool_output(tool: &str, content: &str, dir: &Path) -> String {
    if !exceeds_limits(content) {
        return content.to_string();
    }
    match save_full_output(dir, tool, content) {
        Ok(path) => prune_content(content, Some(&display_path(&path)), None).text,
        Err(err) => {
            crate::update_log::log_event("tool_output", &format!("save failed: {err}"));
            prune_content(content, None, Some(&err)).text
        }
    }
}

/// 使用默认输出目录的治理入口（runner 回填路径）。
pub fn govern_tool_output_default(tool: &str, content: &str) -> String {
    govern_tool_output(tool, content, &default_output_dir())
}

/// 从裁剪文本 marker 中提取完整输出路径（可逆恢复入口）。
pub fn saved_path_from_pruned(text: &str) -> Option<&str> {
    text.lines().find_map(|line| {
        let trimmed = line.trim();
        trimmed
            .strip_prefix(MARKER_LINE_PREFIX)
            .map(str::trim)
            .filter(|p| !p.is_empty())
    })
}

/// 通过 marker 中保存的路径恢复完整输出（文件不存在/不可读时返回 `None`）。
pub fn recover_full_output(pruned: &str) -> Option<String> {
    let path = saved_path_from_pruned(pruned)?;
    fs::read_to_string(path).ok()
}

fn extract_attr(open_tag: &str, attr: &str) -> Option<String> {
    let needle = format!("{attr}=\"");
    let start = open_tag.find(&needle)? + needle.len();
    let rest = &open_tag[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

/// 裁剪单个 `<tool_result>` 文本块集合，保持标签、顺序与非结果文本不变。
fn prune_result_blocks(content: &str, dir: &Path) -> (String, usize) {
    const OPEN: &str = "<tool_result";
    const CLOSE: &str = "</tool_result>";
    let mut out = String::with_capacity(content.len());
    let mut cursor = 0usize;
    let mut count = 0usize;
    while let Some(rel) = content[cursor..].find(OPEN) {
        let start = cursor + rel;
        let after_tag = start + OPEN.len();
        let boundary = content.as_bytes().get(after_tag).copied();
        if !matches!(boundary, Some(b' ') | Some(b'>') | Some(b'\t') | Some(b'\n')) {
            out.push_str(&content[cursor..after_tag]);
            cursor = after_tag;
            continue;
        }
        let Some(rel_open_end) = content[start..].find('>') else {
            break;
        };
        let open_end = start + rel_open_end;
        let Some(rel_close) = content[open_end + 1..].find(CLOSE) else {
            break;
        };
        let close_start = open_end + 1 + rel_close;
        out.push_str(&content[cursor..=open_end]);
        let body = &content[open_end + 1..close_start];
        if !is_pruned_content(body) && exceeds_limits(body) {
            let open_tag = &content[start..=open_end];
            let tool = extract_attr(open_tag, "name").unwrap_or_else(|| "tool".to_string());
            let governed = govern_tool_output(&tool, body, dir);
            out.push_str(&governed);
            count += 1;
        } else {
            out.push_str(body);
        }
        out.push_str(CLOSE);
        cursor = close_start + CLOSE.len();
    }
    out.push_str(&content[cursor..]);
    (out, count)
}

/// 对历史中旧的大工具结果做一次可逆裁剪（幂等：已有 marker 的跳过）。
///
/// 返回本轮实际裁剪的 `<tool_result>` 块数。完整内容写入 `dir`，
/// 历史消息只保留头尾、省略统计与可读路径。
pub fn prune_history_tool_results(history: &mut [Value], dir: &Path) -> usize {
    let mut pruned = 0usize;
    for msg in history.iter_mut() {
        let role = msg.get("role").and_then(Value::as_str).unwrap_or("");
        if role != "user" && role != "tool" {
            continue;
        }
        let Some(content) = msg.get("content").and_then(Value::as_str) else {
            continue;
        };
        if !content.contains("<tool_result") {
            continue;
        }
        let (next, count) = prune_result_blocks(content, dir);
        if count > 0 {
            if let Some(obj) = msg.as_object_mut() {
                obj.insert("content".to_string(), Value::String(next));
            }
            pruned += count;
        }
    }
    pruned
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "aura_tool_result_test_{}_{}_{}",
            tag,
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn small_output_is_untouched() {
        let text = "短输出\n第二行";
        assert!(!exceeds_limits(text));
        let out = prune_content(text, Some("C:/logs/a.txt"), None);
        assert_eq!(out.text, text);
        assert_eq!(out.omitted_lines, 0);
        assert_eq!(out.omitted_bytes, 0);

        // 边界：恰好 2000 行 / 恰好 50KiB 不触发
        let exactly_lines = "x\n".repeat(MAX_LINES);
        assert_eq!(count_lines(&exactly_lines), MAX_LINES);
        assert!(!exceeds_limits(&exactly_lines));
        let exactly_bytes = "a".repeat(MAX_BYTES);
        assert!(!exceeds_limits(&exactly_bytes));
        // 再多 1 字节即触发
        let over_bytes = "a".repeat(MAX_BYTES + 1);
        assert!(exceeds_limits(&over_bytes));
    }

    #[test]
    fn prunes_by_lines_keeping_head_tail_and_counts() {
        let total_lines = 2600usize;
        let mut input = String::new();
        for i in 0..total_lines {
            input.push_str(&format!("LINE-{i:04}\n"));
        }
        assert!(exceeds_limits(&input));
        let outcome = prune_content(&input, Some("C:/logs/full.txt"), None);

        assert!(outcome.text.contains("LINE-0000"), "应保留头部首行");
        assert!(outcome.text.contains("LINE-0001"), "应保留头部多行");
        assert!(
            !outcome.text.contains("LINE-1300"),
            "中间内容应被省略，避免上下文爆炸"
        );
        assert!(outcome.text.contains("LINE-2599"), "应保留尾部末行");
        assert!(outcome.text.contains(MARKER_KEY));
        assert!(outcome.text.contains("完整输出：C:/logs/full.txt"));
        let expected_omitted = total_lines - SIDE_LINE_BUDGET * 2;
        assert_eq!(outcome.omitted_lines, expected_omitted);
        assert!(outcome.text.contains(&format!("{} 行", expected_omitted)));
        assert!(outcome.omitted_bytes > 0);
        assert!(outcome.text.contains("字节"));
        assert!(
            count_lines(&outcome.text) <= MAX_LINES,
            "裁剪后行数应回落到上限内：{}",
            count_lines(&outcome.text)
        );
        assert!(outcome.text.len() < input.len(), "裁剪后体积应小于原输出");
    }

    #[test]
    fn prunes_by_bytes_and_handles_single_huge_line_utf8_safely() {
        // 单行中超长中文，无换行可切
        let input = "中".repeat(25_000); // 75KB 字节
        assert!(exceeds_limits(&input));
        let outcome = prune_content(&input, Some("D:/logs/huge.txt"), None);
        assert!(outcome.text.len() <= MAX_BYTES + 512);
        assert!(outcome.omitted_bytes > 10_000);
        assert!(outcome.omitted_lines == 0, "单行内部裁剪不虚报整行省略");
        assert!(outcome.text.contains('中'));
        assert!(outcome.text.contains(MARKER_KEY));
        assert!(outcome.text.contains("完整输出：D:/logs/huge.txt"));
        // 字符串合法（无半截 UTF-8）且可解析为正常 UTF-8
        assert!(std::str::from_utf8(outcome.text.as_bytes()).is_ok());
    }

    #[test]
    fn govern_persists_full_output_and_marker_is_recoverable() {
        let dir = temp_dir("persist");
        let input: String = (0..2400)
            .map(|i| format!("行{i}: {}", "内容".repeat(20)))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(exceeds_limits(&input));
        let governed = govern_tool_output("read_file", &input, &dir);
        let path = saved_path_from_pruned(&governed).expect("marker 必须携带完整输出路径");
        assert!(governed.contains(MARKER_KEY));
        assert!(governed.len() < input.len());
        assert!(governed.contains("省略中间"));
        assert!(governed.contains("行"));
        assert!(governed.contains("字节"));
        // 落盘内容与原输出完全一致，且可经 marker 恢复
        assert_eq!(fs::read_to_string(path).unwrap(), input);
        assert_eq!(recover_full_output(&governed).as_deref(), Some(input.as_str()));
        // 路径不要落在工作区（这里明确位于传入的输出目录）
        assert!(Path::new(path).starts_with(&dir));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn model_can_read_saved_output_via_readonly_root() {
        let dir = temp_dir("readback");
        let ws = temp_dir("readback_ws");
        fs::create_dir_all(&ws).unwrap();
        let input: String = (0..2300)
            .map(|i| format!("line {i}\n"))
            .collect();
        let governed = govern_tool_output("read_file", &input, &dir);
        let path = saved_path_from_pruned(&governed)
            .expect("裁剪结果必须携带完整输出路径")
            .to_string();
        let scope = crate::tools::AccessScope::new(ws.clone(), Vec::new())
            .unwrap()
            .with_read_root(dir.clone());
        // 只读工具可按路径读取完整输出
        let read = crate::tools::fs_ops::read_file(
            &scope,
            &serde_json::json!({ "path": path }),
        )
        .expect("只读工具应能读取工具完整输出目录");
        assert!(read.result.contains("line 2299"));
        // 写入仍不得落入只读根
        let write = crate::tools::write_ops::write_file(
            &scope,
            &serde_json::json!({ "path": path, "content": "x" }),
        );
        assert!(write.is_err(), "只读根不能被写入工具改写");
        let _ = fs::remove_dir_all(&ws);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn governance_never_fails_tool_when_save_fails() {
        let base = temp_dir("savefail");
        fs::create_dir_all(&base).unwrap();
        let file_as_dir = base.join("not_a_dir");
        fs::write(&file_as_dir, "x").unwrap();
        let input = "line\n".repeat(MAX_LINES + 100);
        let governed = govern_tool_output("run_script", &input, &file_as_dir);
        assert!(governed.contains(MARKER_KEY));
        assert!(governed.contains("完整输出保存失败"));
        assert!(governed.contains("省略中间"));
        assert!(governed.len() < input.len());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn history_pruner_is_idempotent_and_preserves_tags_and_order() {
        let dir = temp_dir("history");
        let big: String = (0..2300)
            .map(|i| format!("old-{i}-{}", "数据".repeat(20)))
            .collect::<Vec<_>>()
            .join("\n");
        let small = "小结果\n第二行";
        let first = format!(
            "<tool_result name=\"read_file\" target=\"/big.txt\">{big}</tool_result>"
        );
        let second =
            format!("<tool_result name=\"read_file\" target=\"/small.txt\">{small}</tool_result>");
        let combined = format!("{first}\n{second}");
        let mut history = vec![
            Value::Null,
            serde_json::json!({"role":"assistant","content":"<tool>{}</tool>"}),
            serde_json::json!({"role":"user","content": combined}),
            serde_json::json!({"role":"assistant","content":"已读取"}),
        ];
        history.remove(0);

        let n = prune_history_tool_results(&mut history, &dir);
        assert_eq!(n, 1, "只裁剪超限的那一个大结果");
        let content = history[1]["content"].as_str().unwrap();
        assert!(content.contains("<tool_result name=\"read_file\" target=\"/big.txt\">"));
        assert!(content.contains(MARKER_KEY));
        assert!(content.contains("<tool_result name=\"read_file\" target=\"/small.txt\">"));
        assert!(content.contains("小结果\n第二行"), "小结果必须原样保留");
        assert!(!content.contains("old-1200"), "中间大内容应被移除");
        let path = saved_path_from_pruned(content).expect("应保留完整路径");
        assert!(fs::read_to_string(path).unwrap().contains("old-1200"));
        // 顺序：大结果块在前，小结果块依旧在后
        assert!(
            content.find("target=\"/big.txt\"").unwrap()
                < content.find("target=\"/small.txt\"").unwrap()
        );

        // 第二次运行幂等：不重复保存/改写
        let snapshot = history[1]["content"].clone();
        assert_eq!(prune_history_tool_results(&mut history, &dir), 0);
        assert_eq!(history[1]["content"], snapshot);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn history_pruner_ignores_small_and_non_tool_messages() {
        let dir = temp_dir("history_small");
        let mut history = vec![
            serde_json::json!({"role":"assistant","content":"普通回答"}),
            serde_json::json!({"role":"user","content":"普通用户消息"}),
            serde_json::json!({
                "role":"user",
                "content":"<tool_result name=\"read_file\">小结果</tool_result>"
            }),
        ];
        let before = history.clone();
        assert_eq!(prune_history_tool_results(&mut history, &dir), 0);
        assert_eq!(history, before);
    }
}
