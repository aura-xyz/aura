/**
 * 插件市场页（v0.10.0，官方插件「插件市场」的宿主渲染器）。
 *
 * 这个页面只在「插件市场」已安装并启用时才可达：入口由 `plugin.json` 声明、
 * 经 `pluginRegistry` 动态注册。三块内容：
 * - 市场：官方 + 自定义源 + 本地开发目录合并后的插件列表，搜索/来源筛选，
 *   安装/更新走「审查 → 确认 → 进度/失败重试」；
 * - 已安装：启停、逐项检查更新（当前/最新/更新日志）、单独更新或全部更新、
 *   重载与卸载；
 * - 来源：官方源只读，自定义 GitHub 源可增删，多源合并官方优先、同 id 去重。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowLeft,
  CheckCircle2,
  CircleAlert,
  GitBranch,
  Plus,
  Puzzle,
  RefreshCw,
  Search,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import Button from "../components/ui/Button";
import Input from "../components/ui/Input";
import Select from "../components/Select";
import Switch from "../components/Switch";
import PluginDetailDialog from "../components/PluginDetailDialog";
import { notify } from "../lib/notices";
import { useConfirm } from "../hooks/useConfirm";
import {
  addPluginSource,
  checkPluginUpdates,
  errorText,
  inspectPlugin,
  installPlugin,
  listPluginMarket,
  listPluginSources,
  listPlugins,
  reloadPlugins,
  removePluginSource,
  setPluginEnabled,
  uninstallPlugin,
  type PluginInspection,
  type PluginList,
  type PluginMarketItem,
  type PluginMarketList,
  type PluginProgress,
  type PluginSourceView,
  type PluginUpdateReport,
} from "../lib/plugins";
import {
  actionLabel,
  filterPlugins,
  formatBytes,
  marketAction,
  marketHasUpdate,
  modesLine,
  permissionLines,
  sourceLabel,
  sourceOptions,
  stageLabel,
} from "../lib/plugin";
import { auditCounts } from "../lib/skill";
import { refreshPlugins } from "../lib/pluginRegistry";
import HelpTip from "../components/ui/HelpTip";

interface Props {
  onClose: () => void;
}

type Tab = "market" | "installed" | "sources";

type MarketState =
  | { kind: "loading" }
  | { kind: "ready"; data: PluginMarketList }
  | { kind: "error"; message: string };

const TABS: Array<{ id: Tab; label: string }> = [
  { id: "market", label: "市场" },
  { id: "installed", label: "已安装" },
  { id: "sources", label: "来源" },
];

export default function PluginMarketPage({ onClose }: Props) {
  const [tab, setTab] = useState<Tab>("market");
  const [market, setMarket] = useState<MarketState>({ kind: "loading" });
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("");
  const [installed, setInstalled] = useState<PluginList | null>(null);
  const [updates, setUpdates] = useState<PluginUpdateReport | null>(null);
  const [checking, setChecking] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [inspectingId, setInspectingId] = useState<string | null>(null);
  const [detail, setDetail] = useState<PluginInspection | null>(null);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const [progress, setProgress] = useState<string>("");
  const [detailUpdate, setDetailUpdate] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [reloading, setReloading] = useState(false);

  const [sources, setSources] = useState<PluginSourceView[]>([]);
  const [sourceUrl, setSourceUrl] = useState("");
  const [sourceBusy, setSourceBusy] = useState(false);
  const [sourceError, setSourceError] = useState<string | null>(null);

  const installIdRef = useRef<string | null>(null);
  const { confirm, dialog } = useConfirm();

  const loadMarket = useCallback(async (pid?: string, q?: string) => {
    setMarket((prev) => (prev.kind === "ready" ? prev : { kind: "loading" }));
    try {
      const data = await listPluginMarket(pid ?? undefined, q ?? undefined);
      setMarket({ kind: "ready", data });
      setSources(data.sources);
    } catch (e) {
      setMarket({ kind: "error", message: errorText(e) });
    }
  }, []);

  const loadInstalled = useCallback(async () => {
    try {
      setInstalled(await listPlugins());
    } catch (e) {
      notify("error", `读取已安装插件失败：${errorText(e)}`);
    }
  }, []);

  const loadSources = useCallback(async () => {
    try {
      setSources(await listPluginSources());
    } catch {
      // 源列表读不到时市场仍能用官方源，不打断
    }
  }, []);

  useEffect(() => {
    void loadMarket();
    void loadInstalled();
    void loadSources();
  }, [loadMarket, loadInstalled, loadSources]);

  // 安装进度：只认当前正在安装的那条
  useEffect(() => {
    let dispose: (() => void) | null = null;
    let cancelled = false;
    void listen<PluginProgress>("plugin:progress", (event) => {
      const p = event.payload;
      if (!p || p.id !== installIdRef.current) return;
      setProgress(`${stageLabel(p.stage)}：${p.message}`);
    })
      .then((un) => {
        if (cancelled) un();
        else dispose = un;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  const marketItems = market.kind === "ready" ? market.data.items : null;
  const marketErrors = market.kind === "ready" ? market.data.errors : [];
  const filtered = useMemo(
    () => (marketItems ? filterPlugins(marketItems, query, provider) : []),
    [marketItems, query, provider],
  );
  const devAvailable = useMemo(() => {
    if (market.kind === "ready" && market.data.devBuild) return true;
    return installed?.devBuild ?? false;
  }, [market, installed]);

  const options = useMemo(() => sourceOptions(sources, devAvailable), [sources, devAvailable]);

  const updateMap = useMemo(() => {
    const map = new Map<string, PluginUpdateReport["items"][number]>();
    for (const it of updates?.items ?? []) map.set(it.id, it);
    return map;
  }, [updates]);
  const pendingCount = useMemo(
    () => (updates ? updates.items.filter((i) => i.updateAvailable).length : 0),
    [updates],
  );

  /** 第一步：下载并审查，弹报告等确认。 */
  async function openInspect(item: { id: string; name?: string }, updateHint = false) {
    if (installing || inspectingId) return;
    setInspectingId(item.id);
    setInstallError(null);
    try {
      const insp = await inspectPlugin(item.id);
      setDetail(insp);
      setDetailUpdate(updateHint || insp.alreadyInstalled);
      setProgress("");
    } catch (e) {
      notify("error", `审查失败：${errorText(e)}`);
    } finally {
      setInspectingId(null);
    }
  }

  /** 第二步：用户确认后才真正写入。 */
  async function confirmInstall() {
    if (!detail || installing) return;
    const update = detailUpdate || detail.alreadyInstalled;
    const risky = auditCounts(detail.audit).high > 0;
    const label = detail.name || detail.id;
    installIdRef.current = detail.id;
    setInstalling(true);
    setInstallError(null);
    setProgress("准备下载…");
    try {
      const summary = await installPlugin(detail.id, risky, update);
      setDetail(null);
      await refreshPlugins();
      await Promise.all([loadInstalled(), loadMarket(provider || undefined, query || undefined)]);
      // 刚更新的条目不再算「可更新」，让用户重查或清掉标记
      setUpdates((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((it) =>
                it.id === detail.id
                  ? { ...it, updateAvailable: false, currentVersion: summary.version }
                  : it,
              ),
            }
          : prev,
      );
      notify(
        "ok",
        update
          ? `已更新「${label}」到 v${summary.version}`
          : `已安装「${label}」（v${summary.version}）`,
      );
    } catch (e) {
      // 弹窗不关：用户可能想直接重试或看清原因
      setInstallError(errorText(e));
    } finally {
      installIdRef.current = null;
      setInstalling(false);
      setProgress("");
    }
  }

  async function toggleEnabled(id: string, enabled: boolean) {
    if (busyId) return;
    setBusyId(id);
    try {
      await setPluginEnabled(id, enabled);
      await refreshPlugins();
      await Promise.all([loadInstalled(), loadMarket(provider || undefined, query || undefined)]);
    } catch (e) {
      notify("error", errorText(e));
    } finally {
      setBusyId(null);
    }
  }

  async function uninstall(id: string, name: string) {
    const ok = await confirm({
      title: `卸载插件「${name || id}」？`,
      message: "卸载后它的侧栏入口、命令与设置会立即失效。从官方源或自定义源均可在市场里重新安装。",
      confirmText: "卸载",
      danger: true,
    });
    if (!ok) return;
    setBusyId(id);
    try {
      await uninstallPlugin(id);
      await refreshPlugins();
      await Promise.all([loadInstalled(), loadMarket(provider || undefined, query || undefined)]);
      setUpdates((prev) =>
        prev ? { ...prev, items: prev.items.filter((it) => it.id !== id) } : prev,
      );
      notify("ok", `已卸载「${name || id}」`);
    } catch (e) {
      notify("error", errorText(e));
    } finally {
      setBusyId(null);
    }
  }

  async function checkUpdates() {
    if (checking) return;
    setChecking(true);
    try {
      setUpdates(await checkPluginUpdates());
    } catch (e) {
      notify("error", `检查更新失败：${errorText(e)}`);
    } finally {
      setChecking(false);
    }
  }

  /** 全部更新：逐项先审查再安装，单个失败不阻断后续。 */
  async function updateAll() {
    if (batchBusy || !updates) return;
    const targets = updates.items.filter((i) => i.updateAvailable);
    if (targets.length === 0) return;
    setBatchBusy(true);
    let ok = 0;
    const failures: string[] = [];
    for (const t of targets) {
      setBusyId(t.id);
      installIdRef.current = t.id;
      try {
        setProgress(`准备更新「${t.name || t.id}」…`);
        const insp = await inspectPlugin(t.id);
        const risky = auditCounts(insp.audit).high > 0;
        await installPlugin(t.id, risky, true);
        ok += 1;
      } catch (e) {
        failures.push(`${t.name || t.id}：${errorText(e)}`);
      } finally {
        installIdRef.current = null;
      }
    }
    setBusyId(null);
    setProgress("");
    setBatchBusy(false);
    await refreshPlugins();
    await Promise.all([loadInstalled(), loadMarket(provider || undefined, query || undefined)]);
    await checkUpdates();
    if (failures.length === 0) {
      notify("ok", `已更新 ${ok} 个插件`);
    } else {
      notify("error", `${failures.length} 个插件更新失败：${failures.join("；")}`);
    }
  }

  async function reloadAll() {
    if (reloading) return;
    setReloading(true);
    try {
      const n = await reloadPlugins();
      await refreshPlugins();
      await Promise.all([loadInstalled(), loadMarket(provider || undefined, query || undefined)]);
      notify("ok", `已重载 ${n} 个插件`);
    } catch (e) {
      notify("error", `重载失败：${errorText(e)}`);
    } finally {
      setReloading(false);
    }
  }

  async function submitSource(e: React.FormEvent) {
    e.preventDefault();
    const url = sourceUrl.trim();
    if (!url || sourceBusy) return;
    setSourceBusy(true);
    setSourceError(null);
    try {
      setSources(await addPluginSource(url));
      setSourceUrl("");
      void loadMarket(provider || undefined, query || undefined);
      notify("ok", "已添加插件来源");
    } catch (e) {
      setSourceError(errorText(e));
    } finally {
      setSourceBusy(false);
    }
  }

  async function dropSource(source: PluginSourceView) {
    if (sourceBusy) return;
    const ok = await confirm({
      title: "移除插件来源",
      message: `移除来源「${source.label}」（${source.repo}）？已从此源安装的插件不会被卸载。`,
      confirmText: "移除",
      danger: true,
    });
    if (!ok) return;
    setSourceBusy(true);
    setSourceError(null);
    try {
      setSources(await removePluginSource(source.url));
      void loadMarket(provider || undefined, query || undefined);
    } catch (e) {
      setSourceError(errorText(e));
    } finally {
      setSourceBusy(false);
    }
  }

  function refreshMarket() {
    void loadMarket(provider || undefined, query || undefined);
    void loadSources();
  }

  return (
    <div className="min-h-full bg-surface">
      <div className="mx-auto w-full max-w-4xl px-8 py-8 xl:max-w-5xl">
        <button
          type="button"
          onClick={onClose}
          className="flex items-center gap-2 text-sm text-secondary transition-colors hover:text-primary"
        >
          <ArrowLeft size={15} />
          返回对话
        </button>

        <div className="mt-5 flex items-center gap-1.5">
          <h1 className="flex items-center gap-2 text-2xl font-semibold leading-tight tracking-[-0.03em]">
            <Puzzle size={20} aria-hidden className="text-secondary" />
            插件市场
          </h1>
          <HelpTip label="从官方与自定义来源浏览和安装插件；安装前会先展示权限与静态审查结果。" />
        </div>

        {/* 页签 */}
        <div role="tablist" aria-label="插件市场页签" className="mt-5 flex items-center gap-1 border-b border-subtle">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id)}
              className={`-mb-px border-b-2 px-3 py-2 text-sm transition-colors ${
                tab === t.id
                  ? "border-brand text-primary"
                  : "border-transparent text-secondary hover:text-primary"
              }`}
            >
              {t.label}
              {t.id === "installed" && installed && installed.installed.length > 0 && (
                <span className="ml-1.5 text-xs text-tertiary">
                  {installed.installed.length}
                </span>
              )}
            </button>
          ))}
        </div>

        {/* ─────────── 市场 ─────────── */}
        {tab === "market" && (
          <div className="mt-4 flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-48 flex-1">
                <Search
                  size={13}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-secondary"
                />
                <Input
                  aria-label="搜索插件"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索名称、说明或 id"
                  className="pl-7"
                />
              </div>
              <Select
                aria-label="来源筛选"
                value={provider}
                options={options}
                onChange={(v) => setProvider(v)}
                className="w-44"
              />
              <Button
                size="sm"
                disabled={market.kind === "loading"}
                onClick={refreshMarket}
              >
                <RefreshCw size={13} aria-hidden className="mr-1" />
                刷新
              </Button>
            </div>

            {market.kind === "loading" && (
              <p className="px-1 text-sm text-secondary">正在获取插件清单…</p>
            )}

            {market.kind === "error" && (
              <div className="rounded-card border border-danger-border bg-danger-bg px-4 py-3">
                <p className="flex items-start gap-2 text-xs text-danger">
                  <TriangleAlert size={13} className="mt-0.5 shrink-0" />
                  <span className="min-w-0 break-words">获取失败：{market.message}</span>
                </p>
                <button
                  type="button"
                  onClick={refreshMarket}
                  className="mt-2 text-xs text-brand hover:underline"
                >
                  重试
                </button>
              </div>
            )}

            {market.kind === "ready" && marketErrors.length > 0 && (
              <p className="flex items-start gap-1.5 px-1 text-xs text-secondary">
                <CircleAlert size={12} className="mt-0.5 shrink-0 text-warning" />
                <span className="min-w-0 break-words">
                  部分来源未拉取到（不影响其它来源）：{marketErrors.join("；")}
                </span>
              </p>
            )}

            {marketItems !== null &&
              (filtered.length === 0 ? (
                <p className="rounded-card border border-line px-4 py-6 text-center text-sm text-secondary">
                  {marketItems.length === 0
                    ? "当前来源没有可用插件。"
                    : "没有匹配的插件。"}
                </p>
              ) : (
                <div className="grid gap-2 lg:grid-cols-2">
                  {filtered.map((item) => (
                    <MarketCard
                      key={item.id}
                      item={item}
                      busy={
                        installing ||
                        inspectingId === item.id ||
                        busyId === item.id ||
                        inspectingId !== null
                      }
                      progress={installIdRef.current === item.id ? progress : ""}
                      onAction={() => void openInspect(item)}
                      onUninstall={() => void uninstall(item.id, item.name)}
                    />
                  ))}
                </div>
              ))}

            {progress && (
              <p className="px-1 text-xs text-secondary" role="status">
                {progress}
              </p>
            )}
          </div>
        )}

        {/* ─────────── 已安装 ─────────── */}
        {tab === "installed" && (
          <div className="mt-4 flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" disabled={checking} onClick={() => void checkUpdates()}>
                <RefreshCw size={13} aria-hidden className="mr-1" />
                {checking ? "正在检查更新…" : "检查更新"}
              </Button>
              {pendingCount > 0 && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={batchBusy}
                  onClick={() => void updateAll()}
                >
                  {batchBusy ? "正在更新…" : `全部更新（${pendingCount}）`}
                </Button>
              )}
              <Button size="sm" variant="ghost" disabled={reloading} onClick={() => void reloadAll()}>
                {reloading ? "正在重载…" : "重载全部"}
              </Button>
              {updates && updates.errors.length > 0 && (
                <span className="text-xs text-secondary">
                  部分来源未拉取到：{updates.errors.join("；")}
                </span>
              )}
            </div>

            {progress && (
              <p className="px-1 text-xs text-secondary" role="status">
                {progress}
              </p>
            )}

            {!installed ? (
              <p className="text-sm text-secondary">正在读取已安装插件…</p>
            ) : installed.installed.length === 0 ? (
              <p className="rounded-card border border-line px-4 py-6 text-center text-sm text-secondary">
                还没有安装任何插件。到「市场」里找一个安装，或到「设置 → 插件」补装插件市场。
              </p>
            ) : (
              <ul className="flex flex-col gap-2">
                {installed.installed.map((p) => {
                  const upd = updateMap.get(p.id);
                  return (
                    <li key={p.id} className="rounded-card border border-line bg-surface p-4">
                      <div className="flex items-start gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-medium text-primary">
                              {p.name || p.id}
                            </span>
                            <span className="font-mono text-[11px] text-tertiary">
                              v{p.version}
                            </span>
                            <span className="rounded-full border border-line px-1.5 py-0.5 text-[10px] text-secondary">
                              {sourceLabel(p.source)}
                            </span>
                            <span className="text-[11px] text-tertiary">
                              {formatBytes(p.size)}
                            </span>
                            {!p.enabled && (
                              <span className="rounded-full border border-warning/40 px-1.5 py-0.5 text-[10px] text-warning">
                                已禁用
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-xs text-secondary">
                            {p.description || "（无说明）"}
                          </p>
                          <p className="mt-1 break-all font-mono text-[11px] text-tertiary">
                            {p.path}
                          </p>
                          <p className="mt-1 text-[11px] text-secondary">
                            {modesLine(p.modes)} ·{" "}
                            {p.permissions.length > 0
                              ? permissionLines(p.permissions).join("；")
                              : "不申请额外权限"}
                          </p>
                          {p.entry && (
                            <p className="mt-0.5 text-[11px] text-tertiary">
                              入口渲染器：<span className="font-mono">{p.entry}</span>
                              {p.sidebar ? `（侧栏：${p.sidebar.label}）` : ""}
                            </p>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <Switch
                            checked={p.enabled}
                            disabled={busyId === p.id || batchBusy}
                            label={p.enabled ? `禁用 ${p.name}` : `启用 ${p.name}`}
                            onChange={() => void toggleEnabled(p.id, !p.enabled)}
                          />
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busyId === p.id || batchBusy}
                            onClick={() => void uninstall(p.id, p.name)}
                          >
                            <Trash2 size={13} aria-hidden />
                          </Button>
                        </div>
                      </div>

                      {upd && upd.error && (
                        <p className="mt-2 text-xs text-secondary">
                          更新检查：{upd.error}
                        </p>
                      )}
                      {upd && !upd.error && upd.updateAvailable && (
                        <div className="mt-3 rounded-md border border-brand/30 bg-brand/5 px-3 py-2">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="font-medium text-primary">
                              有新版本：v{upd.currentVersion} → v{upd.latestVersion}
                            </span>
                            <Button
                              size="sm"
                              variant="primary"
                              disabled={batchBusy || busyId === p.id}
                              onClick={() => void openInspect(p, true)}
                            >
                              {busyId === p.id && progress ? progress : "更新"}
                            </Button>
                          </div>
                          {upd.changelog && (
                            <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-secondary">
                              {upd.changelog}
                            </p>
                          )}
                        </div>
                      )}
                      {upd && !upd.error && !upd.updateAvailable && upd.latestVersion && (
                        <p className="mt-2 flex items-center gap-1 text-[11px] text-secondary">
                          <CheckCircle2 size={12} aria-hidden />
                          已是最新（v{upd.latestVersion}）
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {/* ─────────── 来源 ─────────── */}
        {tab === "sources" && (
          <div className="mt-4 flex flex-col gap-3">
            <p className="flex items-center gap-1 text-xs text-secondary">
              来源合并规则
              <HelpTip label="来源按顺序合并：官方源永远排第一且不可删除，自定义源追加在后；同一个插件 id 只保留最先出现的条目（官方优先），某个源失败不影响其它源。" />
            </p>

            <form onSubmit={submitSource} className="flex items-center gap-2">
              <Input
                mono
                aria-label="插件来源仓库地址"
                value={sourceUrl}
                onChange={(e) => setSourceUrl(e.target.value)}
                placeholder="github.com/owner/repo 或完整 raw 地址"
              />
              <Button
                type="submit"
                size="md"
                disabled={sourceBusy || !sourceUrl.trim()}
              >
                <Plus size={13} aria-hidden className="mr-1" />
                添加来源
              </Button>
            </form>
            {sourceError && (
              <p className="break-words text-xs text-danger" role="alert">
                {sourceError}
              </p>
            )}

            <ul className="flex flex-col gap-2">
              {sources.map((s) => (
                <li
                  key={s.id}
                  className="flex items-center gap-3 rounded-card border border-line bg-surface px-4 py-3"
                >
                  <GitBranch size={14} aria-hidden className="shrink-0 text-secondary" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm text-primary">{s.label}</span>
                      {s.official && (
                        <span className="rounded-full border border-brand/40 px-1.5 py-0.5 text-[10px] text-brand">
                          官方
                        </span>
                      )}
                    </div>
                    <p className="truncate font-mono text-[11px] text-tertiary" title={s.url}>
                      {s.repo}
                    </p>
                  </div>
                  {s.removable ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={sourceBusy}
                      aria-label={`移除来源 ${s.label}`}
                      onClick={() => void dropSource(s)}
                    >
                      <X size={13} aria-hidden />
                      移除
                    </Button>
                  ) : (
                    <span className="text-[11px] text-tertiary">不可移除</span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {detail && (
        <PluginDetailDialog
          inspection={detail}
          busy={installing}
          error={installError}
          onCancel={() => {
            if (installing) return;
            setDetail(null);
            setInstallError(null);
          }}
          onConfirm={() => void confirmInstall()}
        />
      )}

      {dialog}
    </div>
  );
}

/** 市场里的一张插件卡片。 */
function MarketCard({
  item,
  busy,
  progress,
  onAction,
  onUninstall,
}: {
  item: PluginMarketItem;
  busy: boolean;
  progress: string;
  onAction: () => void;
  onUninstall: () => void;
}) {
  const action = marketAction(item);
  return (
    <article className="flex flex-col gap-2 rounded-card border border-line bg-surface p-4">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-1.5">
          <h3 className="text-sm font-medium text-primary">{item.name || item.id}</h3>
          <span className="font-mono text-[11px] text-tertiary">v{item.version}</span>
          <span className="rounded-full border border-line px-1.5 py-0.5 text-[10px] text-secondary">
            {item.dev ? "本地开发" : item.providerLabel || "未知来源"}
          </span>
          {item.installed && (
            <span className="rounded-full border border-brand/40 px-1.5 py-0.5 text-[10px] text-brand">
              已安装 v{item.installedVersion}
            </span>
          )}
          {item.installed && marketHasUpdate(item) && (
            <span className="rounded-full border border-warning/40 px-1.5 py-0.5 text-[10px] text-warning">
              可更新
            </span>
          )}
          {item.installed && !item.installedEnabled && (
            <span className="rounded-full border border-line px-1.5 py-0.5 text-[10px] text-tertiary">
              已禁用
            </span>
          )}
        </div>
        <p className="mt-1 text-xs leading-relaxed text-secondary">
          {item.description || "（无说明）"}
        </p>
      </div>

      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-tertiary">
        <span>{modesLine(item.modes)}</span>
        <span>
          {item.dev
            ? "本地目录"
            : item.integrityVerified
              ? "已校验 sha256"
              : "缺少校验值"}
        </span>
        {item.repo && (
          <span className="min-w-0 truncate" title={item.repo}>
            {item.repo}
          </span>
        )}
      </div>

      <p className="text-[11px] text-secondary">
        权限：
        {item.permissions.length > 0
          ? item.permissions.join("、")
          : "不申请额外权限"}
      </p>

      {item.changelog && item.installed && (
        <p className="whitespace-pre-wrap text-[11px] leading-relaxed text-secondary">
          更新日志：{item.changelog}
        </p>
      )}

      <div className="mt-auto flex items-center gap-2 pt-1">
        {action !== "installed" && (
          <Button size="sm" variant="primary" disabled={busy} onClick={onAction}>
            {actionLabel(action)}
          </Button>
        )}
        {action === "installed" && (
          <span className="text-xs text-secondary">已是当前版本</span>
        )}
        {item.installed && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            aria-label={`卸载 ${item.name || item.id}`}
            onClick={onUninstall}
          >
            <Trash2 size={13} aria-hidden />
            卸载
          </Button>
        )}
        {progress && (
          <span className="min-w-0 truncate text-[11px] text-secondary" role="status">
            {progress}
          </span>
        )}
      </div>
    </article>
  );
}
