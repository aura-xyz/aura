use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use super::error::{classify_reqwest, classify_status, ModelError};
use super::provider::{ChatProvider, ProbeStatus, ProviderKind, RemoteModel};
use super::sse::ChatStream;
use crate::agent::context::estimate_tokens;

/// 默认输出上限（云端全部沿用；本地按 n_ctx 动态收敛）。
const DEFAULT_MAX_TOKENS: u64 = 16384;
/// 动态计算 max_tokens 的下限：即使上下文很满也保证能生成一小段。
const MIN_MAX_TOKENS: u64 = 256;
/// 上下文预算安全余量（token）：覆盖特殊 token 与估算误差。
const CTX_SAFETY_MARGIN: usize = 512;
/// /props 能力探测的超时：不能因为本地服务卡住把首条消息拖死。
const PROPS_TIMEOUT: Duration = Duration::from_secs(5);

/// base 的最后一段是否为版本号段（`v1` / `v3` / `v4` …）。
///
/// 不能只判断是否等于 `v1`：智谱 GLM 的 base 为 `…/api/paas/v4`、
/// 火山方舟为 `…/api/v3`，若一律按「裸域名」补 `/v1` 会拼出
/// `…/v4/v1/chat/completions` 而 404。
fn has_version_segment(base: &str) -> bool {
    base.rsplit('/')
        .next()
        .and_then(|seg| seg.strip_prefix('v'))
        .map(|num| !num.is_empty() && num.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or(false)
}

/// 端点拼装规则（OpenAI 兼容族通用）：
/// 1. base 已含 `/chat/completions` → 原样使用
/// 2. base 末段为版本号（`v1`/`v3`/`v4`…）→ 追加 `/chat/completions`
/// 3. 否则（如 `https://api.openai.com`、`http://localhost:11434`）→ 追加 `/v1/chat/completions`
/// Azure 走 deployment URL 拼装，不适用以上规则。
pub fn chat_endpoint(kind: ProviderKind, base_url: &str) -> String {
    let base = base_url.trim_end_matches('/');
    if kind == ProviderKind::Azure {
        // Azure 需要 deployment 与 api_version，调用方应使用 azure_chat_endpoint
        return String::new();
    }
    if base.contains("/chat/completions") {
        return base.to_string();
    }
    if has_version_segment(base) {
        format!("{}/chat/completions", base)
    } else {
        format!("{}/v1/chat/completions", base)
    }
}

/// Azure OpenAI：`{base}/openai/deployments/{deployment}/chat/completions?api-version={ver}`
pub fn azure_chat_endpoint(base_url: &str, deployment: &str, api_version: &str) -> String {
    let base = base_url.trim_end_matches('/');
    format!(
        "{}/openai/deployments/{}/chat/completions?api-version={}",
        base, deployment, api_version
    )
}

/// base 是否指向本机回环地址（localhost/127.0.0.1/::1）。
/// 回环上的 OpenAI 兼容端点（vLLM/LM Studio 等本地框架）通常无需密钥。
pub fn is_loopback_base(url: &str) -> bool {
    let rest = url
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://");
    let authority = rest.split('/').next().unwrap_or("");
    let host = match authority.strip_prefix('[') {
        Some(v) => v.split(']').next().unwrap_or(""),
        None => authority.split(':').next().unwrap_or(""),
    };
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "::1"
}

/// 模型列表端点。
///
/// 优先使用配置中的显式覆盖（`models_url`）：DeepSeek 的列表端点是
/// `GET /models`（不带 `/v1`，`/v1` 只是 OpenAI SDK 兼容别名），
/// 阿里百炼则是 chat 走 `/compatible-mode/v1`、列表走 `/api/v1/models`，
/// 两者都无法由 base 推导。未配置覆盖时回退到与 chat 一致的版本段规则。
pub fn models_endpoint(kind: ProviderKind, base_url: &str) -> String {
    resolve_models_endpoint(kind, base_url, None)
}

pub fn resolve_models_endpoint(
    kind: ProviderKind,
    base_url: &str,
    override_path: Option<&str>,
) -> String {
    let base = base_url.trim_end_matches('/');
    if let Some(p) = override_path.map(str::trim).filter(|p| !p.is_empty()) {
        let p = p.trim_end_matches('/');
        return format!("{}/{}", base, p.trim_start_matches('/'));
    }
    if base.contains("/chat/completions") {
        return base
            .trim_end_matches("/chat/completions")
            .to_string()
            + "/models";
    }
    if kind == ProviderKind::Ollama {
        return format!("{}/api/tags", base);
    }
    if has_version_segment(base) {
        format!("{}/models", base)
    } else {
        format!("{}/v1/models", base)
    }
}


/// 运行时探测并缓存的本地能力（来自 llama.cpp `/props`）。
///
/// `supports_tools` 默认 false：未确认支持前不附带原生 tools，避免
/// 模板不支持时整轮请求被 400/500 拒绝；确认后再带上，不影响 harmony。
#[derive(Debug, Clone)]
struct LocalCaps {
    /// 是否已完成过一次探测（HTTP 有响应即视为完成；传输失败下次再试）
    probed: bool,
    supports_tools: bool,
    n_ctx: Option<usize>,
    total_slots: Option<usize>,
    /// 服务端是否接受 `stream_options.include_usage`；被拒绝一次后置 false
    stream_options: bool,
    /// 能力探测对应的模型名（Ollama 多模型能力不同，换模型需重新探测）
    probed_model: Option<String>,
}

impl Default for LocalCaps {
    fn default() -> Self {
        Self {
            probed: false,
            supports_tools: false,
            n_ctx: None,
            total_slots: None,
            stream_options: true,
            probed_model: None,
        }
    }
}

/// llama.cpp 的 `/props` 固定在服务根路径；用户可能把 base_url 填成
/// `http://host:port/v1` 或带尾斜杠，因此用 URL 解析后重设 path。
fn props_endpoint(base_url: &str) -> Option<String> {
    let mut url = reqwest::Url::parse(base_url.trim()).ok()?;
    url.set_path("/props");
    url.set_query(None);
    url.set_fragment(None);
    Some(url.to_string())
}

/// Ollama 的 `/api/show` 端点（同样固定在根路径）。
fn ollama_show_endpoint(base_url: &str) -> Option<String> {
    let mut url = reqwest::Url::parse(base_url.trim()).ok()?;
    url.set_path("/api/show");
    url.set_query(None);
    url.set_fragment(None);
    Some(url.to_string())
}

/// 从模型条目里取上下文窗口：优先运行时 `meta.n_ctx`，兼容顶层
/// `context_length`、`details.context_length` 与训练上下限 `meta.n_ctx_train`。
fn model_context_limit(m: &Value) -> Option<usize> {
    let as_usize = |v: &Value| {
        v.as_u64()
            .or_else(|| v.as_f64().map(|f| f as u64))
            .map(|n| n as usize)
            .filter(|n| *n > 0)
    };
    [
        m.pointer("/meta/n_ctx"),
        m.get("context_length"),
        m.pointer("/details/context_length"),
        m.pointer("/meta/n_ctx_train"),
        m.pointer("/meta/context_length"),
    ]
    .into_iter()
    .flatten()
    .find_map(as_usize)
}

/// 解析 Ollama `/api/show`：优先看 capabilities 里是否有 tools，其次看模板。
fn parse_ollama_show_caps(value: &Value) -> (bool, Option<usize>) {
    let caps_has_tools = value
        .get("capabilities")
        .and_then(|c| c.as_array())
        .map(|arr| {
            arr.iter()
                .any(|c| c.as_str().map(|s| s.eq_ignore_ascii_case("tools")).unwrap_or(false))
        })
        .unwrap_or(false);
    let template = value.get("template").and_then(|v| v.as_str()).unwrap_or("");
    let template_has_tools = template.contains("tools")
        && (template.contains("tool_call")
            || template.contains("tool_calls")
            || template.contains("<tool_call>"));
    let n_ctx = value
        .get("model_info")
        .and_then(|m| m.as_object())
        .and_then(|obj| {
            obj.iter()
                .find(|(k, _)| k.ends_with(".context_length"))
                .and_then(|(_, v)| v.as_u64())
        })
        .map(|n| n as usize)
        .filter(|n| *n > 0);
    (caps_has_tools || template_has_tools, n_ctx)
}

/// 解析 `/props`：返回 `(是否支持 tools, n_ctx, total_slots)`。
fn parse_props_caps(value: &Value) -> (bool, Option<usize>, Option<usize>) {
    let template = value
        .get("chat_template")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let caps = value.get("chat_template_caps");
    let caps_bool = |key: &str| {
        caps.and_then(|c| c.get(key))
            .and_then(|v| v.as_bool())
    };
    let supports_tools = caps_bool("supports_tools")
        .or_else(|| caps_bool("supports_tool_calls"))
        .unwrap_or_else(|| {
            template.contains("tools")
                && (template.contains("tool_call")
                    || template.contains("tool_calls")
                    || template.contains("<tool_call>"))
        });
    let n_ctx = value
        .pointer("/default_generation_settings/n_ctx")
        .and_then(|v| v.as_u64())
        .or_else(|| value.get("n_ctx").and_then(|v| v.as_u64()))
        .map(|n| n as usize)
        .filter(|n| *n > 0);
    let total_slots = value
        .get("total_slots")
        .and_then(|v| v.as_u64())
        .map(|n| n as usize)
        .filter(|n| *n > 0);
    (supports_tools, n_ctx, total_slots)
}

/// 带 tools 的请求被服务端拒绝且错误指向模板/工具协议：可安全降级重试。
fn is_tools_unsupported(status: reqwest::StatusCode, body: &str) -> bool {
    if !matches!(status.as_u16(), 400 | 422 | 500 | 501) {
        return false;
    }
    let b = body.to_ascii_lowercase();
    b.contains("tool") || b.contains("jinja") || b.contains("template")
}

/// 服务端不认识 `stream_options`：去掉该字段重试一次即可。
fn is_stream_options_unsupported(status: reqwest::StatusCode, body: &str) -> bool {
    if !matches!(status.as_u16(), 400 | 422 | 500 | 501) {
        return false;
    }
    let b = body.to_ascii_lowercase();
    b.contains("stream_options") || b.contains("include_usage")
}

/// 本地 Provider 的错误分类：503 / no slot / 加载中统一归为「本地繁忙」，
/// 这类错误不可重试（Router 不会降级到云端），并保留状态码与响应体。
fn classify_status_for(kind: ProviderKind, status: reqwest::StatusCode, body: String) -> ModelError {
    if kind.is_local() {
        let lower = body.to_ascii_lowercase();
        let code = status.as_u16();
        let busy = code == 503
            || lower.contains("no slot")
            || lower.contains("all slots")
            || (lower.contains("slot") && lower.contains("busy"))
            || lower.contains("loading model")
            || lower.contains("model is loading");
        if busy {
            let snippet: String = body.trim().chars().take(300).collect();
            let msg = if snippet.is_empty() {
                format!("HTTP {}", code)
            } else {
                format!("HTTP {} {}", code, snippet)
            };
            return ModelError::LocalBusy(msg);
        }
    }
    classify_status(status, body)
}

/// 估算一次请求的 prompt token（messages 正文 + tools schema）。
fn estimate_request_tokens(messages: &[Value], tools: Option<&[Value]>) -> usize {
    let mut total = 16usize;
    for m in messages {
        total += 8;
        match m.get("content") {
            Some(Value::String(s)) => total += estimate_tokens(s),
            Some(v) => total += estimate_tokens(&v.to_string()),
            None => {}
        }
        if let Some(calls) = m.get("tool_calls") {
            total += estimate_tokens(&calls.to_string());
        }
    }
    if let Some(tools) = tools {
        if let Ok(s) = serde_json::to_string(tools) {
            total += estimate_tokens(&s) + 16;
        }
    }
    total
}

/// 按 `n_ctx - prompt 估算 - 余量` 计算输出上限，夹在 [MIN, DEFAULT] 之间。
fn compute_max_tokens(
    messages: &[Value],
    tools: Option<&[Value]>,
    n_ctx: Option<usize>,
) -> u64 {
    let Some(n_ctx) = n_ctx else {
        return DEFAULT_MAX_TOKENS;
    };
    let prompt = estimate_request_tokens(messages, tools);
    let available = n_ctx.saturating_sub(prompt).saturating_sub(CTX_SAFETY_MARGIN) as u64;
    available.clamp(MIN_MAX_TOKENS, DEFAULT_MAX_TOKENS)
}

/// OpenAI 兼容通用执行器：覆盖 OpenRouter / OpenAI / Azure / Ollama /
/// llama.cpp / vLLM / LM Studio / 自定义端点，差异仅在于端点拼装与鉴权头。
#[derive(Clone)]
pub struct CompatProvider {
    id: String,
    kind: ProviderKind,
    base_url: String,
    /// Azure deployment 名（kind == Azure 时必填）
    deployment: Option<String>,
    /// Azure api-version（kind == Azure 时必填）
    api_version: Option<String>,
    api_key: Arc<RwLock<Option<String>>>,
    /// 附加请求头（自定义供应商）
    headers: serde_json::Map<String, Value>,
    /// 模型列表端点路径覆盖（相对 base），用于 DeepSeek/阿里百炼等
    /// chat 与 models 端点不同构的厂商
    models_path: Option<String>,
    http: reqwest::Client,
    /// 本地能力缓存（/props 的 tools / n_ctx / slots；stream_options 降级标记）
    caps: Arc<Mutex<LocalCaps>>,
    /// 本地 Provider 单槽位串行闸门；云端为 None。
    local_gate: Option<Arc<Semaphore>>,
}

/// 组装聊天请求体。流式必须显式索要 usage：OpenAI 兼容协议默认不在
/// 流式响应里下发 token 用量，前端只能靠字符数猜（v0.8.0 修）。
///
/// `tools` 为原生 tool_calls 协议的工具数组：本地模型必须携带，
/// 否则 harmony 类模型的工具调用会被服务端整段丢弃（v0.8.2 修）。
fn chat_payload(
    model: &str,
    messages: &[Value],
    stream: bool,
    tools: Option<&[Value]>,
    max_tokens: u64,
    include_usage: bool,
) -> Value {
    let mut payload = serde_json::json!({
        "model": model,
        "messages": messages,
        "stream": stream,
        "max_tokens": max_tokens,
    });
    if stream && include_usage {
        payload["stream_options"] = serde_json::json!({ "include_usage": true });
    }
    if let Some(tools) = tools {
        if !tools.is_empty() {
            payload["tools"] = Value::Array(tools.to_vec());
        }
    }
    payload
}

impl CompatProvider {
    pub fn new(
        id: &str,
        kind: ProviderKind,
        base_url: &str,
        api_key: Option<String>,
        headers: serde_json::Map<String, Value>,
    ) -> Self {
        Self::with_models_path(id, kind, base_url, api_key, headers, None)
    }

    /// 同 `new`，但可显式指定模型列表端点路径覆盖。
    pub fn with_models_path(
        id: &str,
        kind: ProviderKind,
        base_url: &str,
        api_key: Option<String>,
        headers: serde_json::Map<String, Value>,
        models_path: Option<String>,
    ) -> Self {
        let is_local = is_loopback_base(base_url);
        let mut builder = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10));
        // 本地服务启用连接池保活，减少 TCP 握手延迟
        if is_local {
            builder = builder
                .pool_idle_timeout(std::time::Duration::from_secs(120))
                .pool_max_idle_per_host(8);
        }
        let http = builder.build().expect("failed to build http client");
        let local_gate = if kind.is_local() {
            Some(Arc::new(Semaphore::new(1)))
        } else {
            None
        };
        Self {
            id: id.to_string(),
            kind,
            base_url: base_url.trim_end_matches('/').to_string(),
            deployment: None,
            api_version: None,
            api_key: Arc::new(RwLock::new(api_key.filter(|k| !k.trim().is_empty()))),
            headers,
            models_path: models_path
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty()),
            http,
            caps: Arc::new(Mutex::new(LocalCaps::default())),
            local_gate,
        }
    }

    /// Azure 专用构造：补齐 deployment 与 api-version。
    pub fn with_azure(
        id: &str,
        base_url: &str,
        deployment: &str,
        api_version: &str,
        api_key: Option<String>,
    ) -> Self {
        let mut p = Self::new(
            id,
            ProviderKind::Azure,
            base_url,
            api_key,
            serde_json::Map::new(),
        );
        p.deployment = Some(deployment.to_string());
        p.api_version = Some(api_version.to_string());
        p
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn has_api_key(&self) -> bool {
        self.api_key.read().map(|k| k.is_some()).unwrap_or(false)
    }

    pub fn set_api_key(&self, key: Option<String>) {
        if let Ok(mut g) = self.api_key.write() {
            *g = key;
        }
    }

    pub fn endpoint(&self) -> String {
        match self.kind {
            ProviderKind::Azure => azure_chat_endpoint(
                &self.base_url,
                self.deployment.as_deref().unwrap_or(""),
                self.api_version.as_deref().unwrap_or("2024-02-16"),
            ),
            _ => chat_endpoint(self.kind, &self.base_url),
        }
    }

    pub fn models_url(&self) -> String {
        resolve_models_endpoint(self.kind, &self.base_url, self.models_path.as_deref())
    }

    fn request_payload(&self, payload: &Value) -> reqwest::RequestBuilder {
        let mut req = self.http.post(self.endpoint()).json(payload);
        if self.kind == ProviderKind::OpenRouter {
            req = req.header("X-Title", "Aura");
        }
        let key = self.api_key.read().ok().and_then(|g| g.clone());
        match self.kind {
            // Azure 用 api-key 请求头
            ProviderKind::Azure => {
                if let Some(key) = key {
                    req = req.header("api-key", key);
                }
            }
            // 本地服务（Ollama/llama.cpp）无需鉴权
            ProviderKind::Ollama | ProviderKind::LlamaCpp => {}
            _ => {
                if let Some(key) = key {
                    req = req.bearer_auth(key);
                }
            }
        }
        for (k, v) in &self.headers {
            if let Some(val) = v.as_str() {
                req = req.header(k, val);
            }
        }
        req
    }

    fn caps_snapshot(&self) -> LocalCaps {
        self.caps
            .lock()
            .map(|c| c.clone())
            .unwrap_or_default()
    }

    fn caps_probed(&self, model: &str) -> bool {
        self.caps
            .lock()
            .map(|c| {
                c.probed
                    && (self.kind != ProviderKind::Ollama
                        || c.probed_model.as_deref() == Some(model))
            })
            .unwrap_or(true)
    }

    fn mark_tools_unsupported(&self) {
        if let Ok(mut caps) = self.caps.lock() {
            caps.supports_tools = false;
            caps.probed = true;
        }
    }

    fn mark_stream_options_unsupported(&self) {
        if let Ok(mut caps) = self.caps.lock() {
            caps.stream_options = false;
        }
    }

    /// 运行时探测到的上下文窗口（来自 /props 或 /v1/models meta 缓存）。
    pub fn cached_context_limit(&self) -> Option<usize> {
        self.caps.lock().ok().and_then(|c| c.n_ctx)
    }

    /// 按模型名取运行时上下文窗口：llama.cpp 为单模型服务，Ollama 则要求
    /// 探测缓存确实属于当前模型，避免 A 模型的 n_ctx 串到 B 模型。
    pub fn cached_context_limit_for_model(&self, model: &str) -> Option<usize> {
        let caps = self.caps.lock().ok()?;
        match self.kind {
            ProviderKind::Ollama => {
                if caps.probed_model.as_deref() == Some(model) {
                    caps.n_ctx
                } else {
                    None
                }
            }
            _ => caps.n_ctx,
        }
    }

    async fn acquire_local_permit(&self) -> Result<Option<OwnedSemaphorePermit>, ModelError> {
        match &self.local_gate {
            Some(gate) => gate
                .clone()
                .acquire_owned()
                .await
                .map(Some)
                .map_err(|_| ModelError::LocalBusy("本地模型请求队列已关闭".into())),
            None => Ok(None),
        }
    }

    /// 首次请求前探测本地能力并缓存：
    /// - llama.cpp：GET `/props`，确认模板是否支持 tools 并取 n_ctx / slots；
    /// - Ollama：POST `/api/show`，按 capabilities/template 判断 tools 支持；
    /// - 传输失败不写 `probed`（下次再试）；HTTP 有响应（含 404 老版本）则视为
    ///   探测完成，未确认支持前不附带原生 tools。
    async fn probe_local_caps(&self, model: &str) {
        match self.kind {
            ProviderKind::LlamaCpp => {
                let Some(url) = props_endpoint(&self.base_url) else {
                    if let Ok(mut caps) = self.caps.lock() {
                        caps.probed = true;
                        caps.probed_model = Some(model.to_string());
                    }
                    return;
                };
                match self.http.get(url).timeout(PROPS_TIMEOUT).send().await {
                    Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
                        Ok(value) => {
                            let (supports_tools, n_ctx, total_slots) = parse_props_caps(&value);
                            if let Ok(mut caps) = self.caps.lock() {
                                caps.probed = true;
                                caps.probed_model = Some(model.to_string());
                                caps.supports_tools = supports_tools;
                                if n_ctx.is_some() {
                                    caps.n_ctx = n_ctx;
                                }
                                if total_slots.is_some() {
                                    caps.total_slots = total_slots;
                                }
                            }
                            if let Some(ctx) = n_ctx {
                                crate::update_log::log_event(
                                    "local_ctx",
                                    &format!("llama.cpp /props n_ctx={ctx} model={model}"),
                                );
                            }
                        }
                        Err(_) => self.finish_probe_without_tools(model),
                    },
                    Ok(_) => self.finish_probe_without_tools(model),
                    Err(_) => {
                        // 传输失败：保持未探测，本次按未确认处理（不附 tools）
                    }
                }
            }
            ProviderKind::Ollama => {
                let Some(url) = ollama_show_endpoint(&self.base_url) else {
                    self.finish_probe_without_tools(model);
                    return;
                };
                let body = serde_json::json!({ "model": model });
                match self
                    .http
                    .post(url)
                    .timeout(PROPS_TIMEOUT)
                    .json(&body)
                    .send()
                    .await
                {
                    Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
                        Ok(value) => {
                            let (supports_tools, n_ctx) = parse_ollama_show_caps(&value);
                            if let Ok(mut caps) = self.caps.lock() {
                                caps.probed = true;
                                caps.probed_model = Some(model.to_string());
                                caps.supports_tools = supports_tools;
                                if n_ctx.is_some() {
                                    caps.n_ctx = n_ctx;
                                }
                            }
                            if let Some(ctx) = n_ctx {
                                crate::update_log::log_event(
                                    "local_ctx",
                                    &format!("ollama /api/show n_ctx={ctx} model={model}"),
                                );
                            }
                        }
                        Err(_) => self.finish_probe_without_tools(model),
                    },
                    Ok(_) => self.finish_probe_without_tools(model),
                    Err(_) => {
                        // 传输失败：下次请求再探测
                    }
                }
            }
            _ => {}
        }
    }

    fn finish_probe_without_tools(&self, model: &str) {
        if let Ok(mut caps) = self.caps.lock() {
            caps.probed = true;
            caps.probed_model = Some(model.to_string());
            caps.supports_tools = false;
        }
    }

    pub async fn stream(
        &self,
        model: &str,
        messages: &[Value],
        tools: Option<&[Value]>,
    ) -> Result<ChatStream, ModelError> {
        let permit = self.acquire_local_permit().await?;
        if self.kind.is_local() && !self.caps_probed(model) {
            self.probe_local_caps(model).await;
        }
        let caps = self.caps_snapshot();
        let mut send_tools: Option<Vec<Value>> = tools
            .filter(|t| !t.is_empty())
            .map(|t| t.to_vec());
        if self.kind.is_local() && !caps.supports_tools {
            send_tools = None;
        }
        let mut include_usage = if self.kind.is_local() {
            caps.stream_options
        } else {
            true
        };
        let n_ctx = if self.kind.is_local() { caps.n_ctx } else { None };
        let mut attempts = 0usize;
        loop {
            attempts += 1;
            let max_tokens = compute_max_tokens(messages, send_tools.as_deref(), n_ctx);
            let payload = chat_payload(
                model,
                messages,
                true,
                send_tools.as_deref(),
                max_tokens,
                include_usage,
            );
            let resp = self
                .request_payload(&payload)
                .send()
                .await
                .map_err(classify_reqwest)?;
            let status = resp.status();
            if !status.is_success() {
                let body = resp.text().await.unwrap_or_default();
                if attempts < 4 {
                    if send_tools.is_some() && is_tools_unsupported(status, &body) {
                        self.mark_tools_unsupported();
                        send_tools = None;
                        continue;
                    }
                    if include_usage && is_stream_options_unsupported(status, &body) {
                        self.mark_stream_options_unsupported();
                        include_usage = false;
                        continue;
                    }
                }
                return Err(classify_status_for(self.kind, status, body));
            }
            let mut stream = ChatStream::new(resp);
            if let Some(p) = permit {
                stream = stream.with_permit(p);
            }
            return Ok(stream);
        }
    }

    pub async fn complete(&self, model: &str, messages: &[Value]) -> Result<String, ModelError> {
        let _permit = self.acquire_local_permit().await?;
        if self.kind.is_local() && !self.caps_probed(model) {
            self.probe_local_caps(model).await;
        }
        let caps = self.caps_snapshot();
        let n_ctx = if self.kind.is_local() { caps.n_ctx } else { None };
        let max_tokens = compute_max_tokens(messages, None, n_ctx);
        let payload = chat_payload(model, messages, false, None, max_tokens, false);
        let resp = self
            .request_payload(&payload)
            .send()
            .await
            .map_err(classify_reqwest)?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(classify_status_for(self.kind, status, body));
        }
        let body: Value = resp
            .json()
            .await
            .map_err(|e| ModelError::BadResponse(e.to_string()))?;
        body["choices"][0]["message"]["content"]
            .as_str()
            .map(|s| s.to_string())
            .ok_or_else(|| ModelError::BadResponse("missing choices[0].message.content".into()))
    }

    async fn fetch_models(&self) -> Result<Vec<RemoteModel>, ModelError> {
        if self.kind == ProviderKind::Ollama {
            // Ollama 原生 /api/tags：{ models: [{name, details: {parameter_size}}] }
            let resp = self
                .http
                .get(self.models_url())
                .send()
                .await
                .map_err(classify_reqwest)?;
            let status = resp.status();
            if !status.is_success() {
                let body = resp.text().await.unwrap_or_default();
                return Err(classify_status(status, body));
            }
            let body: Value = resp.json().await.map_err(|e| ModelError::BadResponse(e.to_string()))?;
            let out = body["models"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| {
                            let name = m["name"].as_str()?.to_string();
                            Some(RemoteModel {
                                id: name.clone(),
                                label: name,
                                context_limit: model_context_limit(m).unwrap_or(8192),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            return Ok(out);
        }

        let mut req = self.http.get(self.models_url());
        let key = self.api_key.read().ok().and_then(|g| g.clone());
        match self.kind {
            ProviderKind::Azure => {
                if let Some(key) = key {
                    req = req.header("api-key", key);
                }
            }
            ProviderKind::LlamaCpp => {}
            _ => {
                if let Some(key) = key {
                    req = req.bearer_auth(key);
                }
            }
        }
        let resp = req.send().await.map_err(classify_reqwest)?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(classify_status(status, body));
        }
        let body: Value = resp.json().await.map_err(|e| ModelError::BadResponse(e.to_string()))?;
        let mut first_ctx: Option<usize> = None;
        let out = body["data"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| {
                        let id = m["id"].as_str()?.to_string();
                        let ctx = model_context_limit(m);
                        if first_ctx.is_none() {
                            first_ctx = ctx;
                        }
                        Some(RemoteModel {
                            id: id.clone(),
                            label: id,
                            context_limit: ctx.unwrap_or(8192),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        // 本地 /v1/models 的 meta 作为运行时上下文兜底缓存；/props 已探测到
        // 的 n_ctx 优先，不被模型列表里的训练上限/旧值覆盖。
        if self.kind == ProviderKind::LlamaCpp {
            if let Some(ctx) = first_ctx {
                if let Ok(mut caps) = self.caps.lock() {
                    if caps.n_ctx.is_none() {
                        caps.n_ctx = Some(ctx);
                    }
                }
            }
        }
        Ok(out)
    }

    async fn do_probe(&self) -> Result<ProbeStatus, ModelError> {
        let started = std::time::Instant::now();
        let resp = self
            .http
            .get(self.models_url())
            .send()
            .await
            .map_err(classify_reqwest);
        let latency_ms = started.elapsed().as_millis() as u64;
        match resp {
            Ok(r) if r.status().is_success() => Ok(ProbeStatus {
                ok: true,
                latency_ms,
                message: "连接正常".to_string(),
            }),
            Ok(r) => {
                let status = r.status();
                let body = r.text().await.unwrap_or_default();
                let err = classify_status(status, body);
                Ok(ProbeStatus {
                    ok: false,
                    latency_ms,
                    message: err.to_string(),
                })
            }
            Err(e) => {
                let local = matches!(e, ModelError::Network(_) | ModelError::Timeout);
                Ok(ProbeStatus {
                    ok: false,
                    latency_ms,
                    message: if local {
                        "服务未启动或地址不可达".to_string()
                    } else {
                        e.to_string()
                    },
                })
            }
        }
    }
}

impl ChatProvider for CompatProvider {
    fn id(&self) -> &str {
        &self.id
    }

    fn kind(&self) -> ProviderKind {
        self.kind
    }

    fn ready(&self) -> bool {
        if !self.kind.requires_api_key() {
            return true;
        }
        if self.has_api_key() {
            return true;
        }
        // 本地回环的兼容端点（vLLM/LM Studio 等）通常无需密钥
        is_loopback_base(&self.base_url)
    }

    fn cached_context_limit(&self) -> Option<usize> {
        CompatProvider::cached_context_limit(self)
    }

    fn cached_context_limit_for(&self, model: &str) -> Option<usize> {
        CompatProvider::cached_context_limit_for_model(self, model)
    }

    fn stream<'a>(
        &'a self,
        model: &'a str,
        messages: &'a [Value],
        tools: Option<&'a [Value]>,
    ) -> impl std::future::Future<Output = Result<ChatStream, ModelError>> + Send + 'a {
        CompatProvider::stream(self, model, messages, tools)
    }

    fn complete<'a>(
        &'a self,
        model: &'a str,
        messages: &'a [Value],
    ) -> impl std::future::Future<Output = Result<String, ModelError>> + Send + 'a {
        CompatProvider::complete(self, model, messages)
    }

    fn list_models(&self) -> impl std::future::Future<Output = Result<Vec<RemoteModel>, ModelError>> + Send + '_ {
        self.fetch_models()
    }

    fn probe(&self) -> impl std::future::Future<Output = Result<ProbeStatus, ModelError>> + Send + '_ {
        self.do_probe()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// 不显式 include_usage，流式最后一个 chunk 就没有 token 数。
    #[test]
    fn stream_requests_include_usage_but_complete_does_not() {
        let stream_payload = chat_payload("m", &[], true, None, 16384, true);
        assert_eq!(stream_payload["stream_options"]["include_usage"], true);
        let complete_payload = chat_payload("m", &[], false, None, 16384, false);
        assert!(complete_payload.get("stream_options").is_none());
        // 服务端不支持 stream_options 回退后不应再带
        let fallback = chat_payload("m", &[], true, None, 16384, false);
        assert!(fallback.get("stream_options").is_none());
    }

    /// 原生 tools 只在调用方显式给出时附带；缺省请求体不得多出
    /// tools 字段，否则云端模型行为会被连带改变。
    #[test]
    fn chat_payload_attaches_tools_only_when_given() {
        let tools = vec![serde_json::json!({
            "type": "function",
            "function": { "name": "list_files", "parameters": { "type": "object" } }
        })];
        let with_tools = chat_payload("m", &[], true, Some(&tools), 16384, true);
        assert_eq!(with_tools["tools"][0]["function"]["name"], "list_files");
        assert!(chat_payload("m", &[], true, None, 16384, true).get("tools").is_none());
        assert!(chat_payload("m", &[], false, None, 16384, false).get("tools").is_none());
        // 空数组也不下发 tools 字段
        assert!(chat_payload("m", &[], true, Some(&[]), 16384, true).get("tools").is_none());
    }

    #[test]
    fn chat_endpoint_rules() {
        // 1. 已含 /chat/completions 原样
        assert_eq!(
            chat_endpoint(ProviderKind::OpenAi, "https://x.com/v1/chat/completions"),
            "https://x.com/v1/chat/completions"
        );
        // 2. /v1 结尾
        assert_eq!(
            chat_endpoint(ProviderKind::OpenRouter, "https://openrouter.ai/api/v1"),
            "https://openrouter.ai/api/v1/chat/completions"
        );
        assert_eq!(
            chat_endpoint(ProviderKind::OpenAi, "https://api.openai.com/v1/"),
            "https://api.openai.com/v1/chat/completions"
        );
        // 3. 裸域名自动补 /v1
        assert_eq!(
            chat_endpoint(ProviderKind::OpenAi, "https://api.openai.com"),
            "https://api.openai.com/v1/chat/completions"
        );
        // Ollama 裸地址 → /v1/chat/completions（OpenAI 兼容口）
        assert_eq!(
            chat_endpoint(ProviderKind::Ollama, "http://localhost:11434"),
            "http://localhost:11434/v1/chat/completions"
        );
        assert_eq!(
            chat_endpoint(ProviderKind::LlamaCpp, "http://127.0.0.1:8080"),
            "http://127.0.0.1:8080/v1/chat/completions"
        );
    }

    #[test]
    fn azure_endpoint_assembly() {
        assert_eq!(
            azure_chat_endpoint(
                "https://myres.openai.azure.com/",
                "gpt-4o",
                "2024-06-01"
            ),
            "https://myres.openai.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=2024-06-01"
        );
    }

    #[test]
    fn models_endpoint_rules() {
        assert_eq!(
            models_endpoint(ProviderKind::OpenAi, "https://api.openai.com"),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            models_endpoint(ProviderKind::OpenAi, "https://api.openai.com/v1"),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            models_endpoint(ProviderKind::Ollama, "http://localhost:11434"),
            "http://localhost:11434/api/tags"
        );
        assert_eq!(
            models_endpoint(ProviderKind::LlamaCpp, "http://127.0.0.1:8080"),
            "http://127.0.0.1:8080/v1/models"
        );
    }

    #[test]
    fn local_framework_endpoint_matrix() {
        // vLLM（默认监听 8000，OpenAI 兼容口在 /v1）
        assert_eq!(
            chat_endpoint(ProviderKind::Custom, "http://localhost:8000"),
            "http://localhost:8000/v1/chat/completions"
        );
        assert_eq!(
            models_endpoint(ProviderKind::Custom, "http://localhost:8000"),
            "http://localhost:8000/v1/models"
        );
        // LM Studio（默认 1234，OpenAI 兼容口）
        assert_eq!(
            chat_endpoint(ProviderKind::OpenAi, "http://localhost:1234"),
            "http://localhost:1234/v1/chat/completions"
        );
        assert_eq!(
            models_endpoint(ProviderKind::OpenAi, "http://localhost:1234"),
            "http://localhost:1234/v1/models"
        );
        // llama.cpp server：显式 /v1 与尾斜杠容错
        assert_eq!(
            chat_endpoint(ProviderKind::LlamaCpp, "http://127.0.0.1:8080/v1"),
            "http://127.0.0.1:8080/v1/chat/completions"
        );
        assert_eq!(
            models_endpoint(ProviderKind::LlamaCpp, "http://127.0.0.1:8080/v1"),
            "http://127.0.0.1:8080/v1/models"
        );
        assert_eq!(
            chat_endpoint(ProviderKind::LlamaCpp, "http://127.0.0.1:8080/"),
            "http://127.0.0.1:8080/v1/chat/completions"
        );
        // 本地框架无需鉴权即可就绪
        assert!(CompatProvider::new(
            "vlm",
            ProviderKind::Custom,
            "http://localhost:8000",
            None,
            Default::default(),
        )
        .ready());
        assert!(CompatProvider::new(
            "lms",
            ProviderKind::OpenAi,
            "http://localhost:1234",
            None,
            Default::default(),
        )
        .ready());
    }

    #[test]
    fn loopback_detection_for_local_frameworks() {
        assert!(is_loopback_base("http://localhost:8000"));
        assert!(is_loopback_base("http://127.0.0.1:1234/v1"));
        assert!(is_loopback_base("http://LOCALHOST:8080"));
        assert!(is_loopback_base("http://[::1]:8080"));
        assert!(is_loopback_base("https://127.0.0.1"));
        assert!(!is_loopback_base("https://api.openai.com"));
        assert!(!is_loopback_base("http://192.168.1.5:8000"));
        assert!(!is_loopback_base("http://127.0.0.2"));
        assert!(!is_loopback_base(""));
    }

    #[test]
    fn version_segment_endpoints_for_chinese_vendors() {
        // 智谱 GLM：base 末段是 v4，不能再补 /v1
        assert_eq!(
            chat_endpoint(ProviderKind::OpenAi, "https://open.bigmodel.cn/api/paas/v4"),
            "https://open.bigmodel.cn/api/paas/v4/chat/completions"
        );
        assert_eq!(
            models_endpoint(ProviderKind::OpenAi, "https://open.bigmodel.cn/api/paas/v4"),
            "https://open.bigmodel.cn/api/paas/v4/models"
        );
        // 火山方舟：末段 v3
        assert_eq!(
            chat_endpoint(ProviderKind::OpenAi, "https://ark.cn-beijing.volces.com/api/v3"),
            "https://ark.cn-beijing.volces.com/api/v3/chat/completions"
        );
        // DeepSeek：裸域名 → 补 /v1（官方兼容别名）
        assert_eq!(
            chat_endpoint(ProviderKind::OpenAi, "https://api.deepseek.com"),
            "https://api.deepseek.com/v1/chat/completions"
        );
        // DeepSeek 模型列表必须走 /models（不带 /v1），通过覆盖实现
        assert_eq!(
            resolve_models_endpoint(
                ProviderKind::OpenAi,
                "https://api.deepseek.com",
                Some("/models"),
            ),
            "https://api.deepseek.com/models"
        );
        // 阿里百炼：chat 与 models 不同构
        assert_eq!(
            chat_endpoint(
                ProviderKind::OpenAi,
                "https://dashscope.aliyuncs.com/compatible-mode/v1",
            ),
            "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
        );
        assert_eq!(
            resolve_models_endpoint(
                ProviderKind::OpenAi,
                "https://dashscope.aliyuncs.com/compatible-mode/v1",
                Some("/api/v1/models"),
            ),
            "https://dashscope.aliyuncs.com/compatible-mode/v1/api/v1/models"
        );
        // 非版本段末缀不应误判：api.deepseek.com 的 "com" 不是版本号
        assert!(!has_version_segment("https://api.deepseek.com"));
        assert!(has_version_segment("http://localhost:11434/v1"));
        // 执行器层面覆盖生效
        let p = CompatProvider::with_models_path(
            "deepseek",
            ProviderKind::OpenAi,
            "https://api.deepseek.com",
            Some("sk-x".into()),
            Default::default(),
            Some("/models".into()),
        );
        assert_eq!(p.models_url(), "https://api.deepseek.com/models");
        assert_eq!(
            p.endpoint(),
            "https://api.deepseek.com/v1/chat/completions"
        );
    }

    #[test]
    fn auth_readiness_by_kind() {
        // 云端需要 key
        let p = CompatProvider::new("openai", ProviderKind::OpenAi, "https://api.openai.com", None, Default::default());
        assert!(!p.ready());
        p.set_api_key(Some("sk-x".into()));
        assert!(p.ready());

        // 本地无需 key
        let p = CompatProvider::new("ollama", ProviderKind::Ollama, "http://localhost:11434", None, Default::default());
        assert!(p.ready());

        // Azure 需要 key
        let p = CompatProvider::with_azure(
            "az",
            "https://myres.openai.azure.com",
            "dep",
            "2024-06-01",
            None,
        );
        assert!(!p.ready());
        assert_eq!(
            p.endpoint(),
            "https://myres.openai.azure.com/openai/deployments/dep/chat/completions?api-version=2024-06-01"
        );
    }

    #[test]
    fn openrouter_keeps_default_endpoint_and_title_header() {
        let p = CompatProvider::new(
            "openrouter",
            ProviderKind::OpenRouter,
            "https://openrouter.ai/api/v1",
            Some("sk-or".into()),
            Default::default(),
        );
        assert_eq!(
            p.endpoint(),
            "https://openrouter.ai/api/v1/chat/completions"
        );
        assert!(p.ready());
    }

    #[test]
    fn custom_headers_preserved() {
        let mut h = serde_json::Map::new();
        h.insert("X-Custom".into(), "v1".into());
        let p = CompatProvider::new("c", ProviderKind::Custom, "http://x:1", None, h);
        assert_eq!(p.id(), "c");
        assert_eq!(p.kind(), ProviderKind::Custom);
        assert_eq!(p.headers.get("X-Custom").and_then(|v| v.as_str()), Some("v1"));
    }

    #[tokio::test]
    async fn probe_unreachable_local_service_reports_offline() {
        // 无人监听的端口：快速失败，返回探测失败而非 panic
        let port = fresh_closed_loopback_port();
        let p = CompatProvider::new(
            "ollama",
            ProviderKind::Ollama,
            &format!("http://127.0.0.1:{port}"),
            None,
            Default::default(),
        );
        let status = p.probe().await.unwrap();
        assert!(!status.ok);
        assert!(!status.message.is_empty());
    }

    /// 取一个刚释放、当前无人监听的回环端口。
    ///
    /// 不要硬编码「看起来没人用」的端口——本机 WorkBuddy 就占着 59999，
    /// 连上了报错分类就不是 Network/Timeout，断言必挂。
    fn fresh_closed_loopback_port() -> u16 {
        let l = std::net::TcpListener::bind("127.0.0.1:0").expect("bind 回环临时端口");
        let port = l.local_addr().expect("local_addr").port();
        drop(l);
        port
    }

    #[tokio::test]
    async fn list_models_default_empty_via_trait() {
        let port = fresh_closed_loopback_port();
        let p = CompatProvider::new(
            "c",
            ProviderKind::Custom,
            &format!("http://127.0.0.1:{port}"),
            None,
            Default::default(),
        );
        let err = p.list_models().await.unwrap_err();
        // 连接失败被归类为网络错误
        assert!(matches!(err, ModelError::Network(_) | ModelError::Timeout));
    }

    // ---- 本地能力协商 / 动态参数 / 繁忙保护 ----

    #[test]
    fn parse_props_detects_tools_ctx_and_slots() {
        let props = serde_json::json!({
            "default_generation_settings": { "n_ctx": 65536 },
            "total_slots": 1,
            "chat_template": "{{ tools }} <tool_call>",
            "chat_template_caps": { "supports_tools": true }
        });
        let (tools, ctx, slots) = parse_props_caps(&props);
        assert!(tools);
        assert_eq!(ctx, Some(65536));
        assert_eq!(slots, Some(1));

        // 没有 caps 字段时按模板特征判断
        let with_template = serde_json::json!({
            "chat_template": "{% if tools %}<tool_call>{% endif %}",
            "default_generation_settings": { "n_ctx": 4096 }
        });
        assert!(parse_props_caps(&with_template).0);

        // 明确不支持时即使模板提到也不强制
        let denied = serde_json::json!({
            "chat_template": "{{ tools }}",
            "chat_template_caps": { "supports_tools": false }
        });
        assert!(!parse_props_caps(&denied).0);

        // 没有 tools 模板：不当作支持
        let plain = serde_json::json!({ "chat_template": "{{ messages }}" });
        assert!(!parse_props_caps(&plain).0);
        assert_eq!(parse_props_caps(&plain).1, None);
    }

    #[test]
    fn parse_ollama_show_keeps_tool_capable_models_working() {
        let show = serde_json::json!({
            "capabilities": ["completion", "tools"],
            "template": "{{ .Tools }}",
            "model_info": { "qwen3.context_length": 32768 }
        });
        let (tools, ctx) = parse_ollama_show_caps(&show);
        assert!(tools, "Ollama 声明 tools 时必须继续附原生 tools");
        assert_eq!(ctx, Some(32768));

        let plain = serde_json::json!({
            "capabilities": ["completion"],
            "template": "{{ .Prompt }}"
        });
        assert!(!parse_ollama_show_caps(&plain).0);

        assert_eq!(
            ollama_show_endpoint("http://localhost:11434/v1").as_deref(),
            Some("http://localhost:11434/api/show")
        );
    }

    #[test]
    fn props_endpoint_normalizes_base_variants() {
        assert_eq!(
            props_endpoint("http://127.0.0.1:8080").as_deref(),
            Some("http://127.0.0.1:8080/props")
        );
        assert_eq!(
            props_endpoint("http://127.0.0.1:8080/v1").as_deref(),
            Some("http://127.0.0.1:8080/props")
        );
        assert_eq!(
            props_endpoint("http://127.0.0.1:8080/v1/").as_deref(),
            Some("http://127.0.0.1:8080/props")
        );
        assert!(props_endpoint("not a url").is_none());
    }

    #[test]
    fn parse_model_context_limit_prefers_runtime_n_ctx_and_accepts_fallbacks() {
        // llama.cpp /v1/models：meta.n_ctx 是当前加载的真实上下文，优先于训练上限
        let llama = serde_json::json!({
            "id": "qwen-local",
            "meta": { "n_ctx": 65536, "n_ctx_train": 262144 }
        });
        assert_eq!(model_context_limit(&llama), Some(65536));

        // 缺少 meta.n_ctx 时回退 meta.n_ctx_train
        let only_train = serde_json::json!({
            "id": "m",
            "meta": { "n_ctx_train": 32768 }
        });
        assert_eq!(model_context_limit(&only_train), Some(32768));

        // 顶层 context_length / Ollama details
        assert_eq!(
            model_context_limit(&serde_json::json!({ "context_length": 16384 })),
            Some(16384)
        );
        assert_eq!(
            model_context_limit(&serde_json::json!({ "details": { "context_length": 8192 } })),
            Some(8192)
        );
        assert_eq!(model_context_limit(&serde_json::json!({ "id": "x" })), None);
    }

    #[tokio::test]
    async fn cached_context_limit_for_model_scopes_ollama_to_probed_model() {
        let provider = CompatProvider::new(
            "ollama",
            ProviderKind::Ollama,
            "http://127.0.0.1:11434",
            None,
            Default::default(),
        );
        {
            let mut caps = provider.caps.lock().unwrap();
            caps.n_ctx = Some(65536);
            caps.probed_model = Some("qwen3:8b".into());
        }
        assert_eq!(CompatProvider::cached_context_limit_for_model(&provider, "qwen3:8b"), Some(65536));
        assert_eq!(CompatProvider::cached_context_limit_for_model(&provider, "llama3:8b"), None);
    }

    #[test]
    fn max_tokens_uses_n_ctx_budget_with_floor_and_cap() {
        let messages = vec![serde_json::json!({"role":"system","content":"x".repeat(400)})];
        // 无 n_ctx：保持默认云端上限
        assert_eq!(compute_max_tokens(&messages, None, None), DEFAULT_MAX_TOKENS);
        // 大窗口：不超过默认上限
        assert_eq!(compute_max_tokens(&messages, None, Some(131072)), DEFAULT_MAX_TOKENS);
        // 窗口 2048，prompt 约 120 token + 512 余量 → 剩余约 1416
        let m = compute_max_tokens(&messages, None, Some(2048));
        assert!(m < DEFAULT_MAX_TOKENS, "应随窗口收敛: {m}");
        assert!(m >= MIN_MAX_TOKENS);
        // 窗口极小：落到下限而不是 0
        assert_eq!(
            compute_max_tokens(&messages, None, Some(64)),
            MIN_MAX_TOKENS
        );
        // tools schema 也计入预算：加上 tools 后输出上限不增加
        let tools = vec![serde_json::json!({"type":"function","function":{"name":"list_files","description":"d".repeat(2000)}})];
        let with_tools = compute_max_tokens(&messages, Some(&tools), Some(4096));
        let without = compute_max_tokens(&messages, None, Some(4096));
        assert!(with_tools <= without, "{with_tools} should <= {without}");
    }

    #[test]
    fn unsupported_tool_and_stream_option_errors_are_recognized() {
        let bad = reqwest::StatusCode::BAD_REQUEST;
        let internal = reqwest::StatusCode::INTERNAL_SERVER_ERROR;
        for body in [
            r#"{"error":{"message":"Support for tools is not implemented in this chat template"}}"#,
            r#"{"error":"Failed to apply chat template: jinja error"}"#,
        ] {
            assert!(is_tools_unsupported(bad, body), "应识别: {body}");
            assert!(is_tools_unsupported(internal, body), "应识别: {body}");
        }
        assert!(!is_tools_unsupported(bad, r#"{"error":"model not found"}"#));
        assert!(!is_tools_unsupported(
            reqwest::StatusCode::NOT_FOUND,
            "tools template not found"
        ));
        assert!(is_stream_options_unsupported(
            bad,
            r#"{"error":"Unrecognized request argument supplied: stream_options"}"#
        ));
        assert!(is_stream_options_unsupported(
            internal,
            "include_usage is not supported"
        ));
        assert!(!is_stream_options_unsupported(
            bad,
            r#"{"error":"context length exceeded"}"#
        ));
    }

    #[test]
    fn local_busy_is_distinct_and_not_cloud_fallback_retriable() {
        let status = reqwest::StatusCode::SERVICE_UNAVAILABLE;
        let err = classify_status_for(
            ProviderKind::LlamaCpp,
            status,
            r#"{"error":{"message":"no slot available"}}"#.into(),
        );
        assert!(matches!(err, ModelError::LocalBusy(_)), "本地 503 应归类为繁忙: {err}");
        assert!(!err.is_retriable(), "本地繁忙不得触发云端降级");
        assert!(err.to_string().contains("本地模型繁忙"));

        // 云端 503 仍是服务端错误，并保留响应体（可重试走降级）
        let cloud = classify_status_for(ProviderKind::OpenAi, status, "upstream down".into());
        assert!(matches!(cloud, ModelError::ServerError(503, ref b) if b == "upstream down"));
        assert!(cloud.is_retriable());
        assert!(cloud.to_string().contains("upstream down"));

        // 本地 400 no slot 也归繁忙
        let err = classify_status_for(
            ProviderKind::LlamaCpp,
            reqwest::StatusCode::BAD_REQUEST,
            "no slot available".into(),
        );
        assert!(matches!(err, ModelError::LocalBusy(_)));
    }


    /// 起一个按脚本逐连接应答的极简 HTTP 服务，并记录收到的原始请求。
    /// 每个响应带 Connection: close，客户端重试会新建连接对应下一条脚本。
    fn spawn_script_server(
        script: Vec<(u16, String)>,
    ) -> (String, Arc<Mutex<Vec<(String, String)>>>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock");
        let port = listener.local_addr().expect("addr").port();
        let log = Arc::new(Mutex::new(Vec::new()));
        let log_thread = log.clone();
        let handle = std::thread::spawn(move || {
            for (status, body) in script {
                let (mut sock, _) = listener.accept().expect("accept");
                let _ = sock.set_read_timeout(Some(Duration::from_secs(5)));
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut header_end: Option<usize> = None;
                let mut content_len = 0usize;
                loop {
                    let n = match sock.read(&mut tmp) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none() {
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(pos + 4);
                            let head = String::from_utf8_lossy(&buf[..pos]);
                            for line in head.lines() {
                                let l = line.to_ascii_lowercase();
                                if let Some(v) = l.strip_prefix("content-length:") {
                                    content_len = v.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                    }
                    if let Some(he) = header_end {
                        if buf.len() >= he + content_len {
                            break;
                        }
                    }
                }
                let he = header_end.unwrap_or(buf.len());
                let head = String::from_utf8_lossy(&buf[..he]).to_string();
                let body_text = String::from_utf8_lossy(&buf[he..]).to_string();
                let first_line = head.lines().next().unwrap_or("").to_string();
                log_thread.lock().unwrap().push((first_line, body_text));
                let reason = match status {
                    200 => "OK",
                    400 => "Bad Request",
                    503 => "Service Unavailable",
                    _ => "Error",
                };
                let resp = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.as_bytes().len()
                );
                let _ = sock.write_all(resp.as_bytes());
            }
        });
        (format!("http://127.0.0.1:{port}"), log, handle)
    }

    #[tokio::test]
    async fn stream_falls_back_without_tools_and_stream_options_then_remembers() {
        let props = serde_json::json!({
            "default_generation_settings": { "n_ctx": 4096 },
            "total_slots": 1,
            "chat_template": "{{ tools }} <tool_call>",
            "chat_template_caps": { "supports_tools": true }
        })
        .to_string();
        let sse = "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n".to_string();
        let (base, log, handle) = spawn_script_server(vec![
            (200, props),
            // 带 tools：模板不支持 → 应去掉 tools 重试
            (400, r#"{"error":"Tools are not supported in this chat template"}"#.into()),
            // 仍带 stream_options：老服务端不认识 → 去掉再试
            (400, r#"{"error":"Unrecognized field stream_options"}"#.into()),
            // 第三次：无 tools、无 stream_options，成功
            (200, sse),
            // 第五次连接：第二次 stream 应直接复用缓存（不再探测 /props、不带 tools/options）
            (200, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n".into()),
        ]);
        let provider = CompatProvider::new(
            "llamacpp",
            ProviderKind::LlamaCpp,
            &base,
            None,
            Default::default(),
        );
        let messages = vec![serde_json::json!({"role":"user","content":"hi"})];
        let tools = vec![serde_json::json!({
            "type": "function",
            "function": {"name": "list_files", "parameters": {"type":"object"}}
        })];
        let mut stream = provider
            .stream("qwen-local", &messages, Some(&tools))
            .await
            .expect("降级重试后应成功");
        let mut text = String::new();
        while let Some(item) = stream.next().await {
            text.push_str(&item.expect("sse item"));
        }
        assert_eq!(text, "hi");
        drop(stream);

        // 第二次请求：能力已记住，不再探测 /props，也不再带 tools/stream_options
        let mut stream2 = provider
            .stream("qwen-local", &messages, Some(&tools))
            .await
            .expect("第二次请求应直接成功");
        let mut text2 = String::new();
        while let Some(item) = stream2.next().await {
            text2.push_str(&item.expect("sse item"));
        }
        assert_eq!(text2, "ok");
        drop(stream2);
        handle.join().expect("mock server join");

        let reqs = log.lock().unwrap().clone();
        assert_eq!(reqs.len(), 5, "props + 3 次 chat + 1 次复用缓存");
        assert!(reqs[0].0.starts_with("GET /props"), "{}", reqs[0].0);
        let bodies: Vec<Value> = reqs[1..]
            .iter()
            .map(|(line, body)| {
                assert!(line.starts_with("POST /v1/chat/completions"), "{line}");
                serde_json::from_str(body).unwrap()
            })
            .collect();
        assert!(bodies[0].get("tools").is_some(), "首次模板确认支持应带 tools");
        assert_eq!(bodies[0]["stream_options"]["include_usage"], true);
        assert!(bodies[1].get("tools").is_none(), "400 后重试必须去掉 tools");
        assert!(bodies[1].get("stream_options").is_some());
        assert!(bodies[2].get("tools").is_none());
        assert!(bodies[2].get("stream_options").is_none(), "第二次回退后不再带 stream_options");
        // max_tokens 按 props.n_ctx=4096 动态收敛，而不是固定 16384
        let max_tokens = bodies[0]["max_tokens"].as_u64().unwrap();
        assert!(max_tokens >= MIN_MAX_TOKENS && max_tokens < DEFAULT_MAX_TOKENS, "{max_tokens}");
        // 第 5 个请求：没有 /props 探测、不带 tools/stream_options
        assert!(reqs[4].0.starts_with("POST /v1/chat/completions"), "{}", reqs[4].0);
        let second: Value = serde_json::from_str(&reqs[4].1).unwrap();
        assert!(second.get("tools").is_none());
        assert!(second.get("stream_options").is_none());
        assert_eq!(second["max_tokens"].as_u64(), Some(bodies[2]["max_tokens"].as_u64().unwrap()));
        // 缓存字段同步：能力记住
        let caps = provider.caps.lock().unwrap().clone();
        assert!(!caps.supports_tools);
        assert!(!caps.stream_options);
        assert_eq!(caps.n_ctx, Some(4096));
    }

    #[tokio::test]
    async fn local_503_maps_to_busy_without_retry() {
        let props = serde_json::json!({
            "chat_template_caps": { "supports_tools": true },
            "default_generation_settings": { "n_ctx": 8192 }
        })
        .to_string();
        let (base, log, handle) = spawn_script_server(vec![
            (200, props),
            (503, r#"{"error":{"message":"no slot available"}}"#.into()),
        ]);
        let provider = CompatProvider::new(
            "llamacpp",
            ProviderKind::LlamaCpp,
            &base,
            None,
            Default::default(),
        );
        let err = provider
            .stream("m", &[serde_json::json!({"role":"user","content":"hi"})], None)
            .await
            .err()
            .expect("应失败");
        assert!(matches!(err, ModelError::LocalBusy(_)), "{err:?}");
        assert!(err.to_string().contains("no slot available"), "{err}");
        assert!(!err.is_retriable());
        handle.join().expect("mock join");
        assert_eq!(log.lock().unwrap().len(), 2, "繁忙不重试、不发送额外请求");
    }

}
