/**
 * 模型服务设置区块（v0.8.0，从 SettingsPage 拆分）。
 *
 * 供应商卡片、API Key、模型目录、Ollama 拉取等均在此处理。
 * 状态大部分自持，仅从 store 取 models/selectedModel。
 */
import { useEffect, useState } from "react";
import {
  Check,
  Eye,
  EyeOff,
  Plus,
  RefreshCw,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { useStore } from "../store";
import {
  clearProviderKey,
  fetchRemoteModels,
  getKeystoreStatus,
  getProviderStatuses,
  getProviders,
  pullOllamaModel,
  saveProviderCatalog,
  setPinnedModels,
  setProviders,
  type KeyStoreStatus,
  type ProviderConfig,
  type ProviderKind,
  type ProviderStatus,
  type RemoteModel,
} from "../lib/api";
import {
  ALL_PRESETS,
  CUSTOM_PRESET_ID,
  presetById,
  providerDisplayName,
} from "../lib/providers";
import Switch from "../components/Switch";
import Select from "../components/Select";
import Button from "./ui/Button";
import Input from "./ui/Input";
import SettingsCard from "./ui/SettingsCard";
import HelpTip from "./ui/HelpTip";
import { modelCaption, modelRowInfo } from "../lib/modelDisplay";
import { notify } from "../lib/notices";

const ICON_BTN_BASE =
  "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-secondary transition-colors hover:bg-subtle disabled:opacity-40";
const ICON_BTN = `${ICON_BTN_BASE} hover:text-primary`;
const ICON_BTN_DANGER = `${ICON_BTN_BASE} hover:text-danger`;

export default function ModelSection() {
  const {
    models,
    selectedModel,
    setModel,
    refreshModels,
  } = useStore();
  // 已收藏模型按厂商真实分组（provider_name 已由后端解析为自定义名优先）。
  // 用 Map 归并而非相邻聚合，否则同厂商模型不连续时会被拆成多个同名标题。
  const pinnedGroups = (() => {
    const map = new Map<string, typeof models>();
    for (const m of models.filter((x) => x.pinned)) {
      const name = m.provider_name || providerDisplayName(m.provider);
      const bucket = map.get(name);
      if (bucket) bucket.push(m);
      else map.set(name, [m]);
    }
    return [...map].map(([provider, list]) => ({
      provider,
      models: list,
    }));
  })();

  const [providers, setProvidersState] = useState<ProviderConfig[]>([]);
  /** 密钥存储后端状态（v0.8.1 C47）：降级档要显式告知用户。 */
  const [keyStore, setKeyStore] = useState<KeyStoreStatus | null>(null);
  const [provSaved, setProvSaved] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [provError, setProvError] = useState("");
  const [visibleKeys, setVisibleKeys] = useState<Record<string, boolean>>({});
  const [statuses, setStatuses] = useState<Record<string, ProviderStatus>>({});
  const [probeBusy, setProbeBusy] = useState(false);
  const [pullInputs, setPullInputs] = useState<Record<string, string>>({});
  const [pulls, setPulls] = useState<
    Record<string, { status: string; percent: number | null; failed?: boolean }>
  >({});
  const [pulling, setPulling] = useState<Record<string, boolean>>({});
  const [testingConn, setTestingConn] = useState<Record<string, boolean>>({});
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; message: string }>
  >({});
  const [customModels, setCustomModels] = useState<
    Record<string, Array<{ id: string; label: string; context_limit: number }>>
  >({});
  // 模型目录展开区状态：provider id -> 草稿（勾选的模型 key 集合 + 搜索词）
  const [catalogOpen, setCatalogOpen] = useState<Record<string, boolean>>({});
  const [catalogDraft, setCatalogDraft] = useState<Record<string, string[]>>({});
  const [catalogList, setCatalogList] = useState<
    Record<string, RemoteModel[]>
  >({});
  const [catalogQuery, setCatalogQuery] = useState<Record<string, string>>({});
  const [catalogBusy, setCatalogBusy] = useState<Record<string, boolean>>({});
  const [catalogError, setCatalogError] = useState<Record<string, string>>({});
  const [catalogSaved, setCatalogSaved] = useState<Record<string, boolean>>({});

  useEffect(() => {
    getProviders()
      .then((ps) => {
        setProvidersState(ps);
        setCustomModels({});
      })
      .catch(() => {});
  }, []);

  function isLocalKind(kind: ProviderKind): boolean {
    return kind === "ollama" || kind === "llama_cpp";
  }

  function splitLocal(base: string): { host: string; port: string; path: string } {
    const rest = base.replace(/^https?:\/\//, "");
    const slash = rest.indexOf("/");
    const authority = slash >= 0 ? rest.slice(0, slash) : rest;
    const path = slash >= 0 ? rest.slice(slash) : "";
    const colon = authority.lastIndexOf(":");
    if (colon > -1) {
      return {
        host: authority.slice(0, colon),
        port: authority.slice(colon + 1),
        path,
      };
    }
    return { host: authority, port: "", path };
  }

  function joinLocal(host: string, port: string, path: string): string {
    const h = host.trim();
    if (!h) return "";
    const p = /^\d+$/.test(port.trim()) ? `:${port.trim()}` : "";
    let s = path.trim();
    if (s && !s.startsWith("/")) s = `/${s}`;
    return `http://${h}${p}${s}`;
  }

  const LOCAL_PRESETS: { label: string; host: string; port: string; path: string }[] = [
    { label: "Ollama", host: "127.0.0.1", port: "11434", path: "" },
    { label: "llama.cpp", host: "127.0.0.1", port: "8080", path: "" },
    { label: "LM Studio", host: "127.0.0.1", port: "1234", path: "" },
    { label: "vLLM", host: "127.0.0.1", port: "8000", path: "" },
  ];

  const PRESET_OPTIONS = ALL_PRESETS.map((p) => ({ value: p.id, label: p.label }));

  function inferPreset(p: ProviderConfig): string {
    if (p.preset && presetById(p.preset)) return p.preset;
    const hit = ALL_PRESETS.find(
      (x) => x.baseUrl && x.baseUrl === p.base_url.replace(/\/+$/, ""),
    );
    return hit?.id ?? CUSTOM_PRESET_ID;
  }

  // 密钥存在哪、强度如何：面板一进来就说清楚，别让用户以为进了系统密钥环
  useEffect(() => {
    void getKeystoreStatus()
      .then(setKeyStore)
      .catch(() => {});
  }, []);

  /** 清除某个供应商的 Key（v0.8.1 C46/C47）。 */
  async function clearKey(index: number, providerId: string) {
    try {
      await clearProviderKey(providerId);
      updateProvider(index, { api_key: "" });
    } catch (e) {
      setProvError(`清除密钥失败：${String(e)}`);
    }
  }

  function updateProvider(index: number, patch: Partial<ProviderConfig>) {
    setDirty(true);
    setProvidersState((list) =>
      list.map((p, i) => (i === index ? { ...p, ...patch } : p)),
    );
  }

  function addProvider() {
    const n = providers.length + 1;
    const id = `custom${Date.now() % 1000000}`;
    setDirty(true);
    setProvidersState([
      ...providers,
      {
        id,
        preset: CUSTOM_PRESET_ID,
        kind: "custom",
        name: `自定义供应商 ${n}`,
        base_url: "",
        api_key: "",
        headers: {},
        models_path: null,
        deployment: null,
        api_version: null,
        enabled: true,
      },
    ]);
  }

  function removeProvider(id: string) {
    if (providers.length <= 1) {
      setProvError("至少保留一个模型供应商");
      return;
    }
    setProvError("");
    setDirty(true);
    setProvidersState(providers.filter((p) => p.id !== id));
  }

  async function persistProviders(): Promise<void> {
    await setProviders(providers);
    await refreshModels();
  }

  async function saveProviders() {
    setProvError("");
    try {
      await setProviders(providers);
      setDirty(false);
      setProvSaved(true);
      window.setTimeout(() => window.location.reload(), 600);
    } catch (e) {
      setProvError(typeof e === "string" ? e : "保存失败");
    }
  }

  function applyPreset(index: number, presetId: string) {
    const preset = presetById(presetId);
    const cur = providers[index];
    if (!preset || !cur) return;

    const curPresetId = inferPreset(cur);
    const curPreset = presetById(curPresetId);
    const stillPristine =
      cur.base_url.trim() === "" ||
      (!!curPreset?.baseUrl &&
        cur.base_url.trim().replace(/\/+$/, "") ===
          curPreset.baseUrl.replace(/\/+$/, ""));

    const oldId = cur.id;
    let newId = preset.id;
    for (let n = 2; ; n++) {
      if (!providers.some((p) => p.id === newId && p.id !== oldId)) break;
      newId = `${preset.id}-${n}`;
    }

    const patch: Partial<ProviderConfig> = {
      id: newId,
      preset: presetId,
      kind: preset.kind,
      models_path: preset.modelsPath ?? null,
    };
    if (stillPristine) {
      patch.base_url = preset.baseUrl;
      patch.models_path = preset.modelsPath ?? null;
    }
    if (!cur.name.trim() || curPreset?.label === cur.name.trim()) {
      patch.name = preset.label;
    }
    patch.deployment = preset.kind === "azure" ? (cur.deployment ?? "") : null;
    patch.api_version =
      preset.kind === "azure" ? (cur.api_version ?? "2024-06-01") : null;

    if (newId !== oldId) {
      const renameKey = <T,>(
        prev: Record<string, T>,
        next: (fn: (p: Record<string, T>) => Record<string, T>) => void,
      ) => {
        if (!(oldId in prev)) return;
        next((p) => {
          const { [oldId]: moved, ...rest } = p;
          return { ...rest, [newId]: moved };
        });
      };
      renameKey(catalogList, setCatalogList);
      renameKey(catalogDraft, setCatalogDraft);
      renameKey(catalogQuery, setCatalogQuery);
      renameKey(catalogError, setCatalogError);
      renameKey(catalogSaved, setCatalogSaved);
      renameKey(catalogBusy, setCatalogBusy);
      renameKey(statuses, setStatuses);
      renameKey(testResults, setTestResults);
      renameKey(visibleKeys, setVisibleKeys);
    }

    updateProvider(index, patch);
  }

  async function probeNow() {
    setProbeBusy(true);
    try {
      const list = await getProviderStatuses();
      setStatuses(Object.fromEntries(list.map((s) => [s.id, s])));
    } catch {
      /* 探测失败保持原状态 */
    } finally {
      setProbeBusy(false);
    }
  }

  function testConnection(id: string) {
    setTestingConn((t) => ({ ...t, [id]: true }));
    setTestResults((r) => ({ ...r, [id]: { ok: false, message: "测试中..." } }));
    void getProviderStatuses()
      .then((list) => {
        const st = list.find((s) => s.id === id);
        setTestResults((r) => ({
          ...r,
          [id]: st
            ? { ok: st.ok, message: st.message + (st.latency_ms > 0 ? ` (${st.latency_ms}ms)` : "") }
            : { ok: false, message: "未找到供应商" },
        }));
      })
      .catch((e) => {
        setTestResults((r) => ({
          ...r,
          [id]: { ok: false, message: typeof e === "string" ? e : "测试失败" },
        }));
      })
      .finally(() => {
        setTestingConn((t) => ({ ...t, [id]: false }));
      });
  }

  function addCustomModel(i: number) {
    const pid = providers[i].id;
    setCustomModels((cm) => ({
      ...cm,
      [pid]: [...(cm[pid] || []), { id: "", label: "", context_limit: 4096 }],
    }));
  }

  function removeCustomModel(i: number, mi: number) {
    const pid = providers[i].id;
    setCustomModels((cm) => ({
      ...cm,
      [pid]: cm[pid]?.filter((_, idx) => idx !== mi) || [],
    }));
  }

  function updateCustomModel(
    i: number,
    mi: number,
    patch: Partial<{ id: string; label: string; context_limit: number }>,
  ) {
    const pid = providers[i].id;
    setCustomModels((cm) => ({
      ...cm,
      [pid]: cm[pid]?.map((m, idx) => (idx === mi ? { ...m, ...patch } : m)) || [],
    }));
  }

  function currentPinnedKeys(id: string): string[] {
    return models.filter((m) => m.provider === id && m.pinned).map((m) => m.key);
  }

  function draftFor(id: string): string[] {
    return catalogDraft[id] ?? currentPinnedKeys(id);
  }

  async function toggleCatalog(index: number) {
    const p = providers[index];
    if (!p) return;
    const opening = !catalogOpen[p.id];
    setCatalogOpen((m) => ({ ...m, [p.id]: opening }));
    if (!opening) return;
    setCatalogError((e) => ({ ...e, [p.id]: "" }));
    setCatalogBusy((b) => ({ ...b, [p.id]: true }));
    try {
      const list = await fetchRemoteModels(p);
      setCatalogList((l) => ({ ...l, [p.id]: list }));
      setCatalogDraft((d) => ({
        ...d,
        [p.id]: currentPinnedKeys(p.id),
      }));
    } catch (e) {
      const msg = typeof e === "string" ? e : "获取失败";
      setCatalogError((x) => ({
        ...x,
        [p.id]: /不支持|404|未实现|not found|method not allowed/i.test(msg)
          ? `${msg}。该厂商可能不提供模型列表接口，请手动添加模型`
          : msg,
      }));
    } finally {
      setCatalogBusy((b) => ({ ...b, [p.id]: false }));
    }
  }

  function togglePin(id: string, key: string) {
    setCatalogDraft((d) => {
      const cur = d[id] ?? currentPinnedKeys(id);
      return {
        ...d,
        [id]: cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key],
      };
    });
  }

  /** 移除一枚已收藏模型（写回其余已收藏 key 列表）。 */
  async function unpinModel(providerId: string, key: string) {
    const remaining = currentPinnedKeys(providerId).filter((k) => k !== key);
    try {
      await setPinnedModels(providerId, remaining);
      await refreshModels();
    } catch (e) {
      notify("error", `移除收藏失败：${String(e)}`);
    }
  }

  async function saveCatalog(index: number) {
    const p = providers[index];
    if (!p) return;
    const keys = draftFor(p.id);
    setCatalogBusy((b) => ({ ...b, [p.id]: true }));
    setCatalogError((e) => ({ ...e, [p.id]: "" }));
    try {
      // 先保存供应商草稿（改过 Key / 地址才生效），再用同一份目录列表
      // 原子完成「合并远端模型 + 写收藏」。后端 set_pinned 只给已存在条目
      // 打标记，不新增模型；少了合并这一步，目录里新勾选的模型永远收藏不上。
      await persistProviders();
      await saveProviderCatalog(p.id, catalogList[p.id] ?? [], keys);
      await refreshModels();
      setCatalogSaved((s) => ({ ...s, [p.id]: true }));
      window.setTimeout(
        () => setCatalogSaved((s) => ({ ...s, [p.id]: false })),
        1500,
      );
    } catch (e) {
      setCatalogError((x) => ({
        ...x,
        [p.id]: typeof e === "string" ? e : "保存失败",
      }));
    } finally {
      setCatalogBusy((b) => ({ ...b, [p.id]: false }));
    }
  }

  function startPull(id: string) {
    const model = (pullInputs[id] ?? "").trim();
    if (!model || pulling[id]) return;
    setPulling((p) => ({ ...p, [id]: true }));
    setPulls((p) => ({
      ...p,
      [id]: { status: "连接 Ollama…", percent: null },
    }));
    void pullOllamaModel(id, model)
      .then((added) => {
        setPulls((p) => ({
          ...p,
          [id]: { status: `完成，新增 ${added} 个模型`, percent: 100 },
        }));
        if (added > 0) void refreshModels();
      })
      .catch((e) => {
        setPulls((p) => ({
          ...p,
          [id]: {
            status: typeof e === "string" ? e : "拉取失败",
            percent: null,
            failed: true,
          },
        }));
      })
      .finally(() => {
        setPulling((p) => ({ ...p, [id]: false }));
      });
  }

  return (
    <SettingsCard>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <h2 className="text-base font-semibold text-primary">模型服务</h2>
            <HelpTip label="密钥仅保存在本地；模型列表顺序即降级顺序。切换厂商会移除该卡片下已收藏的模型，请先确认无需再用。" />
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void probeNow()}
            disabled={probeBusy}
          >
            <RefreshCw
              size={13}
              className={probeBusy ? "animate-spin" : ""}
              aria-hidden
            />
            {probeBusy ? "检测中…" : "检测连通性"}
          </Button>
          <Button variant="primary" size="sm" onClick={addProvider}>
            <Plus size={14} aria-hidden />
            添加供应商
          </Button>
        </div>
      </div>

      <div className="mt-4 space-y-3">
        {providers.map((p, i) => {
          const showKey = visibleKeys[p.id];
          const st = statuses[p.id];
          const dot = st?.ok
            ? "bg-success"
            : st
              ? "bg-danger"
              : "bg-tertiary";
          const presetLabel = presetById(inferPreset(p))?.label ?? "";
          const nameIsPreset =
            p.name.trim() !== "" && p.name.trim() === presetLabel.trim();
          const local = isLocalKind(p.kind);
          const localParts = splitLocal(p.base_url);
          const pinnedCount = models.filter(
            (m) => m.provider === p.id && m.pinned,
          ).length;

          const apiKeyField = (
            <div>
              <label className="mb-1 block text-xs text-secondary">API Key</label>
              <div className="relative">
                <Input
                  mono
                  type={showKey ? "text" : "password"}
                  value={p.api_key}
                  onChange={(e) =>
                    updateProvider(i, { api_key: e.target.value })
                  }
                  placeholder={
                    local ? "本地服务通常无需密钥" : "sk-…"
                  }
                  aria-label="API Key"
                  className={p.api_key ? "pr-[54px]" : "pr-10"}
                />
                {p.api_key && (
                  <button
                    type="button"
                    onClick={() => void clearKey(i, p.id)}
                    aria-label="清除密钥"
                    title="清除该供应商的 API Key"
                    className="absolute right-7 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-secondary transition-colors hover:bg-subtle hover:text-danger"
                  >
                    <Trash2 size={13} />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    setVisibleKeys((s) => ({
                      ...s,
                      [p.id]: !s[p.id],
                    }))
                  }
                  aria-label={showKey ? "隐藏密钥" : "显示密钥"}
                  className="absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-secondary transition-colors hover:bg-subtle hover:text-primary"
                >
                  {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
              <p
                className="mt-1 text-xs leading-relaxed text-secondary"
                title={keyStore?.strength}
              >
                由{" "}
                <span className="font-mono">
                  {keyStore?.name ?? "Windows DPAPI"}
                </span>{" "}
                本地加密存储
                {keyStore?.degraded && (
                  <span className="ml-1 text-warning">
                    · 已降级为应用内加密
                  </span>
                )}
              </p>
              {keyStore?.degraded && (
                <p className="mt-0.5 text-xs leading-relaxed text-warning">
                  当前使用应用内文件加密：主密钥与密文同盘，保护弱于系统密钥环。
                </p>
              )}
            </div>
          );

          return (
            <div
              key={p.id}
              className="rounded-lg border border-subtle bg-canvas/50 p-4"
            >
              <div className="flex items-center gap-2">
                <span
                  title={
                    st
                      ? `${st.message}${
                          st.latency_ms > 0
                            ? `（${st.latency_ms}ms）`
                            : ""
                        }`
                      : "尚未检测"
                  }
                  className={`h-2 w-2 shrink-0 rounded-full ${dot}`}
                />
                <span className="min-w-0 flex-1 truncate text-sm font-semibold text-primary">
                  {p.name.trim() || presetLabel || "未命名供应商"}
                </span>
                <span className="flex h-7 w-9 shrink-0 items-center justify-center">
                  <Switch
                    checked={p.enabled}
                    label={p.enabled ? "禁用供应商" : "启用供应商"}
                    onChange={() =>
                      updateProvider(i, { enabled: !p.enabled })
                    }
                  />
                </span>
                <button
                  type="button"
                  onClick={() => testConnection(p.id)}
                  disabled={testingConn[p.id]}
                  aria-label="测试连接"
                  title="测试连接"
                  className={ICON_BTN}
                >
                  <Zap
                    size={15}
                    className={testingConn[p.id] ? "animate-spin" : ""}
                  />
                </button>
                <button
                  type="button"
                  onClick={() => removeProvider(p.id)}
                  aria-label="删除供应商"
                  title="删除供应商"
                  className={ICON_BTN_DANGER}
                >
                  <Trash2 size={15} />
                </button>
              </div>
              {testResults[p.id] && (
                <p
                  className={`mt-2 text-xs ${
                    testResults[p.id].ok ? "text-success" : "text-danger"
                  }`}
                >
                  {testResults[p.id].message}
                </p>
              )}

              {local && (
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  {LOCAL_PRESETS.map((preset) => {
                    const active =
                      localParts.host === preset.host &&
                      localParts.port === preset.port &&
                      (localParts.path || "") === preset.path;
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          updateProvider(i, {
                            base_url: joinLocal(
                              preset.host,
                              preset.port,
                              preset.path,
                            ),
                          })
                        }
                        className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${
                          active
                            ? "border-primary-500/45 bg-primary-50 text-primary"
                            : "border-default bg-elevated text-secondary hover:border-primary-500/35 hover:text-primary"
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs text-secondary">
                    供应商类型
                  </label>
                  <Select
                    value={inferPreset(p)}
                    options={PRESET_OPTIONS}
                    onChange={(v: string) => applyPreset(i, v)}
                    aria-label="模型厂商"
                    className="h-8"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-secondary">
                    显示名称
                  </label>
                  <Input
                    value={nameIsPreset ? "" : p.name}
                    onChange={(e) =>
                      updateProvider(i, { name: e.target.value })
                    }
                    onBlur={(e) => {
                      if (!e.target.value.trim()) {
                        updateProvider(i, {
                          name: presetLabel || "自定义供应商",
                        });
                      }
                    }}
                    placeholder="显示名称（可选）"
                    aria-label="供应商名称"
                  />
                </div>

                {local ? (
                  <>
                    <div>
                      <label className="mb-1 block text-xs text-secondary">
                        主机
                      </label>
                      <Input
                        mono
                        value={localParts.host}
                        onChange={(e) =>
                          updateProvider(i, {
                            base_url: joinLocal(
                              e.target.value,
                              localParts.port,
                              localParts.path,
                            ),
                          })
                        }
                        placeholder="127.0.0.1"
                        aria-label="主机"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-secondary">
                        端口
                      </label>
                      <Input
                        mono
                        value={localParts.port}
                        onChange={(e) =>
                          updateProvider(i, {
                            base_url: joinLocal(
                              localParts.host,
                              e.target.value,
                              localParts.path,
                            ),
                          })
                        }
                        placeholder="11434"
                        aria-label="端口"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-secondary">
                        API 路径
                      </label>
                      <Input
                        mono
                        value={localParts.path}
                        onChange={(e) =>
                          updateProvider(i, {
                            base_url: joinLocal(
                              localParts.host,
                              localParts.port,
                              e.target.value,
                            ),
                          })
                        }
                        placeholder="/v1（可留空）"
                        aria-label="接口路径"
                      />
                    </div>
                    {apiKeyField}
                  </>
                ) : (
                  <>
                    <div className="sm:col-span-2">
                      <label className="mb-1 block text-xs text-secondary">
                        接口地址
                      </label>
                      <Input
                        mono
                        value={p.base_url}
                        onChange={(e) =>
                          updateProvider(i, { base_url: e.target.value })
                        }
                        placeholder={
                          presetById(inferPreset(p))?.baseUrl ||
                          "https://your-endpoint/v1"
                        }
                      />
                    </div>
                    <div className="sm:col-span-2">{apiKeyField}</div>
                  </>
                )}

                {p.kind === "azure" && (
                  <>
                    <div>
                      <label className="mb-1 block text-xs text-secondary">
                        Deployment
                      </label>
                      <Input
                        mono
                        value={p.deployment ?? ""}
                        onChange={(e) =>
                          updateProvider(i, {
                            deployment: e.target.value || null,
                          })
                        }
                        placeholder="gpt-4o"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-secondary">
                        API Version
                      </label>
                      <Input
                        mono
                        value={p.api_version ?? ""}
                        onChange={(e) =>
                          updateProvider(i, {
                            api_version: e.target.value || null,
                          })
                        }
                        placeholder="2024-06-01"
                      />
                    </div>
                  </>
                )}
                {p.kind === "custom" && (
                  <div className="sm:col-span-2">
                    <label className="mb-1 block text-xs text-secondary">
                      自定义请求头
                    </label>
                    <div className="space-y-1.5">
                      {Object.entries(p.headers).map(([hk, hv]) => (
                        <div key={hk} className="flex items-center gap-1.5">
                          <Input
                            mono
                            value={hk}
                            onChange={(e) => {
                              const newHeaders = { ...p.headers };
                              delete newHeaders[hk];
                              newHeaders[e.target.value] = hv;
                              updateProvider(i, { headers: newHeaders });
                            }}
                            placeholder="Header 名"
                            className="min-w-0 flex-1"
                          />
                          <Input
                            mono
                            value={String(hv)}
                            onChange={(e) => {
                              const newHeaders = { ...p.headers };
                              newHeaders[hk] = e.target.value;
                              updateProvider(i, { headers: newHeaders });
                            }}
                            placeholder="Header 值"
                            className="min-w-0 flex-1"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              const newHeaders = { ...p.headers };
                              delete newHeaders[hk];
                              updateProvider(i, { headers: newHeaders });
                            }}
                            aria-label="删除请求头"
                            className={ICON_BTN_DANGER}
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      ))}
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          const newHeaders = { ...p.headers, "X-Custom": "" };
                          updateProvider(i, { headers: newHeaders });
                        }}
                      >
                        <Plus size={13} aria-hidden />
                        添加 Header
                      </Button>
                    </div>
                  </div>
                )}
                {p.kind === "custom" && (
                  <div className="sm:col-span-2">
                    <label className="mb-1 block text-xs text-secondary">
                      模型映射（{p.id} 专用）
                    </label>
                    <div className="space-y-1.5">
                      {customModels[p.id]?.map((m, mi) => (
                        <div key={m.id} className="flex items-center gap-1.5">
                          <Input
                            mono
                            value={m.id}
                            onChange={(e) =>
                              updateCustomModel(i, mi, { id: e.target.value })
                            }
                            placeholder="模型 ID（如 gpt-4o）"
                            className="min-w-0 flex-1"
                          />
                          <Input
                            value={m.label}
                            onChange={(e) =>
                              updateCustomModel(i, mi, { label: e.target.value })
                            }
                            placeholder="显示名称"
                            className="min-w-0 flex-1"
                          />
                          <div className="w-24 shrink-0">
                            <Input
                              mono
                              value={m.context_limit}
                              onChange={(e) =>
                                updateCustomModel(
                                  i,
                                  mi,
                                  { context_limit: parseInt(e.target.value) || 4096 },
                                )
                              }
                              type="number"
                              placeholder="上下文长度"
                            />
                          </div>
                          <button
                            type="button"
                            onClick={() => removeCustomModel(i, mi)}
                            aria-label="删除模型"
                            className={ICON_BTN_DANGER}
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      ))}
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => addCustomModel(i)}
                      >
                        <Plus size={13} aria-hidden />
                        添加模型
                      </Button>
                    </div>
                  </div>
                )}
                {p.kind === "ollama" && (
                  <div className="rounded-lg border border-dashed border-subtle p-3 sm:col-span-2">
                    <div className="flex items-center gap-2">
                      <Input
                        mono
                        value={pullInputs[p.id] ?? ""}
                        onChange={(e) =>
                          setPullInputs((m) => ({
                            ...m,
                            [p.id]: e.target.value,
                          }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") startPull(p.id);
                        }}
                        placeholder="qwen3:0.6b"
                        aria-label="要拉取的模型名"
                        className="min-w-0 flex-1"
                      />
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => startPull(p.id)}
                        disabled={pulling[p.id]}
                      >
                        {pulling[p.id] ? "拉取中…" : "拉取模型"}
                      </Button>
                    </div>
                    {pulls[p.id] && (
                      <div className="mt-2">
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className={`h-full rounded-full transition-all ${
                              pulls[p.id].failed
                                ? "bg-danger"
                                : "bg-primary-500"
                            } ${
                              pulls[p.id].percent == null
                                ? "w-1/3 animate-pulse"
                                : ""
                            }`}
                            style={
                              pulls[p.id].percent != null
                                ? {
                                    width: `${pulls[p.id].percent}%`,
                                  }
                                : undefined
                            }
                          />
                        </div>
                        <p className="mt-1 text-xs text-secondary">
                          {pulls[p.id].status}
                          {pulls[p.id].percent != null &&
                            pulls[p.id].status !== "done" &&
                            ` ${pulls[p.id].percent}%`}
                        </p>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* 模型目录：获取远端列表 → 搜索勾选收藏 */}
              {catalogOpen[p.id] && (
                <div className="mt-3 rounded-lg border border-subtle p-3">
                  {catalogError[p.id] ? (
                    <p className="text-xs text-danger">
                      {catalogError[p.id]}
                    </p>
                  ) : (
                    <>
                      <Input
                        value={catalogQuery[p.id] ?? ""}
                        onChange={(e) =>
                          setCatalogQuery((q) => ({
                            ...q,
                            [p.id]: e.target.value,
                          }))
                        }
                        placeholder="搜索模型…"
                        aria-label="搜索模型"
                        className="mb-2"
                      />
                      {(() => {
                        const q = (catalogQuery[p.id] ?? "")
                          .trim()
                          .toLowerCase();
                        const all = catalogList[p.id] ?? [];
                        const list = all.filter(
                          (m) =>
                            !q ||
                            m.id.toLowerCase().includes(q) ||
                            m.label.toLowerCase().includes(q),
                        );
                        const draft = draftFor(p.id);
                        const keyOf = (m: RemoteModel) => `${p.id}:${m.id}`;
                        return (
                          <>
                            <div className="max-h-[240px] space-y-0.5 overflow-y-auto overscroll-contain">
                              {all.length === 0 ? (
                                <p className="py-2 text-center text-xs text-secondary">
                                  该厂商未返回可用模型
                                </p>
                              ) : list.length === 0 ? (
                                <p className="py-2 text-center text-xs text-secondary">
                                  无匹配模型
                                </p>
                              ) : (
                                list.map((m) => {
                                  const checked = draft.includes(keyOf(m));
                                  const cap = modelCaption(m.label, m.id);
                                  return (
                                    <label
                                      key={keyOf(m)}
                                      className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-subtle"
                                    >
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        onChange={() =>
                                          togglePin(p.id, keyOf(m))
                                        }
                                        className="accent-[var(--color-primary-500)]"
                                      />
                                      <span
                                        className="min-w-0 flex-1 truncate text-primary"
                                        title={
                                          cap.secondary
                                            ? `${cap.primary} · ${cap.secondary}`
                                            : cap.primary
                                        }
                                      >
                                        {cap.primary}
                                        {cap.secondary && (
                                          <span className="ml-1.5 font-mono text-xs text-secondary">
                                            {cap.secondary}
                                          </span>
                                        )}
                                      </span>
                                    </label>
                                  );
                                })
                              )}
                            </div>
                            <div className="mt-2 flex items-center justify-between">
                              <span className="font-mono text-xs text-secondary">
                                已选 {draft.length} 个
                              </span>
                              <Button
                                variant="primary"
                                size="sm"
                                onClick={() => void saveCatalog(i)}
                                disabled={catalogBusy[p.id]}
                              >
                                {catalogSaved[p.id]
                                  ? "已保存"
                                  : catalogBusy[p.id]
                                    ? "保存中…"
                                    : "保存收藏"}
                              </Button>
                            </div>
                          </>
                        );
                      })()}
                    </>
                  )}
                </div>
              )}

              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-subtle pt-3">
                <div className="flex items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void toggleCatalog(i)}
                    disabled={catalogBusy[p.id]}
                  >
                    <RefreshCw
                      size={13}
                      className={catalogBusy[p.id] ? "animate-spin" : ""}
                      aria-hidden
                    />
                    获取模型列表
                  </Button>
                  {pinnedCount > 0 && (
                    <span className="font-mono text-xs text-secondary">
                      已收藏 {pinnedCount} 个
                    </span>
                  )}
                </div>
                <Button
                  variant={dirty ? "primary" : "secondary"}
                  size="sm"
                  onClick={() => void saveProviders()}
                  disabled={!dirty || provSaved}
                >
                  {provSaved ? "已保存" : "保存"}
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      {provError && (
        <p className="mt-3 text-xs text-danger">{provError}</p>
      )}

      <div className="mt-6 border-t border-subtle pt-5">
        <div className="flex items-center gap-1.5">
          <h3 className="text-sm font-semibold text-primary">已收藏模型</h3>
          <HelpTip label="在上方供应商卡片中点击「获取模型列表」勾选收藏。已收藏模型按厂商分组，点击即可设为当前模型；降级链按厂商分组内顺序排列。" />
        </div>
        {pinnedGroups.length === 0 ? (
          <p className="mt-3 rounded-lg border border-dashed border-subtle px-3 py-4 text-center text-xs text-secondary">
            尚未收藏任何模型
          </p>
        ) : (
          <div className="mt-4 space-y-4">
            {pinnedGroups.map((g) => (
              <div key={g.provider}>
                <div className="px-1 pb-1.5 text-sm font-medium text-secondary">
                  {g.provider}
                </div>
                <ul
                  role="listbox"
                  aria-label={`${g.provider} 模型`}
                  className="space-y-1"
                >
                  {g.models.map((m) => {
                    const isActive = m.key === selectedModel;
                    const info = modelRowInfo(m.label, m.id);
                    return (
                      <li key={m.key}>
                        <div
                          className={`flex items-center gap-2 rounded-lg pr-1 transition-colors ${
                            isActive ? "bg-primary-50" : "hover:bg-subtle/60"
                          }`}
                        >
                          <button
                            type="button"
                            role="option"
                            aria-selected={isActive}
                            onClick={() => {
                              if (!isActive) setModel(m.key);
                            }}
                            className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2 text-left"
                          >
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-1.5">
                                <span className="truncate font-mono text-sm font-medium text-primary">
                                  {info.name}
                                </span>
                                {info.quant && (
                                  <span className="shrink-0 rounded border border-subtle bg-elevated px-1.5 py-px font-mono text-xs text-secondary">
                                    {info.quant}
                                  </span>
                                )}
                              </span>
                              {info.secondary && (
                                <span
                                  className="mt-0.5 block truncate font-mono text-xs text-secondary"
                                  title={info.secondary}
                                >
                                  {info.secondary}
                                </span>
                              )}
                            </span>
                            <span className="inline-flex h-5 min-w-8 shrink-0 items-center justify-center rounded-full border border-subtle bg-elevated px-1.5 font-mono text-xs text-secondary">
                              {Math.round(m.context_limit / 1024)}K
                            </span>
                            <span className="flex h-5 w-4 shrink-0 items-center justify-center">
                              {isActive && (
                                <Check size={14} className="text-primary-500" />
                              )}
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void unpinModel(m.provider, m.key)}
                            aria-label={`移除 ${info.name}`}
                            title="移除收藏"
                            className={ICON_BTN_DANGER}
                          >
                            <X size={14} />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </div>
    </SettingsCard>
  );
}
