/**
 * 插件声明的设置分区（v0.10.0）。
 *
 * `plugin.json` 的 `settings` 里声明了分区即可出现在设置左栏；本轮不做 JS 沙箱
 * 渲染，面板展示插件自身信息（版本、来源、权限、已注册命令与入口），
 * 让用户知道这个分区属于哪个插件、它申请了什么。
 */
import SettingsCard from "../components/ui/SettingsCard";
import { Puzzle } from "lucide-react";
import type { PluginRuntime } from "../lib/plugins";
import { permissionLines, sourceLabel } from "../lib/plugin";
import type { ThemeLike } from "../lib/pluginAppearance";
import PluginAppearancePanel from "../components/PluginAppearancePanel";
import PluginSettingsPanel from "../components/PluginSettingsPanel";

interface Props {
  runtime: PluginRuntime;
  settingId: string;
  /** 解析后的主题状态：通用外观面板选预设时需要读取 resolved / 切换主题 */
  theme: ThemeLike;
}

export default function PluginSettingPanel({ runtime, settingId, theme }: Props) {
  const setting = runtime.settings.find((s) => s.id === settingId);
  // 声明 appearance 面板的插件分区由宿主通用外观面板渲染（插件内容全在资源里）
  if (setting?.panel === "appearance" && runtime.appearanceConfig) {
    return (
      <PluginAppearancePanel runtime={runtime} settingId={settingId} theme={theme} />
    );
  }
  if (setting?.panel === "settings" && runtime.settingsSchemaConfig) {
    return <PluginSettingsPanel runtime={runtime} settingId={settingId} />;
  }
  return (
    <SettingsCard
      title={
        <span className="flex items-center gap-2">
          <Puzzle size={15} aria-hidden className="text-secondary" />
          {setting?.label || runtime.name}
        </span>
      }
      description={runtime.description || "该设置分区由插件声明。"}
    >
      <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
        <dt className="text-secondary">插件</dt>
        <dd className="text-primary">
          {runtime.name}
          <span className="ml-2 font-mono text-xs text-tertiary">{runtime.id}</span>
        </dd>
        <dt className="text-secondary">版本</dt>
        <dd className="font-mono text-xs text-primary">v{runtime.version}</dd>
        <dt className="text-secondary">来源</dt>
        <dd className="text-primary">{sourceLabel(runtime.source)}</dd>
        <dt className="text-secondary">权限</dt>
        <dd className="text-primary">
          {permissionLines(runtime.permissions).join("；")}
        </dd>
      </dl>
    </SettingsCard>
  );
}
