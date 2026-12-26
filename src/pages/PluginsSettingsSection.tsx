/**
 * 设置 → 插件（v0.10.0）。
 *
 * 这是「未安装插件市场时也要有入口」的落点：主包固定注册本分区，未安装
 * 插件市场时显示简介 + 一键安装；安装后提供打开市场 / 启停 / 卸载。
 * 只有 debug 构建才显示本地开发目录，release 不暴露开发机路径。
 */
import { useCallback, useEffect, useState } from "react";
import { ArrowUpRight, Puzzle, RefreshCw, Trash2 } from "lucide-react";
import SettingsCard from "../components/ui/SettingsCard";
import Button from "../components/ui/Button";
import Input from "../components/ui/Input";
import Switch from "../components/Switch";
import { useConfirm } from "../hooks/useConfirm";
import {
  MARKET_PLUGIN_ID,
  errorText,
  getPluginDevDir,
  installPlugin,
  listPlugins,
  reloadPlugins,
  setPluginDevDir,
  setPluginEnabled,
  uninstallPlugin,
  type PluginDevDirView,
  type PluginList,
} from "../lib/plugins";
import { refreshPlugins } from "../lib/pluginRegistry";
import { formatBytes, modesLine, permissionLines, sourceLabel } from "../lib/plugin";

interface Props {
  /** 打开插件页（App 切换视图）；未传时按钮隐藏 */
  onOpenPlugin?: (entry: string) => void;
}

export default function PluginsSettingsSection({ onOpenPlugin }: Props) {
  const [list, setList] = useState<PluginList | null>(null);
  const [devDir, setDevDir] = useState<PluginDevDirView | null>(null);
  const [devInput, setDevInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { confirm, dialog } = useConfirm();

  const reload = useCallback(async () => {
    try {
      const [next, dir] = await Promise.all([listPlugins(), getPluginDevDir()]);
      setList(next);
      setDevDir(dir);
      setDevInput((prev) => (prev === "" ? dir.path : prev));
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  /** 统一包一层：动作完成后刷新已启用插件注册表与列表。 */
  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      await refreshPlugins();
      await reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const market = list?.installed.find((p) => p.id === MARKET_PLUGIN_ID);

  return (
    <div className="flex flex-col gap-5">
      <SettingsCard
        title="插件市场"
        description="浏览、安装、启用与更新 Aura 插件。官方插件市场以独立插件分发，安装并启用后才会出现在侧栏。"
      >
        {error && (
          <div
            role="alert"
            className="mt-4 rounded-md border border-danger-border bg-danger-bg px-3 py-2 text-xs text-danger"
          >
            {error}
          </div>
        )}

        {!list ? (
          <p className="mt-4 text-sm text-secondary">正在读取插件状态…</p>
        ) : !market ? (
          <div className="mt-4 flex items-start gap-3 rounded-lg border border-subtle bg-surface p-4">
            <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-brand/10 text-brand">
              <Puzzle size={16} aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-primary">插件市场</div>
              <p className="mt-1 text-xs leading-relaxed text-secondary">
                官方插件，提供多源插件浏览、安装/卸载/启停、逐项更新与外部源管理。
                尚未安装。
              </p>
              <div className="mt-3">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void run(() => installPlugin(MARKET_PLUGIN_ID, false, false))
                  }
                >
                  {busy ? "正在安装…" : "安装插件市场"}
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <div className="mt-4 rounded-lg border border-subtle bg-surface p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-primary">
                {market.name}
              </span>
              <span className="rounded-sm border border-subtle px-1.5 py-0.5 font-mono text-[11px] text-secondary">
                v{market.version}
              </span>
              <span className="rounded-sm border border-subtle px-1.5 py-0.5 text-[11px] text-secondary">
                {sourceLabel(market.source)}
              </span>
              <span className="text-[11px] text-tertiary">
                {formatBytes(market.size)}
              </span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-secondary">
              {market.description}
            </p>
            <p className="mt-2 text-xs text-secondary">
              适用：{modesLine(market.modes)}　权限：
              {permissionLines(market.permissions).join("；")}
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {onOpenPlugin && (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy || !market.enabled}
                  onClick={() => onOpenPlugin(market.entry)}
                >
                  打开插件市场
                  <ArrowUpRight size={13} aria-hidden className="ml-1" />
                </Button>
              )}
              <label className="flex items-center gap-2 text-xs text-secondary">
                <Switch
                  checked={market.enabled}
                  disabled={busy}
                  label="启用插件市场"
                  onChange={() =>
                    void run(() => setPluginEnabled(market.id, !market.enabled))
                  }
                />
                {market.enabled ? "已启用" : "已禁用（入口已隐藏）"}
              </label>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void run(() => reloadPlugins())}
              >
                <RefreshCw size={13} aria-hidden className="mr-1" />
                重载
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={busy}
                onClick={async () => {
                  const ok = await confirm({
                    title: "卸载插件市场？",
                    message:
                      "卸载后侧栏入口与相关命令会立即消失，已保存的插件源设置保留。之后可在本页重新安装。",
                    confirmText: "卸载",
                    danger: true,
                  });
                  if (ok) await run(() => uninstallPlugin(market.id));
                }}
              >
                <Trash2 size={13} aria-hidden className="mr-1" />
                卸载
              </Button>
            </div>
          </div>
        )}
      </SettingsCard>

      {devDir?.devBuild && (
        <SettingsCard
          title="本地开发插件（仅开发构建）"
          description="直接扫描本地目录里的插件源码，不必每次打包 zip；正式构建会忽略这个目录。"
        >
          <div className="mt-4 flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <Input
                mono
                aria-label="本地插件目录"
                value={devInput}
                placeholder={devDir.defaultPath || "留空使用默认目录"}
                onChange={(e) => setDevInput(e.target.value)}
              />
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const res = await setPluginDevDir(devInput.trim());
                    setDevDir(res);
                    setDevInput(res.path);
                  })
                }
              >
                保存目录
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const res = await setPluginDevDir("");
                    setDevDir(res);
                    setDevInput(res.path);
                  })
                }
              >
                恢复默认
              </Button>
            </div>
            <p className="text-xs text-secondary">
              当前生效：{devDir.path || "（未找到默认目录）"}
            </p>

            {list && list.dev.length > 0 ? (
              <ul className="divide-y divide-subtle">
                {list.dev.map((d) => (
                  <li key={d.id} className="flex items-center gap-3 py-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 text-sm text-primary">
                        {d.name}
                        <span className="font-mono text-[11px] text-tertiary">
                          v{d.version}
                        </span>
                      </div>
                      <p className="truncate text-xs text-secondary">
                        {d.description || d.path}
                      </p>
                    </div>
                    {d.installed ? (
                      <span className="text-xs text-secondary">已登记</span>
                    ) : (
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() =>
                          void run(() => installPlugin(d.id, false, false))
                        }
                      >
                        登记启用
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-secondary">
                {devDir.path ? "该目录下没有可用的插件。" : "未配置开发目录。"}
              </p>
            )}
          </div>
        </SettingsCard>
      )}

      {dialog}
    </div>
  );
}
