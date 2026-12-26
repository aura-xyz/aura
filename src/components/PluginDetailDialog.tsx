/**
 * 插件安装前审查弹窗（v0.10.0）。
 *
 * 与技能的审查弹窗同一套语义：先让用户看见要装的东西（权限、来源、大小、
 * 静态审查结论），高危项不硬拦但按钮措辞改成「仍然安装」。
 */
import { FileWarning, ShieldAlert } from "lucide-react";
import type { PluginInspection } from "../lib/plugins";
import ConfirmDialog from "./ConfirmDialog";
import {
  auditCounts,
  auditHeadline,
  formatBytes,
  groupFindings,
  SEVERITY_LABEL,
} from "../lib/skill";
import { permissionLines } from "../lib/plugin";

interface Props {
  inspection: PluginInspection;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

const SEVERITY_CLASS: Record<string, string> = {
  high: "text-danger",
  medium: "text-primary",
  info: "text-secondary",
};

const SEVERITY_ROW: Record<string, string> = {
  high: "border-danger/30 bg-danger/5",
};

export default function PluginDetailDialog({
  inspection,
  busy,
  error,
  onCancel,
  onConfirm,
}: Props) {
  const counts = auditCounts(inspection.audit);
  const risky = counts.high > 0;
  const findings = groupFindings(inspection.audit.findings);
  const updating = inspection.alreadyInstalled;

  return (
    <ConfirmDialog
      title={`${updating ? "更新" : "安装"}「${inspection.name || inspection.id}」`}
      confirmText={busy ? "处理中…" : risky ? "仍然安装" : updating ? "更新" : "安装"}
      danger={risky}
      busy={busy}
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      <div className="flex flex-col gap-3">
        <p className="flex flex-wrap items-center gap-2 text-xs text-secondary">
          <span className="font-mono">{inspection.id}</span>
          {inspection.version && <span className="font-mono">v{inspection.version}</span>}
          {inspection.providerLabel && <span>来源：{inspection.providerLabel}</span>}
          <span>
            {inspection.packageFiles.length} 个文件 · {formatBytes(inspection.bytes)}
          </span>
        </p>

        <p className="rounded-card border border-line px-3 py-2 text-xs leading-relaxed text-secondary">
          {inspection.integrityNote}。安装前会对包内全部文本文件做静态审查。
        </p>

        {updating && inspection.installedVersion && (
          <p className="rounded-card border border-line px-3 py-2 text-xs text-secondary">
            已安装 v{inspection.installedVersion}，将更新到 v{inspection.version}。
            你自己加进插件目录的文件会保留，包内文件以新版本为准。
          </p>
        )}

        {inspection.changelog && (
          <div>
            <h4 className="text-xs font-medium">更新日志</h4>
            <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-secondary">
              {inspection.changelog}
            </p>
          </div>
        )}

        <h4 className="text-xs font-medium">申请的权限</h4>
        <ul className="flex flex-col gap-1">
          {permissionLines(inspection.permissions).map((line) => (
            <li key={line} className="text-xs leading-relaxed text-secondary">
              · {line}
            </li>
          ))}
        </ul>

        {(inspection.commands.length > 0 || inspection.sidebar) && (
          <div>
            <h4 className="text-xs font-medium">注册的入口</h4>
            <ul className="mt-1 flex flex-col gap-1">
              {inspection.sidebar && (
                <li className="text-xs leading-relaxed text-secondary">
                  · 侧栏入口：{inspection.sidebar.label}
                </li>
              )}
              {inspection.commands.map((c) => (
                <li key={c.id} className="text-xs leading-relaxed text-secondary">
                  · 命令面板：{c.label}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex items-center gap-2">
          {risky ? (
            <ShieldAlert size={14} className="shrink-0 text-danger" />
          ) : (
            <FileWarning size={14} className="shrink-0 text-secondary" />
          )}
          <h4 className="text-xs font-medium">静态审查</h4>
          <span className="text-xs text-secondary">{auditHeadline(counts)}</span>
        </div>

        {findings.length === 0 ? (
          <p className="mt-1.5 text-xs leading-relaxed text-secondary">
            已逐行检查 {inspection.audit.scanned_files} 个文本文件，
            没有命中危险命令、凭据读取或提示词注入。
          </p>
        ) : (
          <ul className="mt-1.5 flex flex-col gap-1.5">
            {findings.map((f, i) => (
              <li
                key={`${f.rule}-${f.file}-${f.line}-${i}`}
                className={`rounded-card border px-3 py-2 ${
                  SEVERITY_ROW[f.severity] ?? "border-line"
                }`}
              >
                <p className="flex flex-wrap items-baseline gap-2 text-xs">
                  <span
                    className={`font-medium ${SEVERITY_CLASS[f.severity] ?? "text-secondary"}`}
                  >
                    {SEVERITY_LABEL[f.severity]}
                  </span>
                  <span className="text-xs">{f.note}</span>
                  <span className="font-mono text-secondary">
                    {f.file}
                    {f.line > 0 ? `:${f.line}` : ""}
                  </span>
                </p>
                {f.excerpt && (
                  <p className="mt-1 break-all font-mono text-xs leading-relaxed text-secondary">
                    {f.excerpt}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}

        {error && <p className="mt-3 break-words text-xs text-danger">{error}</p>}
      </div>
    </ConfirmDialog>
  );
}
