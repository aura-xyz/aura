import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowLeft,
  ChevronRight,
  CircleAlert,
  KeyRound,
  Pencil,
  Store,
  Plug,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import Switch from "../components/Switch";
import McpResourcePanel from "../components/McpResourcePanel";
import McpPromptPanel from "../components/McpPromptPanel";
import McpOAuthDialog from "../components/McpOAuthDialog";
import McpMarketDialog from "../components/McpMarketDialog";
import { useStore } from "../store";
import {
  MCP_STATUS_META,
  addServer,
  capabilityDomains,
  commandSummary,
  defaultPolicy,
  defaultRemote,
  getServerStatus,
  listServers,
  parseEnv,
  removeServer,
  rescanTools,
  setServerEnabled,
  testConnect,
  toLines,
  updateServer,
  type McpRemoteConfig,
  type McpServerInput,
  type McpServerPolicy,
  type McpServerView,
  type McpStatusView,
  type McpTestResult,
} from "../lib/mcp";

interface Props {
  onClose: () => void;
}

export default function McpPage({ onClose }: Props) {
  // M2-11：把当前会话 id 带进资源/提示词读取，让它们能进该会话的时间线
  const activeId = useStore().activeId;
  const [servers, setServers] = useState<McpServerView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [editing, setEditing] = useState<
    { mode: "add" } | { mode: "edit"; server: McpServerView } | null
  >(null);
  const [confirmDelete, setConfirmDelete] = useState<number | null>(null);
  // M3-08：远程授权与市场安装的浮层
  const [oauthServer, setOauthServer] = useState<McpServerView | null>(null);
  const [marketOpen, setMarketOpen] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setServers(await listServers());
      setError(null);
    } catch (e) {
      setError(typeof e === "string" ? e : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    // 连接状态 / 工具集变化由后端推送（未在 Tauri 环境下静默跳过）。
    let unStatus: (() => void) | undefined;
    let unTools: (() => void) | undefined;
    (async () => {
      try {
        unStatus = await listen("mcp:status", () => void refresh());
        unTools = await listen("mcp:tools", () => void refresh());
      } catch {
        /* 非 Tauri 环境（测试页）没有事件总线 */
      }
    })();
    return () => {
      unStatus?.();
      unTools?.();
    };
  }, [refresh]);

  async function toggle(server: McpServerView) {
    try {
      await setServerEnabled(server.id, !server.enabled);
      await refresh();
      if (detailId === server.id) setDetailId(server.id); // 触发抽屉自然重取
    } catch (e) {
      setError(typeof e === "string" ? e : String(e));
    }
  }

  async function doRemove(id: number) {
    try {
      await removeServer(id);
      setConfirmDelete(null);
      if (detailId === id) setDetailId(null);
      await refresh();
    } catch (e) {
      setError(typeof e === "string" ? e : String(e));
    }
  }

  return (
    <div className="mx-auto flex h-full w-full max-w-4xl flex-col px-6 py-6">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Plug size={16} className="shrink-0 text-secondary" />
            <h1 className="text-sm font-semibold">MCP</h1>
          </div>
          <p className="mt-1 text-xs text-secondary">
            连接外部服务器，让 Aura 用上文件、数据库、搜索等扩展能力。打开开关后工具才会生效。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setMarketOpen(true)}
            className="flex items-center gap-1 rounded-md border border-line px-2 py-1 text-xs text-secondary transition-colors hover:border-brand hover:text-brand"
          >
            <Store size={11} />
            服务器市场
          </button>
          <button
            type="button"
            onClick={() => setEditing({ mode: "add" })}
            className="flex items-center gap-1 rounded-md border border-line px-2 py-1 text-xs text-secondary transition-colors hover:border-brand hover:text-brand"
          >
            <Plus size={11} />
            添加服务器
          </button>
          <button
            type="button"
            onClick={onClose}
            className="flex items-center gap-1 rounded-md border border-line px-2.5 py-1 text-xs text-secondary transition-colors hover:border-brand hover:text-brand"
          >
            <ArrowLeft size={11} />
            返回对话
          </button>
        </div>
      </div>

      {error && (
        <div className="mt-4 flex items-start gap-2 rounded-card border border-danger/30 bg-danger/5 px-3 py-2 text-xs text-danger">
          <CircleAlert size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      <div className="mt-4 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
        {loading ? (
          <p className="py-10 text-center text-sm text-secondary">正在读取服务器…</p>
        ) : servers.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-card border border-dashed border-line py-12 text-center">
            <Server size={22} className="text-secondary" />
            <p className="text-sm text-secondary">还没有 MCP 服务器</p>
            <button
              type="button"
              onClick={() => setEditing({ mode: "add" })}
              className="mt-1 rounded-full border border-line px-3 py-1.5 text-xs transition-colors hover:border-brand hover:text-brand"
            >
              添加第一个
            </button>
          </div>
        ) : (
          servers.map((s) => {
            const meta = MCP_STATUS_META[s.status];
            return (
              <div
                key={s.id}
                className="flex items-center gap-3 rounded-card border border-line bg-surface px-3 py-2.5"
              >
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${meta.dot}`}
                  aria-hidden
                />
                <button
                  type="button"
                  onClick={() => setDetailId(s.id)}
                  className="min-w-0 flex-1 text-left"
                  title="查看详情"
                >
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-medium text-primary">
                      {s.name}
                    </span>
                    <span className={`shrink-0 text-xs ${meta.text}`}>
                      {meta.label}
                    </span>
                    {s.remote.server_url && (
                      <span className="shrink-0 rounded-full border border-line px-1.5 py-0.5 text-xs text-secondary">
                        远程
                      </span>
                    )}
                    {s.remote.auth_mode === "oauth" && (
                      <span
                        className={`shrink-0 text-xs ${
                          s.has_token ? "text-success" : "text-warning"
                        }`}
                      >
                        {s.has_token ? "已授权" : "待授权"}
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-secondary">
                    {s.enabled
                      ? `${s.tool_count} 个可用工具`
                      : "已停用，打开开关后可用"}
                    {s.policy.trust_level === "trusted"
                      ? " · 已信任（不再逐次确认）"
                      : ""}
                  </span>
                </button>
                {s.remote.auth_mode === "oauth" && (
                  <button
                    type="button"
                    onClick={() => setOauthServer(s)}
                    aria-label={`授权 ${s.name}`}
                    title="授权登录"
                    className="shrink-0 rounded-md p-1 text-secondary transition-colors hover:bg-bubble hover:text-brand"
                  >
                    <KeyRound size={13} />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setEditing({ mode: "edit", server: s })}
                  aria-label={`编辑 ${s.name}`}
                  title="编辑"
                  className="shrink-0 rounded-md p-1 text-secondary transition-colors hover:bg-bubble hover:text-primary"
                >
                  <Pencil size={13} />
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(s.id)}
                  aria-label={`删除 ${s.name}`}
                  title="删除"
                  className="shrink-0 rounded-md p-1 text-secondary transition-colors hover:bg-bubble hover:text-danger"
                >
                  <Trash2 size={13} />
                </button>
                <Switch
                  checked={s.enabled}
                  label={`启用 ${s.name}`}
                  onChange={() => void toggle(s)}
                />
                <button
                  type="button"
                  onClick={() => setDetailId(s.id)}
                  aria-label={`查看 ${s.name} 详情`}
                  title="查看详情"
                  className="shrink-0 rounded-md p-1 text-secondary transition-colors hover:bg-bubble hover:text-primary"
                >
                  <ChevronRight size={14} />
                </button>
              </div>
            );
          })
        )}
      </div>

      {detailId !== null && (
        <DetailDrawer
          id={detailId}
          sessionId={activeId}
          server={servers.find((s) => s.id === detailId)}
          onClose={() => setDetailId(null)}
          onChanged={() => void refresh()}
        />
      )}

      {oauthServer && (
        <McpOAuthDialog
          server={oauthServer}
          onClose={() => setOauthServer(null)}
          onDone={() => void refresh()}
        />
      )}

      {marketOpen && (
        <McpMarketDialog
          onClose={() => setMarketOpen(false)}
          onInstalled={() => void refresh()}
        />
      )}

      {confirmDelete !== null && (
        <ConfirmRemove
          name={servers.find((s) => s.id === confirmDelete)?.name ?? ""}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => void doRemove(confirmDelete)}
        />
      )}

      {editing && (
        <ServerForm
          initial={editing.mode === "edit" ? editing.server : undefined}
          onCancel={() => setEditing(null)}
          onSubmit={async (input) => {
            try {
              if (editing.mode === "edit") {
                await updateServer(editing.server.id, input);
              } else {
                await addServer(input);
              }
              setEditing(null);
              await refresh();
            } catch (e) {
              setError(typeof e === "string" ? e : String(e));
            }
          }}
        />
      )}
    </div>
  );
}

/** 详情抽屉：状态、stderr 尾部、工具清单（原始名 ↔ 对外名）、重扫/重连。 */
function DetailDrawer({
  id,
  sessionId,
  server,
  onClose,
  onChanged,
}: {
  id: number;
  sessionId: string;
  server?: McpServerView;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [detail, setDetail] = useState<McpStatusView | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // M2-10：后端按指数退避重连时给一条可见反馈，别让用户只看到「连不上」
  const [reconnectAttempt, setReconnectAttempt] = useState<number | null>(null);

  useEffect(() => {
    let unRetry: (() => void) | undefined;
    let unDone: (() => void) | undefined;
    let disposed = false;
    void listen<{ serverId: number; attempt: number }>("mcp:reconnect", (e) => {
      if (e.payload.serverId === id) setReconnectAttempt(e.payload.attempt);
    }).then((f) => {
      if (disposed) f();
      else unRetry = f;
    });
    void listen<{ serverId: number }>("mcp:reconnected", (e) => {
      if (e.payload.serverId === id) setReconnectAttempt(null);
    }).then((f) => {
      if (disposed) f();
      else unDone = f;
    });
    return () => {
      disposed = true;
      unRetry?.();
      unDone?.();
    };
  }, [id]);

  const load = useCallback(async () => {
    try {
      setDetail(await getServerStatus(id));
      setErr(null);
    } catch (e) {
      setErr(typeof e === "string" ? e : String(e));
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function rescan() {
    setBusy(true);
    try {
      await rescanTools(id);
      await load();
      onChanged();
    } catch (e) {
      setErr(typeof e === "string" ? e : String(e));
    } finally {
      setBusy(false);
    }
  }

  const meta = detail ? MCP_STATUS_META[detail.status] : null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/30" onClick={onClose}>
      <div
        className="flex h-full w-full max-w-md flex-col border-l border-line bg-surface shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-line px-4 py-3">
          {meta && <span className={`h-2 w-2 shrink-0 rounded-full ${meta.dot}`} aria-hidden />}
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">
            {server?.name ?? "服务器"}
          </h2>
          {meta && <span className={`shrink-0 text-xs ${meta.text}`}>{meta.label}</span>}
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭详情"
            className="shrink-0 rounded-md p-1 text-secondary transition-colors hover:bg-bubble hover:text-primary"
          >
            <X size={14} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {err && (
            <p className="mb-3 flex items-start gap-2 text-xs text-danger">
              <CircleAlert size={12} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">{err}</span>
            </p>
          )}

          {detail?.reason && (
            <p className="mb-3 rounded-tag border border-danger/30 bg-danger/5 px-2 py-1.5 text-xs text-danger">
              {detail.reason}
            </p>
          )}
          {reconnectAttempt !== null && (
            <p
              role="status"
              className="mb-3 rounded-tag border border-warning/40 bg-warning/10 px-2 py-1.5 text-xs text-warning"
            >
              连接中断，正在自动重连（第 {reconnectAttempt} / 5 次）…
            </p>
          )}

          <section>
            <div className="flex items-baseline justify-between">
              <h3 className="eyebrow">可用工具</h3>
              <span className="text-xs text-secondary">
                {detail ? `${detail.tool_count} 个` : "—"}
              </span>
            </div>
            {!detail || detail.tools.length === 0 ? (
              <p className="mt-2 text-xs text-secondary">
                暂无工具（未连接或服务器未提供）。
              </p>
            ) : (
              <ul className="mt-2 flex flex-col gap-1.5">
                {detail.tools.map((t) => (
                  <li
                    key={t.name}
                    className="rounded-tag border border-line bg-surface px-2 py-1.5"
                  >
                    <div className="flex items-center gap-1.5">
                      <Wrench size={12} className="shrink-0 text-secondary" aria-hidden />
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-primary">
                        {t.external_name}
                      </span>
                      {t.external_name !== t.name && (
                        <span className="shrink-0 rounded-full border border-warning/40 px-1.5 py-0.5 text-xs text-warning">
                          原名 {t.name}
                        </span>
                      )}
                      {t.annotations && (
                        <span
                          className="shrink-0 rounded-full border border-line px-1.5 py-0.5 text-xs text-secondary"
                          title={`${t.annotations}（服务器自报，不作为放行依据）`}
                        >
                          注解
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 truncate text-xs text-secondary">{t.description}</p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <McpResourcePanel
            serverId={id}
            sessionId={sessionId}
            supported={detail?.capabilities.resources ?? false}
          />
          <McpPromptPanel
            serverId={id}
            sessionId={sessionId}
            supported={detail?.capabilities.prompts ?? false}
          />

          <details className="mt-5 rounded-tag border border-line px-3 py-2">
            <summary className="cursor-pointer text-xs font-medium text-primary">
              高级信息（连接与诊断）
            </summary>
            <div className="mt-3 flex flex-col gap-4">
              <section>
                <h3 className="eyebrow">启动命令</h3>
                <p className="mt-1.5 break-all rounded-tag bg-surface-sunken px-2 py-1.5 font-mono text-xs text-primary">
                  {server ? commandSummary(server) || "—" : "—"}
                </p>
              </section>

              {detail && (
                <section>
                  <h3 className="eyebrow">协议与能力</h3>
                  <p className="mt-1.5 break-all text-xs text-secondary">
                    {detail.capabilities.protocol_version || "服务器未返回协议版本"}
                    {detail.capabilities.server_name &&
                      ` · ${detail.capabilities.server_name}`}
                    {detail.capabilities.server_version &&
                      ` ${detail.capabilities.server_version}`}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {capabilityDomains(detail.capabilities).map((d) => (
                      <span
                        key={d.label}
                        className={`rounded-full border px-2 py-0.5 font-mono text-xs ${
                          d.on
                            ? "border-brand/40 text-brand"
                            : "border-line text-secondary opacity-60"
                        }`}
                      >
                        {d.label}
                        {d.on ? "" : "（未声明）"}
                      </span>
                    ))}
                  </div>
                  {detail.capabilities.resources_subscribe && (
                    <p className="mt-1.5 text-xs text-secondary">
                      服务器声明支持资源订阅更新
                    </p>
                  )}
                </section>
              )}

              {detail && detail.stderr.length > 0 && (
                <section>
                  <h3 className="eyebrow">错误日志（最近）</h3>
                  <pre className="scrollbar-thin mt-2 max-h-48 overflow-auto rounded-tag bg-surface-sunken px-2 py-1.5 font-mono text-xs leading-relaxed text-secondary">
                    {detail.stderr.join("\n")}
                  </pre>
                </section>
              )}
            </div>
          </details>
        </div>

        <div className="flex items-center justify-between border-t border-line px-4 py-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => void rescan()}
            className="flex items-center gap-1 rounded-full border border-line px-2.5 py-1 text-xs text-secondary transition-colors hover:border-brand hover:text-brand disabled:opacity-40"
          >
            <RefreshCw size={11} />
            重扫工具
          </button>
          <span className="text-xs text-secondary">工具仅在执行任务时可用</span>
        </div>
      </div>
    </div>
  );
}

/** 删除二次确认。 */
function ConfirmRemove({
  name,
  onCancel,
  onConfirm,
}: {
  name: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6" onClick={onCancel}>
      <div
        className="w-full max-w-sm rounded-card border border-line bg-surface p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-sm font-semibold">删除服务器「{name}」？</h2>
        <p className="mt-2 text-xs leading-relaxed text-secondary">
          该服务器的工具会立即从模型中下线，此操作不可恢复。
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-full border border-line px-3 py-1.5 text-xs transition-colors hover:border-brand"
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="rounded-full bg-danger px-3 py-1.5 text-xs text-white transition-colors hover:opacity-90"
          >
            删除
          </button>
        </div>
      </div>
    </div>
  );
}

/** 新增 / 编辑表单：常用项前置，高级配置折叠；含「试连」与信任二次确认。 */
function ServerForm({
  initial,
  onCancel,
  onSubmit,
}: {
  initial?: McpServerView;
  onCancel: () => void;
  onSubmit: (input: McpServerInput) => void | Promise<void>;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [connection, setConnection] = useState<"local" | "remote">(
    initial?.remote.server_url ? "remote" : "local",
  );
  const [command, setCommand] = useState(initial?.command ?? "");
  const [argsText, setArgsText] = useState((initial?.args ?? []).join("\n"));
  const [envText, setEnvText] = useState("");
  const [workspacesText, setWorkspacesText] = useState(
    (initial?.workspaces ?? []).join("\n"),
  );
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<McpTestResult | null>(null);
  const [busy, setBusy] = useState(false);
  // v0.8.1 M2-08：信任分级与连接策略
  const [policy, setPolicy] = useState<McpServerPolicy>(
    initial?.policy ?? defaultPolicy(),
  );
  // M3-02：远程服务器配置；选本地时不会提交
  const [remote, setRemote] = useState<McpRemoteConfig>(
    initial?.remote ?? defaultRemote(),
  );
  const [confirmTrust, setConfirmTrust] = useState(false);

  const build = (): McpServerInput => ({
    name: name.trim(),
    command: connection === "local" ? command.trim() : "",
    args: toLines(argsText),
    env: parseEnv(envText),
    workspaces: toLines(workspacesText),
    policy,
    remote: connection === "remote" ? remote : defaultRemote(),
  });

  const valid =
    name.trim().length > 0 &&
    (connection === "remote"
      ? remote.server_url.trim().length > 0
      : command.trim().length > 0);

  async function runTest() {
    if (!valid || connection !== "local") return;
    setTesting(true);
    setTest(null);
    try {
      setTest(await testConnect(build()));
    } catch (e) {
      setTest({
        ok: false,
        tool_count: 0,
        error: typeof e === "string" ? e : String(e),
        stderr: [],
      });
    } finally {
      setTesting(false);
    }
  }

  async function doSubmit() {
    setBusy(true);
    try {
      await onSubmit(build());
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!valid) return;
    // 放宽信任是本机唯一能让 MCP 工具脱离最高审批档的动作，必须二次确认。
    if (
      policy.trust_level === "trusted" &&
      initial?.policy.trust_level !== "trusted"
    ) {
      setConfirmTrust(true);
      return;
    }
    await doSubmit();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6" onClick={onCancel}>
      <div
        className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-card border border-line bg-surface shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-line px-5 py-3">
          <h2 className="text-sm font-semibold">
            {initial ? "编辑 MCP 服务器" : "添加 MCP 服务器"}
          </h2>
          <button
            type="button"
            onClick={onCancel}
            aria-label="关闭"
            className="rounded-md p-1 text-secondary transition-colors hover:bg-bubble hover:text-primary"
          >
            <X size={14} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs text-secondary">名称</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如 filesystem"
                spellCheck={false}
                className="rounded-tag border border-line bg-surface px-2 py-1.5 text-sm outline-none placeholder:text-secondary focus:border-primary-500/45"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-xs text-secondary">连接方式</span>
              <select
                value={connection}
                onChange={(e) =>
                  setConnection(e.target.value === "remote" ? "remote" : "local")
                }
                aria-label="连接方式"
                className="rounded-tag border border-line bg-surface px-2 py-1.5 text-sm text-primary outline-none focus:border-primary-500/45"
              >
                <option value="local">本地工具（在本机启动）</option>
                <option value="remote">远程服务（通过网址连接）</option>
              </select>
            </label>

            {connection === "local" ? (
              <label className="flex flex-col gap-1">
                <span className="text-xs text-secondary">启动命令</span>
                <input
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder="例如 npx"
                  spellCheck={false}
                  className="rounded-tag border border-line bg-surface px-2 py-1.5 font-mono text-sm outline-none placeholder:text-secondary focus:border-primary-500/45"
                />
              </label>
            ) : (
              <label className="flex flex-col gap-1">
                <span className="text-xs text-secondary">服务器地址</span>
                <input
                  value={remote.server_url}
                  onChange={(e) =>
                    setRemote((r) => ({ ...r, server_url: e.target.value }))
                  }
                  placeholder="https://mcp.example.com/mcp"
                  aria-label="服务器地址"
                  className="rounded-tag border border-line bg-surface px-2 py-1.5 font-mono text-sm text-primary outline-none focus:border-primary-500/45"
                />
              </label>
            )}

            <details className="rounded-tag border border-line px-2.5 py-2">
              <summary className="cursor-pointer text-xs font-medium text-primary">
                高级设置
              </summary>
              <div className="mt-3 flex flex-col gap-3">
                {connection === "local" ? (
                  <>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-secondary">参数（每行一个）</span>
                      <textarea
                        value={argsText}
                        onChange={(e) => setArgsText(e.target.value)}
                        rows={3}
                        placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/work"}
                        spellCheck={false}
                        className="resize-none rounded-tag border border-line bg-surface px-2 py-1.5 font-mono text-sm outline-none placeholder:text-secondary focus:border-primary-500/45"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-secondary">
                        环境变量（每行 KEY=VALUE，加密存储{initial ? "；留空保留原值" : ""}）
                      </span>
                      <textarea
                        value={envText}
                        onChange={(e) => setEnvText(e.target.value)}
                        rows={2}
                        placeholder={"GITHUB_TOKEN=ghp_…"}
                        spellCheck={false}
                        className="resize-none rounded-tag border border-line bg-surface px-2 py-1.5 font-mono text-sm outline-none placeholder:text-secondary focus:border-primary-500/45"
                      />
                    </label>
                  </>
                ) : (
                  <div className="grid grid-cols-2 gap-2">
                    <label className="block">
                      <span className="text-xs text-secondary">认证方式</span>
                      <select
                        value={remote.auth_mode}
                        onChange={(e) =>
                          setRemote((r) => ({ ...r, auth_mode: e.target.value }))
                        }
                        aria-label="认证方式"
                        className="mt-1 w-full rounded-tag border border-line bg-surface px-2 py-1.5 text-xs text-primary outline-none focus:border-primary-500/45"
                      >
                        <option value="none">无需登录</option>
                        <option value="oauth">OAuth 登录</option>
                      </select>
                    </label>
                    <label className="block">
                      <span className="text-xs text-secondary">OAuth Client ID</span>
                      <input
                        value={remote.oauth_client_id}
                        onChange={(e) =>
                          setRemote((r) => ({
                            ...r,
                            oauth_client_id: e.target.value,
                          }))
                        }
                        aria-label="OAuth Client ID"
                        className="mt-1 w-full rounded-tag border border-line bg-surface px-2 py-1.5 text-xs text-primary outline-none focus:border-primary-500/45"
                      />
                    </label>
                  </div>
                )}

                {connection === "local" && (
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-secondary">
                      可见工作区（每行一个路径；留空 = 全部工作区）
                    </span>
                    <textarea
                      value={workspacesText}
                      onChange={(e) => setWorkspacesText(e.target.value)}
                      rows={2}
                      placeholder={"E:/aura"}
                      spellCheck={false}
                      className="resize-none rounded-tag border border-line bg-surface px-2 py-1.5 font-mono text-sm outline-none placeholder:text-secondary focus:border-primary-500/45"
                    />
                  </label>
                )}

                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-secondary">断线后自动重连</span>
                  <Switch
                    checked={policy.auto_reconnect}
                    label="断线后自动重连"
                    onChange={() =>
                      setPolicy((p) => ({ ...p, auto_reconnect: !p.auto_reconnect }))
                    }
                  />
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-secondary">允许并发调用</span>
                  <Switch
                    checked={policy.concurrent}
                    label="允许并发调用"
                    onChange={() =>
                      setPolicy((p) => ({ ...p, concurrent: !p.concurrent }))
                    }
                  />
                </div>
                <label className="flex items-center justify-between gap-2">
                  <span className="text-xs text-secondary">工具数上限（1–500）</span>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    value={policy.tool_limit}
                    onChange={(e) =>
                      setPolicy((p) => ({
                        ...p,
                        tool_limit: Math.min(
                          500,
                          Math.max(1, Number(e.target.value) || 1),
                        ),
                      }))
                    }
                    aria-label="工具数上限"
                    className="w-20 rounded-tag border border-line bg-surface px-2 py-1 text-xs text-primary outline-none focus:border-primary-500/45"
                  />
                </label>

                <div>
                  <span className="text-xs text-secondary">JSON 预览</span>
                  <pre className="scrollbar-thin mt-1 max-h-32 overflow-auto rounded-tag border border-line bg-surface-sunken px-2 py-1.5 font-mono text-xs leading-relaxed text-primary">
                    {JSON.stringify(build(), null, 2)}
                  </pre>
                </div>
              </div>
            </details>

            <div className="rounded-tag border border-line p-2.5">
              <span className="text-xs font-medium text-primary">权限与安全</span>
              <label className="mt-2 flex items-center justify-between gap-2">
                <span className="text-xs text-secondary">信任等级</span>
                <select
                  value={policy.trust_level}
                  onChange={(e) =>
                    setPolicy((p) => ({ ...p, trust_level: e.target.value }))
                  }
                  aria-label="信任等级"
                  className="rounded-tag border border-line bg-surface px-2 py-1 text-xs text-primary outline-none focus:border-primary-500/45"
                >
                  <option value="strict">严格（默认）</option>
                  <option value="trusted">已信任</option>
                </select>
              </label>
              <p className="mt-1.5 text-xs leading-relaxed text-secondary">
                严格：每次使用工具前都会先征求确认。已信任：对话中可直接使用工具，但危险操作仍会被拦截；
                变更会记入安全记录。
              </p>
            </div>

            {test && (
              <p
                className={`flex items-start gap-2 text-xs ${
                  test.ok ? "text-success" : "text-danger"
                }`}
              >
                <CircleAlert size={12} className="mt-0.5 shrink-0" />
                <span className="min-w-0 break-words">
                  {test.ok
                    ? `连接成功，发现 ${test.tool_count} 个工具`
                    : `连接失败：${test.error ?? "未知错误"}`}
                </span>
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-line px-5 py-3">
          <button
            type="button"
            disabled={!valid || testing || connection === "remote"}
            onClick={() => void runTest()}
            title={connection === "remote" ? "远程服务请保存后查看连接状态" : "测试连接"}
            className="flex items-center gap-1 rounded-full border border-line px-2.5 py-1.5 text-xs text-secondary transition-colors hover:border-brand hover:text-brand disabled:opacity-40"
          >
            <Plug size={11} />
            {testing ? "测试中…" : "试连"}
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="rounded-full border border-line px-3 py-1.5 text-xs transition-colors hover:border-brand"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!valid || busy}
              onClick={() => void save()}
              className="rounded-full bg-brand px-3 py-1.5 text-xs text-white transition-colors enabled:hover:bg-brand-strong disabled:opacity-30"
            >
              {initial ? "保存" : "添加"}
            </button>
          </div>
        </div>

        {confirmTrust && (
          <div
            data-testid="mcp-trust-confirm"
            className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-6"
            onClick={() => setConfirmTrust(false)}
          >
            <div
              role="alertdialog"
              aria-modal="true"
              aria-label="确认放宽信任等级"
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm rounded-card border border-line bg-surface p-5 shadow-xl"
            >
              <h3 className="text-sm font-semibold text-primary">
                放宽为「已信任」？
              </h3>
              <p className="mt-2 text-xs leading-relaxed text-secondary">
                此后这台服务器的工具可在对话/计划模式使用，且不再逐次弹出审批。
                安全规则硬拒与工作区限定仍然生效。此变更会记入安全事件，并需要重连后生效。
              </p>
              <div className="mt-4 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmTrust(false)}
                  className="rounded-full border border-line px-3 py-1.5 text-xs text-secondary hover:text-primary"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmTrust(false);
                    void doSubmit();
                  }}
                  className="rounded-full bg-danger px-3 py-1.5 text-xs text-white hover:opacity-90"
                >
                  仍然放宽
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
