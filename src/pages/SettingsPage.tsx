/**
 * 设置页（整页形态，v0.9.0 重新排版）。
 *
 * 页面整体限宽约 1024px 居中：标题区 + 两栏（左导航 208px / 右内容 760px）。
 * 分区由 settingsSections 注册表派生；每个子页自带统一卡片外壳。
 */
import { useEffect, useMemo, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowLeft,
  Bell,
  Cpu,
  Info,
  Keyboard,
  Palette,
  Puzzle,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  type LucideIcon,
} from "lucide-react";
import type { useTheme } from "../hooks/useTheme";
import { getGlobalRules } from "../lib/api";
import { settingsSections } from "../lib/settingsSections";
import { usePluginRuntimes } from "../lib/pluginRegistry";
import type { PluginRuntime } from "../lib/plugins";
import { pluginIcon } from "../lib/pluginIcons";
import {
  SETTINGS_CONTENT_WIDTH,
  SETTINGS_NAV_WIDTH,
  SETTINGS_PAGE_WIDTH,
} from "../lib/layout";
import SidebarItem from "../components/ui/SidebarItem";
import AboutSection from "./AboutSection";
import AppearanceSection from "../components/AppearanceSection";
import GeneralSection from "../components/GeneralSection";
import SecuritySection from "../components/SecuritySection";
import NotificationSection from "../components/NotificationSection";
import ShortcutsSection from "../components/ShortcutsSection";
import UpdateSection from "../components/UpdateSection";
import PluginsSettingsSection from "./PluginsSettingsSection";
import PluginSettingPanel from "./PluginSettingPanel";
import { useOverlay } from "../hooks/useOverlay";
import ModelSection from "../components/ModelSection";
import type { AppMode } from "../lib/appMode";
import { pluginRuntimesForMode } from "../lib/plugin";

/** 分区图标：与左栏导航同语言（14~16px 线性）。 */
const SECTION_ICONS: Record<string, LucideIcon> = {
  appearance: Palette,
  model: Cpu,
  shortcuts: Keyboard,
  general: SlidersHorizontal,
  notifications: Bell,
  plugins: Puzzle,
  security: ShieldCheck,
  update: RefreshCw,
  about: Info,
};

/** 插件声明的设置分区在左栏的位置（固定排在核心分区之后）。 */
const PLUGIN_SECTION_ORDER = 60;

interface Props {
  onClose: () => void;
  theme: ReturnType<typeof useTheme>;
  /** 打开插件页（由 App 切视图）；未传时设置里的「打开插件市场」按钮隐藏 */
  onOpenPlugin?: (entry: string) => void;
  /** 重新运行首次运行向导（由 App 打开覆盖层） */
  onRerunOnboarding?: () => void;
  /** 重新查看界面引导 Spotlight（由 App 打开覆盖层） */
  onReplaySpotlight?: () => void;
  /** 当前应用模式：按插件声明 modes 过滤设置分区（如 Work-only 插件在 Code 隐藏） */
  appMode?: AppMode;
  /** 命令面板「打开某插件设置」时请求定位的分区 id */
  initialSection?: string | null;
}

export default function SettingsPage({
  onClose,
  theme,
  onOpenPlugin,
  onRerunOnboarding,
  onReplaySpotlight,
  appMode,
  initialSection,
}: Props) {
  // Esc 统一交给全局浮层栈：设置页下面可能还压着确认框，只关最上层
  useOverlay("settings", true, onClose);
  const [section, setSection] = useState<string>(
    () => settingsSections()[0]?.id ?? "appearance",
  );
  const [rules, setRules] = useState("");
  const [saved, setSaved] = useState(false);
  const runtimes = usePluginRuntimes();

  // 核心分区 + 插件声明的分区；同 id 冲突时以核心分区为准。
  type SectionEntry = {
    id: string;
    label: string;
    order: number;
    icon?: LucideIcon;
    plugin?: { runtime: PluginRuntime; settingId: string };
  };
  const sections = useMemo<SectionEntry[]>(() => {
    const core: SectionEntry[] = settingsSections().map((s) => ({
      ...s,
      icon: SECTION_ICONS[s.id],
    }));
    const coreIds = new Set(core.map((s) => s.id));
    const visibleRuntimes = appMode
      ? pluginRuntimesForMode(runtimes, appMode)
      : runtimes;
    const declared: SectionEntry[] = visibleRuntimes.flatMap((r) =>
      r.settings
        .map((s) => {
          const id = `plugin:${r.id}:${s.id}`;
          return {
            id,
            label: s.label || r.name,
            order: s.order ?? PLUGIN_SECTION_ORDER,
            icon: pluginIcon(s.icon ?? r.sidebar?.icon),
            plugin: { runtime: r, settingId: s.id },
          };
        })
        .filter((s) => !coreIds.has(s.id)),
    );
    return [...core, ...declared].sort((a, b) => a.order - b.order);
  }, [runtimes, appMode]);

  // 命令面板「打开插件设置」请求定位到对应分区（分区就绪后再切）
  useEffect(() => {
    if (!initialSection) return;
    if (sections.some((s) => s.id === initialSection)) {
      setSection(initialSection);
    }
  }, [initialSection, sections]);

  useEffect(() => {
    const un = listen<{
      provider: string;
      status: string;
      percent: number | null;
    }>("ollama_pull", () => {
      /* ModelSection 自行处理 ollama_pull，此处无需订阅 */
    });
    return () => {
      un.then((f) => f());
    };
  }, []);

  useEffect(() => {
    void getGlobalRules().then(setRules).catch(() => {});
  }, []);

  useEffect(() => {
    function onKey(e: globalThis.KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const activeDef = sections.find((s) => s.id === section);

  return (
    <div className="min-h-full bg-canvas">
      <div className={SETTINGS_PAGE_WIDTH}>
        <button
          type="button"
          onClick={onClose}
          className="flex items-center gap-2 text-sm text-secondary transition-colors hover:text-primary"
        >
          <ArrowLeft size={15} />
          返回对话
        </button>

        <h1 className="mt-2 text-xl font-bold leading-tight tracking-[-0.02em] text-primary">
          设置
        </h1>

        <div className="mt-6 flex gap-9">
          <nav aria-label="设置分区" className={SETTINGS_NAV_WIDTH}>
            <ul className="space-y-1">
              {sections.map((s) => {
                const Icon = s.icon ?? SECTION_ICONS[s.id];
                return (
                  <li key={s.id}>
                    <SidebarItem
                      active={section === s.id}
                      onClick={() => setSection(s.id)}
                      icon={
                        Icon ? (
                          <Icon size={15} />
                        ) : undefined
                      }
                      label={s.label}
                    />
                  </li>
                );
              })}
            </ul>
          </nav>

          <div className={SETTINGS_CONTENT_WIDTH}>
            {section === "appearance" && <AppearanceSection theme={theme} />}
            {section === "model" && <ModelSection />}
            {section === "shortcuts" && <ShortcutsSection />}
            {section === "general" && (
              <GeneralSection
                rules={rules}
                setRules={setRules}
                saved={saved}
                setSaved={setSaved}
                onRerunOnboarding={onRerunOnboarding}
                onReplaySpotlight={onReplaySpotlight}
              />
            )}
            {section === "notifications" && <NotificationSection />}
            {section === "plugins" && <PluginsSettingsSection onOpenPlugin={onOpenPlugin} />}
            {section === "security" && <SecuritySection />}
            {section === "update" && <UpdateSection />}
            {section === "about" && (
              <AboutSection onOpenUpdate={() => setSection("update")} />
            )}
            {activeDef?.plugin && (
              <PluginSettingPanel
                runtime={activeDef.plugin.runtime}
                settingId={activeDef.plugin.settingId}
                theme={theme}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
