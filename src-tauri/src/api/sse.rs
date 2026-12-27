use std::collections::VecDeque;
use std::pin::Pin;
use std::task::{Context, Poll};

use super::error::{classify_reqwest, ApiError};
use futures_util::Stream;
use serde::Serialize;
use serde_json::Value;

/// 上游在流式最后一个 chunk 里下发的用量（需 `stream_options.include_usage`）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct TokenUsage {
    pub input: u64,
    pub output: u64,
    pub total: u64,
}

/// 一次原生 `tool_calls` 调用的累积结果（OpenAI 协议按 index 分帧下发）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NativeToolCall {
    /// 函数名（约定在首帧整体下发，先到先得）
    pub name: String,
    /// 参数 JSON 文本，跨帧拼接
    pub args: String,
}

/// 原生 tool_calls 的 index 上限：异常上游（或畸形帧）给出离谱 index 时
/// 不至于把内存撑开。
const MAX_NATIVE_TOOLS: usize = 32;

/// 增量解析 SSE 行，提取 delta.content 文本
pub struct SseParser {
    buf: Vec<u8>,
    out: VecDeque<String>,
    reasoning: String,
    usage: Option<TokenUsage>,
    native_tools: Vec<NativeToolCall>,
    event_count: usize,
    raw_tail: String,
    finished: bool,
}

const RAW_TAIL_MAX: usize = 4000;

impl SseParser {
    pub fn new() -> Self {
        Self {
            buf: Vec::new(),
            out: VecDeque::new(),
            reasoning: String::new(),
            usage: None,
            native_tools: Vec::new(),
            event_count: 0,
            raw_tail: String::new(),
            finished: false,
        }
    }

    pub fn feed(&mut self, chunk: &[u8]) {
        self.buf.extend_from_slice(chunk);
        while let Some(pos) = self.buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&line);
            self.handle_line(&line);
        }
    }

    fn handle_line(&mut self, raw: &str) {
        let line = raw.trim();
        let Some(data) = line.strip_prefix("data:") else {
            return;
        };
        let data = data.trim();
        self.event_count += 1;
        self.raw_tail.push_str(data);
        self.raw_tail.push('\n');
        if self.raw_tail.len() > RAW_TAIL_MAX {
            let cut = self.raw_tail.len() - RAW_TAIL_MAX;
            let mut chars = self.raw_tail.char_indices().skip_while(|(i, _)| *i < cut);
            if let Some((i, _)) = chars.next() {
                self.raw_tail.drain(..i);
            }
        }
        if data == "[DONE]" {
            self.finished = true;
            return;
        }
        let Ok(value) = serde_json::from_str::<Value>(data) else {
            return;
        };
        // usage 是一个独立的 chunk（choices 为空），必须在解析 delta 之前看，
        // 否则这一帧会被当成空内容直接丢掉。
        if let Some(usage) = value.get("usage") {
            let input = usage
                .get("prompt_tokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let output = usage
                .get("completion_tokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let total = usage
                .get("total_tokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(input + output);
            if input > 0 || output > 0 || total > 0 {
                self.usage = Some(TokenUsage { input, output, total });
            }
        }
        let delta = value
            .get("choices")
            .and_then(|c| c.get(0))
            .and_then(|c| c.get("delta"));
        let text = delta
            .and_then(|d| d.get("content"))
            .and_then(|c| c.as_str());
        if let Some(text) = text {
            if !text.is_empty() {
                self.out.push_back(text.to_string());
            }
        }
        // 本地/兼容服务常见的思考字段名：reasoning / reasoning_content / thinking
        for key in ["reasoning", "reasoning_content", "thinking"] {
            if let Some(r) = delta.and_then(|d| d.get(key)).and_then(|r| r.as_str()) {
                if !r.is_empty() {
                    self.reasoning.push_str(r);
                }
            }
        }
        if let Some(details) = delta.and_then(|d| d.get("reasoning_details")) {
            if let Some(arr) = details.as_array() {
                for item in arr {
                    if let Some(t) = item.get("text").and_then(|t| t.as_str()) {
                        if !t.is_empty() {
                            self.reasoning.push_str(t);
                        }
                    }
                }
            }
        }
        // 原生 tool_calls：按 index 分帧下发，name 一般只在首帧，
        // arguments 被切成多段。逐帧累积，流结束后由调用方取走。
        if let Some(arr) = delta.and_then(|d| d.get("tool_calls")).and_then(|a| a.as_array()) {
            for tc in arr {
                let idx = tc.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                if idx >= MAX_NATIVE_TOOLS {
                    continue;
                }
                while self.native_tools.len() <= idx {
                    self.native_tools.push(NativeToolCall::default());
                }
                let slot = &mut self.native_tools[idx];
                if let Some(name) = tc.pointer("/function/name").and_then(|n| n.as_str()) {
                    if slot.name.is_empty() && !name.is_empty() {
                        slot.name.push_str(name);
                    }
                }
                match tc.pointer("/function/arguments") {
                    Some(Value::String(s)) => slot.args.push_str(s),
                    // 少数实现首帧直接给对象而非字符串
                    Some(v) if v.is_object() && slot.args.is_empty() => {
                        slot.args = v.to_string();
                    }
                    _ => {}
                }
            }
        }
    }

    pub fn next(&mut self) -> Option<String> {
        self.out.pop_front()
    }

    pub fn take_reasoning(&mut self) -> String {
        std::mem::take(&mut self.reasoning)
    }

    /// 是否还有未取走的思考内容（流式唤醒用，取走前会一直为 true）。
    pub fn has_reasoning(&self) -> bool {
        !self.reasoning.is_empty()
    }

    /// 取走累积的原生 tool_calls（空名条目一并丢弃：没有名字无法执行）。
    pub fn take_tool_calls(&mut self) -> Vec<NativeToolCall> {
        std::mem::take(&mut self.native_tools)
            .into_iter()
            .filter(|t| !t.name.is_empty())
            .collect()
    }

    /// 取走本帧的用量；调用方负责跨多个 LLM 请求累加。
    pub fn take_usage(&mut self) -> Option<TokenUsage> {
        self.usage.take()
    }

    pub fn diag(&self) -> (usize, String) {
        (self.event_count, self.raw_tail.clone())
    }

    pub fn is_finished(&self) -> bool {
        self.finished && self.out.is_empty()
    }
}

/// OpenAI 兼容 SSE 响应流：按需拉取字节块，增量解析出文本。
pub struct ChatStream {
    inner: Pin<Box<dyn Stream<Item = Result<bytes::Bytes, reqwest::Error>> + Send>>,
    parser: SseParser,
    pending: Option<ApiError>,
    done: bool,
    /// 是否用空串「心跳」唤醒消费方去取思考内容（仅 runner 打开）。
    ///
    /// 模型先长时间思考、正文还没来时，只收 reasoning 的帧不会产出 content，
    /// 消费方 `stream.next()` 一直 Pending 看不到思考过程；打开后每有新的
    /// reasoning 就先 yield 空串，runner 借此把它取走并发 `agent:thinking`。
    ping_reasoning: bool,
    /// 本地单槽位信号量许可：随流存活，流结束/取消（Drop）时释放。
    _permit: Option<tokio::sync::OwnedSemaphorePermit>,
}

impl ChatStream {
    pub(super) fn new(resp: reqwest::Response) -> Self {
        Self {
            inner: Box::pin(resp.bytes_stream()),
            parser: SseParser::new(),
            pending: None,
            done: false,
            ping_reasoning: false,
            _permit: None,
        }
    }

    /// 挂上本地单槽位许可，直到本流被消费完或丢弃才释放。
    pub fn with_permit(mut self, permit: tokio::sync::OwnedSemaphorePermit) -> Self {
        self._permit = Some(permit);
        self
    }

    pub fn take_reasoning(&mut self) -> String {
        self.parser.take_reasoning()
    }

    /// 打开思考心跳：有未取走的 reasoning 时 `poll_next` 返回 `Ok("")` 唤醒
    /// 消费方来取走（正文优先，不改变正文分块顺序）。只给 runner 用，避免
    /// 其它只读正文的调用方陷入空串循环。
    pub fn enable_reasoning_pings(&mut self) {
        self.ping_reasoning = true;
    }

    pub fn take_usage(&mut self) -> Option<TokenUsage> {
        self.parser.take_usage()
    }

    /// 取走本轮累积的原生 tool_calls（流结束后调用）。
    pub fn take_tool_calls(&mut self) -> Vec<NativeToolCall> {
        self.parser.take_tool_calls()
    }

    pub fn diag(&self) -> (usize, String) {
        self.parser.diag()
    }
}

impl Stream for ChatStream {
    type Item = Result<String, ApiError>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        loop {
            if let Some(text) = this.parser.next() {
                return Poll::Ready(Some(Ok(text)));
            }
            if this.ping_reasoning && this.parser.has_reasoning() {
                return Poll::Ready(Some(Ok(String::new())));
            }
            if let Some(err) = this.pending.take() {
                this.done = true;
                return Poll::Ready(Some(Err(err)));
            }
            if this.done || this.parser.is_finished() {
                return Poll::Ready(None);
            }
            match Pin::new(&mut this.inner).poll_next(cx) {
                Poll::Ready(Some(Ok(chunk))) => {
                    this.parser.feed(&chunk);
                }
                Poll::Ready(Some(Err(err))) => {
                    this.pending = Some(classify_reqwest(err));
                }
                Poll::Ready(None) => {
                    this.done = true;
                }
                Poll::Pending => return Poll::Pending,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 流式 usage 帧没有 choices，必须单独收下；前端估算不能替代真实用量。
    #[test]
    fn sse_captures_usage_frame() {
        let mut parser = SseParser::new();
        parser.feed(b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":7,\"total_tokens\":19}}\n");
        assert_eq!(parser.next(), None);
        assert_eq!(
            parser.take_usage(),
            Some(TokenUsage { input: 12, output: 7, total: 19 })
        );
        assert_eq!(parser.take_usage(), None, "取走后不能重复计入");
    }

    #[test]
    fn sse_usage_without_total_falls_back_to_sum() {
        let mut parser = SseParser::new();
        parser.feed(b"data: {\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":4}}\n");
        assert_eq!(
            parser.take_usage(),
            Some(TokenUsage { input: 3, output: 4, total: 7 })
        );
    }

    #[test]
    fn sse_parses_split_chunks() {
        let mut parser = SseParser::new();
        let line = "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n";
        let bytes = line.as_bytes();
        parser.feed(&bytes[..20]);
        assert_eq!(parser.next(), None);
        parser.feed(&bytes[20..]);
        assert_eq!(parser.next().as_deref(), Some("你好"));
    }

    #[test]
    fn sse_accumulates_reasoning() {
        let mut parser = SseParser::new();
        let input = "data: {\"choices\":[{\"delta\":{\"reasoning\":\"思考一\"}}]}\n\
              data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"思考二\"}}]}\n\
              data: {\"choices\":[{\"delta\":{\"content\":\"答案\"}}]}\n";
        parser.feed(input.as_bytes());
        assert_eq!(parser.next().as_deref(), Some("答案"));
        assert_eq!(parser.take_reasoning(), "思考一思考二");
        assert_eq!(parser.take_reasoning(), "");
    }

    /// 本地兼容服务（部分 Ollama / llama.cpp 版本）用 `delta.thinking` 下思考内容
    #[test]
    fn sse_accumulates_thinking_field() {
        let mut parser = SseParser::new();
        let input = "data: {\"choices\":[{\"delta\":{\"thinking\":\"先想一步\"}}]}\n\
              data: {\"choices\":[{\"delta\":{\"content\":\"答\"}}]}\n";
        parser.feed(input.as_bytes());
        assert!(parser.has_reasoning());
        assert_eq!(parser.next().as_deref(), Some("答"));
        assert_eq!(parser.take_reasoning(), "先想一步");
        assert!(!parser.has_reasoning());
    }

    #[test]
    fn sse_extracts_reasoning_details_array() {
        let mut parser = SseParser::new();
        let input = "data: {\"choices\":[{\"delta\":{\"reasoning_details\":[\
            {\"type\":\"reasoning_text\",\"text\":\"详细思考\"}]}}]}\n";
        parser.feed(input.as_bytes());
        assert_eq!(parser.take_reasoning(), "详细思考");
        let (count, tail) = parser.diag();
        assert_eq!(count, 1);
        assert!(tail.contains("reasoning_details"));
    }

    #[test]
    fn sse_handles_done_and_empty() {
        let mut parser = SseParser::new();
        parser.feed(
            b"data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\ndata: {\"choices\":[{\"delta\":{}}]}\ndata: [DONE]\n",
        );
        assert_eq!(parser.next().as_deref(), Some("a"));
        assert_eq!(parser.next(), None);
        assert!(parser.is_finished());
    }

    #[test]
    fn sse_ignores_unknown_lines() {
        let mut parser = SseParser::new();
        parser.feed(b": OPENROUTER PROCESSING\nevent: message\n{\"x\":1}\n");
        assert_eq!(parser.next(), None);
        assert!(!parser.is_finished());
    }

    // ---- 原生 tool_calls ----

    /// llama.cpp（harmony 模型）把工具调用按 index 分帧下发：name 在首帧，
    /// arguments 被切成多段。拼不起来就会被当成「空输出」重试到超限。
    #[test]
    fn sse_accumulates_native_tool_call_fragments() {
        let mut parser = SseParser::new();
        let input = "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\
                     \"function\":{\"name\":\"list_files\",\"arguments\":\"\"}}]}}]}\n\
                     data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\
                     \"function\":{\"arguments\":\"{\\\"path\\\"\"}}]}}]}\n\
                     data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\
                     \"function\":{\"arguments\":\":\\\"/\\\"}\"}}]}}]}\n\
                     data: [DONE]\n";
        parser.feed(input.as_bytes());
        let tools = parser.take_tool_calls();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "list_files");
        assert_eq!(tools[0].args, "{\"path\":\"/\"}");
        assert!(parser.take_tool_calls().is_empty(), "取走后不能重复计入");
        assert!(parser.next().is_none(), "tool_calls 帧不应混进正文流");
    }

    /// 并行多调用靠 index 归位，不能互相覆盖或串位。
    #[test]
    fn sse_indexes_parallel_tool_calls() {
        let mut parser = SseParser::new();
        let input = "data: {\"choices\":[{\"delta\":{\"tool_calls\":[\
                     {\"index\":0,\"function\":{\"name\":\"read_file\",\"arguments\":\"{\\\"path\\\":\\\"a\\\"}\"}},\
                     {\"index\":1,\"function\":{\"name\":\"write_file\",\"arguments\":\"\"}}]}}]}\n\
                     data: {\"choices\":[{\"delta\":{\"tool_calls\":[\
                     {\"index\":1,\"function\":{\"arguments\":\"{\\\"content\\\":\\\"x\\\"}\"}}]}}]}\n";
        parser.feed(input.as_bytes());
        let tools = parser.take_tool_calls();
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0].name, "read_file");
        assert_eq!(tools[0].args, "{\"path\":\"a\"}");
        assert_eq!(tools[1].name, "write_file");
        assert_eq!(tools[1].args, "{\"content\":\"x\"}");
    }

    /// 少数实现首帧直接给对象而不是字符串，也要能收下。
    #[test]
    fn sse_accepts_object_arguments() {
        let mut parser = SseParser::new();
        let input = "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\
                     \"function\":{\"name\":\"ping\",\"arguments\":{\"a\":1}}}]}}]}\n";
        parser.feed(input.as_bytes());
        let tools = parser.take_tool_calls();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].args, "{\"a\":1}");
    }

    /// 普通正文流不产生 tool_calls；空名残帧（index 跳空）不得变成可执行调用。
    #[test]
    fn sse_tool_calls_absent_or_nameless_are_dropped() {
        let mut parser = SseParser::new();
        parser.feed(
            "data: {\"choices\":[{\"delta\":{\"content\":\"正文\"}}]}\n".as_bytes(),
        );
        assert!(parser.take_tool_calls().is_empty());
        let mut parser = SseParser::new();
        parser.feed(b"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"{}\"}}]}}]}\n");
        assert!(parser.take_tool_calls().is_empty(), "无名调用不可执行，应丢弃");
    }
}
