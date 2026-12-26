//! 工具批次调度：只读工具的最小并发上限与顺序保证。
//!
//! 只允许纯只读、无审批、无副作用的三个内置工具同批并行；写入 / 执行 /
//! 审批 / MCP / 技能加载均作为独占屏障串行执行，避免前后依赖被打乱。

use std::future::Future;

use futures_util::future::join_all;
use futures_util::stream::{self, StreamExt};

/// 同一批只读工具的最大并发数（小上限，避免打满阻塞线程池）。
pub const MAX_READONLY_PARALLEL: usize = 4;

/// 仅这三个只读工具允许同批并行。
///
/// 刻意不包含 `parse_document`（Office 文档解析更重）与 `load_skill`
/// （会改变同轮后续调用的权限闸门）。
pub fn is_parallel_readonly(name: &str) -> bool {
    matches!(name, "list_files" | "read_file" | "search_workspace")
}

/// 调度批次（供结构测试与诊断）：连续的只读并行调用合成一个并行批，
/// 其余工具各自成为串行独占批（exclusive 屏障）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolBatch {
    pub parallel: bool,
    pub positions: Vec<usize>,
}

/// 把按调用顺序排列的工具名切成批次。
pub fn plan_batches(names: &[&str]) -> Vec<ToolBatch> {
    let mut out = Vec::new();
    let mut current: Vec<usize> = Vec::new();
    let flush = |out: &mut Vec<ToolBatch>, current: &mut Vec<usize>| {
        if !current.is_empty() {
            out.push(ToolBatch {
                parallel: true,
                positions: std::mem::take(current),
            });
        }
    };
    for (pos, name) in names.iter().enumerate() {
        if is_parallel_readonly(name) {
            current.push(pos);
        } else {
            flush(&mut out, &mut current);
            out.push(ToolBatch {
                parallel: false,
                positions: vec![pos],
            });
        }
    }
    flush(&mut out, &mut current);
    out
}

/// 按输入顺序执行任意 Future 列表：最多 `limit` 个并发，返回值严格保持
/// 输入顺序（即使后发先至也不乱序）。
pub async fn run_bounded_in_order<Fut, T>(futures: Vec<Fut>, limit: usize) -> Vec<T>
where
    Fut: Future<Output = T>,
{
    if futures.is_empty() {
        return Vec::new();
    }
    let limit = limit.max(1);
    let mut out = Vec::with_capacity(futures.len());
    let mut chunks = stream::iter(futures).chunks(limit);
    while let Some(chunk) = chunks.next().await {
        out.extend(join_all(chunk).await);
    }
    out
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    use super::*;

    #[test]
    fn parallel_whitelist_is_exactly_three_readonly_tools() {
        for name in ["list_files", "read_file", "search_workspace"] {
            assert!(is_parallel_readonly(name), "{name} 应允许并行");
        }
        for name in [
            "write_file",
            "string_replace",
            "replace_lines",
            "run_script",
            "parse_document",
            "load_skill",
            "mcp_demo_tool",
            "todo_update",
        ] {
            assert!(!is_parallel_readonly(name), "{name} 必须保持串行");
        }
    }

    #[test]
    fn plan_batches_groups_reads_and_builds_exclusive_barriers() {
        let names = [
            "read_file",
            "list_files",
            "search_workspace",
            "write_file",
            "read_file",
            "run_script",
            "search_workspace",
            "read_file",
        ];
        let batches = plan_batches(&names);
        assert_eq!(
            batches,
            vec![
                ToolBatch { parallel: true, positions: vec![0, 1, 2] },
                ToolBatch { parallel: false, positions: vec![3] },
                ToolBatch { parallel: true, positions: vec![4] },
                ToolBatch { parallel: false, positions: vec![5] },
                ToolBatch { parallel: true, positions: vec![6, 7] },
            ]
        );
        // 展开顺序必须与调用顺序完全一致
        let flat: Vec<usize> = batches.iter().flat_map(|b| b.positions.clone()).collect();
        assert_eq!(flat, (0..names.len()).collect::<Vec<_>>());
        // 并行批不得包含白名单之外的工具
        for b in &batches {
            if b.parallel {
                assert!(b.positions.iter().all(|p| is_parallel_readonly(names[*p])));
            } else {
                assert_eq!(b.positions.len(), 1);
            }
        }
    }

    #[test]
    fn plan_batches_keeps_write_and_approval_tools_serial() {
        let names = ["read_file", "write_file", "list_files", "run_script", "search_workspace"];
        let batches = plan_batches(&names);
        assert!(batches.iter().filter(|b| !b.parallel).count() == 2);
        assert!(batches[1] == ToolBatch { parallel: false, positions: vec![1] });
        assert!(batches[3] == ToolBatch { parallel: false, positions: vec![3] });
    }

    #[tokio::test]
    async fn run_bounded_in_order_keeps_order_and_caps_concurrency() {
        let current = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let mut futures = Vec::new();
        for i in 0..9usize {
            let current = current.clone();
            let peak = peak.clone();
            futures.push(async move {
                let now = current.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(now, Ordering::SeqCst);
                // 让先发出的任务更慢，确保完成顺序 ≠ 提交顺序
                let delay = if i == 0 { 40 } else { 5 + (i % 3) as u64 * 4 };
                tokio::time::sleep(Duration::from_millis(delay)).await;
                current.fetch_sub(1, Ordering::SeqCst);
                i
            });
        }
        let result: Vec<usize> = run_bounded_in_order(futures, MAX_READONLY_PARALLEL).await;
        assert_eq!(result, (0..9).collect::<Vec<_>>(), "结果必须严格按调用顺序返回");
        let peak = peak.load(Ordering::SeqCst);
        assert!(peak > 1, "应真正并发执行，峰值={peak}");
        assert!(
            peak <= MAX_READONLY_PARALLEL,
            "并发不得超过上限 {}，峰值={peak}",
            MAX_READONLY_PARALLEL
        );
    }

    #[tokio::test]
    async fn run_bounded_in_order_handles_empty_and_single() {
        let empty: Vec<std::future::Ready<usize>> = Vec::new();
        let out: Vec<usize> = run_bounded_in_order(empty, 4).await;
        assert!(out.is_empty());
        let one = vec![std::future::ready(7usize)];
        let out: Vec<usize> = run_bounded_in_order(one, 4).await;
        assert_eq!(out, vec![7]);
    }
}
