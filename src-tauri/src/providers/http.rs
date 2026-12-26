//! Provider 共用的 HTTP 工具（v0.6.2）
//!
//! 从 `market.rs` 抽出来的网络底座。原先这些函数只服务官方 registry，
//! 接入第二个源之后它们要同时服务多个源——放在 `providers/` 下更合适，
//! 也避免 `market`（安装管线）与 `providers`（源）互相依赖形成环。

use std::time::Duration;

/// 构造 HTTP 客户端。
///
/// 超时取值的理由见注释：国内访问 raw 常被阻断，界面里「点开市场就转圈」
/// 的那一段，宁可早失败早换线路。
pub fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        // 6 秒连不上基本可以判定这条线路不通
        .connect_timeout(Duration::from_secs(6))
        // 单请求总共 20 秒
        .timeout(Duration::from_secs(20))
        .user_agent("aura-skill-market")
        .build()
        .map_err(|e| format!("初始化网络客户端失败：{e}"))
}

/// 把 reqwest 错误压成一句短话。
///
/// 原始错误形如 `error sending request for url (https://…)`——把整条 URL
/// 甩给用户零信息量，还把界面撑成一堵墙。
pub fn describe_err(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "连接超时".to_string()
    } else if e.is_connect() {
        "无法连接".to_string()
    } else if let Some(status) = e.status() {
        format!("HTTP {}", status.as_u16())
    } else {
        "请求失败".to_string()
    }
}

/// 依次尝试多个地址，返回第一份成功的内容；全失败时把原因合并。
///
/// 合并时去重：三条线路的失败原因常常一模一样（都被同一台主机挡了），
/// 重复三遍只是噪音。
pub async fn fetch_first(urls: &[String]) -> Result<Vec<u8>, String> {
    let client = client()?;
    let mut reasons: Vec<String> = Vec::new();
    for url in urls {
        match client.get(url).send().await {
            Ok(resp) => {
                if !resp.status().is_success() {
                    reasons.push(format!("HTTP {}", resp.status().as_u16()));
                    continue;
                }
                match resp.bytes().await {
                    Ok(bytes) => return Ok(bytes.to_vec()),
                    Err(e) => reasons.push(describe_err(&e)),
                }
            }
            Err(e) => reasons.push(describe_err(&e)),
        }
    }
    Err(dedupe_join(reasons))
}

/// 并发抢答：多条地址同时请求，**最早成功的那个立即返回**。
///
/// 串行时「raw 被阻断 → 等 6 秒 → 镜像再试」会让市场页空转十几秒，
/// 清单只有几 KB，并发的成本可以忽略。
///
/// 注意不能按地址顺序依次 `await`：那样等于「按顺序返回」——第一个地址
/// 慢 20 秒时，第二个地址 1 秒就返回了也拿不到（等第一超时后才发现第一
/// 失败了），镜像竞速形同虚设。必须用 `JoinSet::join_next()` 谁先完成用谁。
pub async fn fetch_race(urls: &[String]) -> Result<Vec<u8>, String> {
    if urls.is_empty() {
        return Err("没有可用的下载地址".into());
    }
    let client = client()?;
    let mut set = tokio::task::JoinSet::new();
    for url in urls {
        let c = client.clone();
        let u = url.clone();
        set.spawn(async move {
            let result = match c.get(&u).send().await {
                Ok(resp) => {
                    if !resp.status().is_success() {
                        Err(format!("HTTP {}", resp.status().as_u16()))
                    } else {
                        resp.bytes()
                            .await
                            .map(|b| b.to_vec())
                            .map_err(|e| describe_err(&e))
                    }
                }
                Err(e) => Err(describe_err(&e)),
            };
            (u, result)
        });
    }

    let mut reasons: Vec<String> = Vec::new();
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok((_url, Ok(bytes))) => {
                // 拿到第一个成功结果就收工，其余任务一律取消
                set.abort_all();
                return Ok(bytes);
            }
            Ok((_url, Err(e))) => reasons.push(e),
            Err(e) => reasons.push(format!("请求任务异常: {e}")),
        }
    }
    Err(dedupe_join(reasons))
}

/// 合并失败原因，去重后用「；」连接。
///
/// 用 `HashSet` 保序去重而不是 `Vec::dedup()`：后者只合并**相邻**重复，
/// 两条同样的「连接超时」中间夹了条「HTTP 404」就各占一份。
pub fn dedupe_join(reasons: Vec<String>) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for r in reasons {
        let t = r.trim();
        if t.is_empty() || !seen.insert(t.to_string()) {
            continue;
        }
        out.push(t.to_string());
    }
    if out.is_empty() {
        "请求失败".to_string()
    } else {
        out.join("；")
    }
}

/// 下载二进制内容（安装包）。
pub async fn download_bytes(urls: &[String]) -> Result<Vec<u8>, String> {
    fetch_first(urls).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// 起一个极简 HTTP 服务：读完请求行/头后延迟 `delay_ms`，回 `body`。
    fn serve_once(body: &'static str, delay_ms: u64) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                if delay_ms > 0 {
                    std::thread::sleep(Duration::from_millis(delay_ms));
                }
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        format!("http://{addr}/")
    }

    /// 竞速必须「最早成功即返回」，不是按 URL 顺序依次等。
    ///
    /// 旧实现把任务 spawn 后仍按地址顺序 `await`：第一个地址慢 700ms 时，
    /// 第二个 0ms 就返回了也要干等，镜像竞速等于没做。本机回环地址需要
    /// 排除代理（`NO_PROXY=127.0.0.1,localhost`），与其它网络用例同口径。
    #[tokio::test]
    async fn fetch_race_returns_first_success_not_first_url() {
        let slow = serve_once("slow", 900);
        let fast = serve_once("fast", 0);
        let start = std::time::Instant::now();
        let out = fetch_race(&[slow, fast]).await.unwrap();
        let elapsed = start.elapsed();
        assert_eq!(out, b"fast", "应先拿到已成功的镜像响应");
        assert!(
            elapsed < Duration::from_millis(600),
            "等第一个慢地址超时说明竞速退化成按序等待：{elapsed:?}"
        );
    }

    #[test]
    fn dedupe_join_removes_non_adjacent_duplicates() {
        let joined = dedupe_join(vec![
            "连接超时".into(),
            "HTTP 404".into(),
            "连接超时".into(),
            "  ".into(),
        ]);
        assert_eq!(joined, "连接超时；HTTP 404");
        assert_eq!(dedupe_join(vec![]), "请求失败");
    }
}
