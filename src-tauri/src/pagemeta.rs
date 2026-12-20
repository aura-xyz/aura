//! 网页元信息抓取（v0.9.0 P3）。
//!
//! 内置浏览器用 iframe 承载网页：跨域 iframe 的 DOM 读不到，
//! 因此由后端做一次轻量 GET（仅 http/https、限制体积与超时、不执行 JS），
//! 提取标题、描述与正文摘录，供标签页标题与「附加当前页到对话」使用。
//!
//! 安全：拒绝本机 / 内网主机名与私有地址，避免被当成 SSRF 跳板；
//! 不跟随未知协议，重定向最多 5 跳。

use std::net::IpAddr;
use std::time::Duration;

use futures_util::StreamExt;
use serde::Serialize;

/// 最多读取的 HTML 字节数（防止超大页面占内存）。
const MAX_HTML_BYTES: usize = 512 * 1024;

/// 从网页提取的元信息。
#[derive(Debug, Clone, Default, Serialize)]
pub struct PageMeta {
    /// 原始 URL
    pub url: String,
    /// 最终 URL（经过重定向后）
    pub final_url: String,
    pub status: u16,
    pub title: String,
    pub description: String,
    pub excerpt: String,
    pub content_type: String,
}

#[derive(Debug, Clone, Default)]
struct Extracted {
    title: String,
    description: String,
    excerpt: String,
}

/// 在 `haystack` 中从 `from` 开始按 ASCII 不区分大小写查找 `needle`。
fn find_ci(haystack: &str, needle: &str, from: usize) -> Option<usize> {
    if needle.is_empty() || from >= haystack.len() {
        return None;
    }
    let hb = haystack.as_bytes();
    let nb = needle.as_bytes();
    if nb.len() > hb.len() {
        return None;
    }
    (from..=hb.len() - nb.len()).find(|&i| hb[i..i + nb.len()].eq_ignore_ascii_case(nb))
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    out.push('…');
    out
}

/// 解码常见 HTML 实体与十进制/十六进制数字实体。
fn decode_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find('&') {
        out.push_str(&rest[..pos]);
        let after = &rest[pos..];
        let semi = after[1..].find(';').map(|i| i + 1);
        if let Some(end) = semi.filter(|&e| e <= 10) {
            let entity = &after[1..end];
            let decoded = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" | "#39" => Some('\''),
                "nbsp" => Some(' '),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => {
                    entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                rest = &after[end + 1..];
                continue;
            }
        }
        out.push('&');
        rest = &after[1..];
    }
    out.push_str(rest);
    out
}

/// 从 `<meta ...>` 标签里解析属性值。
fn parse_attr(tag: &str, attr: &str) -> Option<String> {
    let mut from = 0;
    while let Some(pos) = find_ci(tag, attr, from) {
        let before_ok = pos == 0
            || (!tag.as_bytes()[pos - 1].is_ascii_alphanumeric()
                && tag.as_bytes()[pos - 1] != b'-');
        if before_ok {
            let rest = tag[pos + attr.len()..].trim_start();
            if let Some(after_eq) = rest.strip_prefix('=') {
                let val_part = after_eq.trim_start();
                if let Some(q) = val_part.chars().next().filter(|c| *c == '"' || *c == '\'') {
                    let inner = &val_part[1..];
                    if let Some(end) = inner.find(q) {
                        return Some(decode_entities(&inner[..end]).trim().to_string());
                    }
                } else {
                    let end = val_part
                        .find(|c: char| c.is_whitespace() || c == '>')
                        .unwrap_or(val_part.len());
                    if end > 0 {
                        return Some(decode_entities(&val_part[..end]).trim().to_string());
                    }
                }
            }
        }
        from = pos + attr.len().max(1);
    }
    None
}

fn extract_title(html: &str) -> String {
    let Some(start_tag) = find_ci(html, "<title", 0) else {
        return String::new();
    };
    let Some(gt) = html[start_tag..].find('>').map(|i| start_tag + i + 1) else {
        return String::new();
    };
    let Some(close) = find_ci(html, "</title", gt) else {
        return String::new();
    };
    truncate_chars(&collapse_ws(&decode_entities(&html[gt..close])), 200)
}

/// 依次按属性键找 `<meta>` content；`keys` 为 `name` / `property` 的可用值。
fn extract_meta_content(html: &str, keys: &[&str]) -> Option<String> {
    let mut from = 0;
    while let Some(pos) = find_ci(html, "<meta", from) {
        let end = html[pos..].find('>').map(|i| pos + i + 1)?;
        let tag = &html[pos..end];
        let key = parse_attr(tag, "name")
            .or_else(|| parse_attr(tag, "property"))
            .or_else(|| parse_attr(tag, "itemprop"));
        if let Some(k) = key {
            if keys.iter().any(|want| k.eq_ignore_ascii_case(want)) {
                if let Some(content) = parse_attr(tag, "content") {
                    let cleaned = collapse_ws(&content);
                    if !cleaned.is_empty() {
                        return Some(cleaned);
                    }
                }
            }
        }
        from = end;
    }
    None
}

/// 去掉 script/style/noscript 块与所有标签，得到可读正文。
fn html_to_text(html: &str) -> String {
    let mut cleaned = String::with_capacity(html.len());
    let mut pos = 0;
    while pos < html.len() {
        let lower_start = ["<script", "<style", "<noscript"]
            .iter()
            .filter_map(|tag| find_ci(html, tag, pos))
            .min();
        let Some(start) = lower_start else {
            cleaned.push_str(&html[pos..]);
            break;
        };
        cleaned.push_str(&html[pos..start]);
        // 找到这个块对应的结束标签；没有就丢掉剩余部分
        let close_name = if find_ci(html, "<script", start) == Some(start) {
            "</script"
        } else if find_ci(html, "<style", start) == Some(start) {
            "</style"
        } else {
            "</noscript"
        };
        match find_ci(html, close_name, start) {
            Some(close) => {
                let after = html[close..]
                    .find('>')
                    .map(|i| close + i + 1)
                    .unwrap_or(html.len());
                pos = after;
            }
            None => break,
        }
    }

    let mut text = String::with_capacity(cleaned.len());
    let mut in_tag = false;
    for ch in cleaned.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                text.push(' ');
            }
            _ if !in_tag => text.push(ch),
            _ => {}
        }
    }
    collapse_ws(&decode_entities(&text))
}

/// 纯函数：从 HTML 提取标题、描述、摘要。
fn extract_meta(html: &str, max_chars: usize) -> Extracted {
    let title = {
        let t = extract_title(html);
        if !t.is_empty() {
            t
        } else {
            extract_meta_content(html, &["og:title", "twitter:title"]).unwrap_or_default()
        }
    };
    let description = extract_meta_content(
        html,
        &["description", "og:description", "twitter:description"],
    )
    .unwrap_or_default();
    let body = html_to_text(html);
    let excerpt = truncate_chars(&body, max_chars);
    Extracted {
        title: truncate_chars(&title, 200),
        description: truncate_chars(&description, 400),
        excerpt,
    }
}

/// 拒绝本机 / 内网主机，避免后端抓取被用来探测内网服务。
fn forbidden_host(host: &str) -> bool {
    let h = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = h.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => {
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast()
            }
            IpAddr::V6(v6) => {
                let seg = v6.segments();
                v6.is_loopback()
                    || v6.is_unspecified()
                    || (seg[0] & 0xfe00) == 0xfc00
                    || (seg[0] & 0xffc0) == 0xfe80
            }
        };
    }
    false
}

/// 抓取网页并提取元信息（仅 http/https，限制体积/超时，不执行脚本）。
#[tauri::command]
pub async fn fetch_page_meta(url: String, max_chars: Option<usize>) -> Result<PageMeta, String> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| "无效的网址".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("仅支持 http / https 网页".into());
    }
    if parsed
        .host_str()
        .map(forbidden_host)
        .unwrap_or(true)
    {
        return Err("出于安全考虑，不抓取本机或内网地址".into());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .connect_timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::limited(5))
        .user_agent("Aura/0.9 (page meta)")
        .build()
        .map_err(|e| format!("创建请求失败：{e}"))?;

    let resp = client
        .get(parsed.clone())
        .header(
            reqwest::header::ACCEPT,
            "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1",
        )
        .send()
        .await
        .map_err(|e| format!("抓取网页失败：{e}"))?;

    let final_url = resp.url().to_string();
    let status = resp.status().as_u16();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let mut bytes: Vec<u8> = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("读取网页失败：{e}"))?;
        let remaining = MAX_HTML_BYTES.saturating_sub(bytes.len());
        if remaining == 0 {
            break;
        }
        if chunk.len() > remaining {
            bytes.extend_from_slice(&chunk[..remaining]);
            break;
        }
        bytes.extend_from_slice(&chunk);
    }
    let body = String::from_utf8_lossy(&bytes);
    let max = max_chars.unwrap_or(1200).clamp(200, 4000);
    let ct = content_type.to_ascii_lowercase();
    let extracted = if ct.is_empty() || ct.contains("html") || ct.contains("xml") {
        extract_meta(&body, max)
    } else if ct.starts_with("text/") {
        Extracted {
            title: String::new(),
            description: String::new(),
            excerpt: truncate_chars(&collapse_ws(&body), max),
        }
    } else {
        Extracted::default()
    };

    Ok(PageMeta {
        url: parsed.to_string(),
        final_url,
        status,
        title: extracted.title,
        description: extracted.description,
        excerpt: extracted.excerpt,
        content_type,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_title_description_and_excerpt() {
        let html = r#"<!doctype html>
        <html><head>
          <title>  Hello &amp; 世界 </title>
          <meta name="description" content="A demo page &quot;quoted&quot;">
          <meta property="og:title" content="OG Title">
        </head><body>
          <script>alert("x")</script>
          <style>body{color:red}</style>
          <h1>Heading</h1><p>First&nbsp;paragraph &lt;ok&gt;.</p>
        </body></html>"#;
        let out = extract_meta(html, 1000);
        assert_eq!(out.title, "Hello & 世界");
        assert_eq!(out.description, "A demo page \"quoted\"");
        assert!(out.excerpt.contains("Heading First paragraph <ok>."));
        assert!(!out.excerpt.contains("alert"));
        assert!(!out.excerpt.contains("color:red"));
    }

    #[test]
    fn falls_back_to_og_title_and_truncates() {
        let html = r#"<html><head><meta property="og:title" content="Fallback"></head>
        <body><p>abcdefghijklmnopqrstuvwxyz</p></body></html>"#;
        let out = extract_meta(html, 10);
        assert_eq!(out.title, "Fallback");
        assert!(out.excerpt.ends_with('…'));
        assert_eq!(out.excerpt.chars().count(), 11);
    }

    #[test]
    fn blocks_local_and_private_hosts() {
        assert!(forbidden_host("localhost"));
        assert!(forbidden_host("127.0.0.1"));
        assert!(forbidden_host("192.168.1.10"));
        assert!(forbidden_host("10.0.0.2"));
        assert!(forbidden_host("169.254.169.254"));
        assert!(forbidden_host("[::1]"));
        assert!(forbidden_host("printer.local"));
        assert!(!forbidden_host("example.com"));
        assert!(!forbidden_host("8.8.8.8"));
    }

    #[test]
    fn rejects_non_http_urls() {
        // 同步校验逻辑：命令里走 Url::parse + scheme 判断
        let err = reqwest::Url::parse("file:///etc/passwd").unwrap();
        assert!(!matches!(err.scheme(), "http" | "https"));
    }
}
