import { useCallback, useEffect, useMemo, useState } from "react";
import { Download, RefreshCw, ShieldQuestion } from "lucide-react";
import { save } from "@tauri-apps/plugin-dialog";
import {
  getApprovalPolicy,
  listSecurityEvents,
  securityExportEvents,
  setApprovalPolicy,
  type ApprovalPolicyId,
  type SecurityEvent,
} from "../lib/api";
import { notify } from "../lib/notices";
import Button from "./ui/Button";
import SettingsCard from "./ui/SettingsCard";
import HelpTip from "./ui/HelpTip";

/**
 * 设置 · 安全（v0.8.0 C43）。
 *
 * 两块内容：
 *
 * 1. **命令审批策略**——三档，写全局默认。会话里的审批卡还能「记住这条规则」，
 *    那是会话级的临时放宽，不动这里的全局设置。
 * 2. **最近的安全事件**——拦截、越权、模式拒绝、审批与高风险安装。
 *
 * 为什么把事件做成只读列表而不是可清除的日志：它是排查依据。用户看到
 * 「刚才那条命令为什么跑不了」时，答案在这里；能一键清空就等于把证据
 * 也一起删了。要带走就导出 CSV。
 */

const KIND_META: Record<string, { label: string; tone: string }> = {
  blocked_command: { label: "命令拦截", tone: "text-danger" },
  path_denied: { label: "路径越权", tone: "text-danger" },
  mode_denied: { label: "模式拦截", tone: "text-warning" },
  approval_denied: { label: "审批拒绝", tone: "text-warning" },
  approval_allowed: { label: "审批放行", tone: "text-success" },
  risky_install: { label: "高风险安装", tone: "text-warning" },
  mcp_call: { label: "MCP 调用", tone: "text-secondary" },
  mcp_trust_change: { label: "MCP 信任变更", tone: "text-warning" },
  mcp_resource: { label: "MCP 资源读取", tone: "text-secondary" },
  mcp_prompt: { label: "MCP 提示词展开", tone: "text-secondary" },
  mcp_oauth: { label: "MCP 授权", tone: "text-warning" },
  mcp_sampling: { label: "MCP 模型请求", tone: "text-warning" },
};

const POLICIES: Array<{ id: ApprovalPolicyId; label: string; hint: string }> = [
  {
    id: "strict",
    label: "每条命令都询问",
    hint: "最严格。适合把模型当成不可信来源时使用。",
  },
  {
    id: "dangerous",
    label: "仅危险命令询问（默认）",
    hint: "命中规则的可疑命令暂停等确认，明确破坏性的仍直接拒绝。",
  },
  {
    id: "auto",
    label: "不询问（敏感操作除外）",
    hint: "省事优先；但读写凭据（.ssh、.aws/credentials 等）与破坏性命令仍会拦。",
  },
];

function formatTime(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes(),
  )}:${pad(d.getSeconds())}`;
}

export default function SecuritySection() {
  const [events, setEvents] = useState<SecurityEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<string>("all");
  const [policy, setPolicy] = useState<ApprovalPolicyId>("dangerous");
  const [savingPolicy, setSavingPolicy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await listSecurityEvents(100);
      setEvents(rows);
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    // 空会话 id = 看全局默认（会话级覆盖只在具体会话里才有）
    void getApprovalPolicy("")
      .then((v) => setPolicy(v.policy))
      .catch(() => {});
  }, [load]);

  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of events) map.set(e.kind, (map.get(e.kind) ?? 0) + 1);
    return map;
  }, [events]);

  const visible = useMemo(
    () => (filter === "all" ? events : events.filter((e) => e.kind === filter)),
    [events, filter],
  );

  async function changePolicy(next: ApprovalPolicyId) {
    const prev = policy;
    setPolicy(next);
    setSavingPolicy(true);
    try {
      await setApprovalPolicy(next);
      notify("ok", "审批策略已更新");
    } catch (e) {
      setPolicy(prev);
      notify("error", `保存失败：${String(e)}`);
    } finally {
      setSavingPolicy(false);
    }
  }

  async function exportCsv() {
    try {
      const path = await save({
        defaultPath: "aura-security-events.csv",
        filters: [{ name: "CSV", extensions: ["csv"] }],
      });
      if (!path) return;
      const n = await securityExportEvents(path);
      notify("ok", `已导出 ${n} 条安全事件`);
    } catch (e) {
      notify("error", `导出失败：${String(e)}`);
    }
  }

  return (
    <SettingsCard>
      <div className="space-y-6">
      <h2 className="text-base font-semibold text-primary">安全</h2>
      <section>
        <div className="flex items-center gap-1.5">
          <h2 className="flex items-center gap-2 text-base font-semibold text-primary">
            <ShieldQuestion size={16} className="text-secondary" aria-hidden />
            命令审批策略
          </h2>
          <HelpTip label="模型执行命令前的确认方式。会话内点过「允许并记住」的规则不再重复询问。" />
        </div>

        <div className="mt-3 space-y-2">
          {POLICIES.map((p) => {
            const active = policy === p.id;
            return (
              <button
                key={p.id}
                type="button"
                disabled={savingPolicy}
                aria-pressed={active}
                onClick={() => void changePolicy(p.id)}
                className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors duration-150 disabled:opacity-60 ${
                  active
                    ? "border-primary-500 bg-primary-50"
                    : "border-subtle hover:bg-subtle/50"
                }`}
              >
                <span
                  aria-hidden
                  className={`mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                    active ? "border-primary-500" : "border-strong"
                  }`}
                >
                  {active && <span className="h-2 w-2 rounded-full bg-primary-500" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span
                    className={`block text-base font-medium ${
                      active ? "text-primary-500" : "text-primary"
                    }`}
                  >
                    {p.label}
                  </span>
                  <span className="mt-0.5 block text-sm leading-relaxed text-secondary">
                    {p.hint}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <section>
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-primary">最近的安全事件</h2>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void load()}
              aria-label="刷新安全事件"
              title="刷新"
              className="w-7 px-0"
            >
              <RefreshCw size={14} aria-hidden />
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void exportCsv()}>
              <Download size={14} aria-hidden />
              导出
            </Button>
          </div>
        </div>

        <div className="mt-2 flex flex-wrap gap-1">
          <FilterChip
            active={filter === "all"}
            onClick={() => setFilter("all")}
            label="全部"
            count={events.length}
          />
          {[...counts.entries()].map(([kind, n]) => (
            <FilterChip
              key={kind}
              active={filter === kind}
              onClick={() => setFilter(kind)}
              label={KIND_META[kind]?.label ?? kind}
              count={n}
            />
          ))}
        </div>

        {loading && <p className="mt-3 text-xs text-secondary">读取中…</p>}
        {error && (
          <p className="mt-3 text-xs text-danger">读取失败：{error}</p>
        )}
        {!loading && !error && visible.length === 0 && (
          <p className="mt-3 rounded-lg border border-dashed border-subtle px-3 py-8 text-center text-sm text-secondary">
            还没有安全事件。被拦下的命令、越权访问与审批记录会出现在这里。
          </p>
        )}

        {visible.length > 0 && (
          <ul className="mt-3 divide-y divide-subtle overflow-hidden rounded-lg border border-subtle">
            {visible.map((e) => (
              <li key={e.id} className="px-3 py-2.5">
                <div className="flex items-baseline gap-2">
                  <span
                    className={`shrink-0 text-xs font-medium ${
                      KIND_META[e.kind]?.tone ?? "text-secondary"
                    }`}
                  >
                    {KIND_META[e.kind]?.label ?? e.kind}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-secondary" title={e.subject}>
                    {e.subject}
                  </span>
                  <span className="shrink-0 font-mono text-xs text-secondary">
                    {formatTime(e.ts_ms)}
                  </span>
                </div>
                <div className="mt-0.5 flex items-baseline gap-2">
                  <span className="min-w-0 flex-1 text-sm text-primary">
                    {e.reason}
                  </span>
                  {e.rule_id && (
                    <span className="shrink-0 text-xs text-secondary">
                      {e.rule_id}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      </div>
    </SettingsCard>
  );
}

function FilterChip({
  active,
  onClick,
  label,
  count,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  count: number;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`rounded-full border px-2 py-0.5 text-xs transition-colors duration-150 ${
        active
          ? "border-primary-500/40 bg-primary-50 text-primary"
          : "border-subtle text-secondary hover:bg-subtle hover:text-primary"
      }`}
    >
      {label}
      <span className="ml-1 font-mono text-secondary">{count}</span>
    </button>
  );
}
