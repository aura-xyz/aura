/**
 * 设置页（整页形态，v0.9.0 重新排版）。
 *
 * 页面整体限宽约 1024px 居中：标题区 + 两栏（左导航 208px / 右内容 760px）。
 * 分区由 settingsSections 注册表派生；每个子页自带统一卡片外壳。
 */
import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowLeft,
  Bell,
  Cpu,
  Info,
  Keyboard,
  Palette,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  type LucideIcon,
} from "lucide-react";
import type { useTheme } from "../hooks/useTheme";
import { getGlobalRules } from "../lib/api";
import { settingsSections } from "../lib/settingsSections";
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
import { useOverlay } from "../hooks/useOverlay";
import ModelSection from "../components/ModelSection";

/** 分区图标：与左栏导航同语言（14~16px 线性）。 */
const SECTION_ICONS: Record<string, LucideIcon> = {
  appearance: Palette,
  model: Cpu,
  shortcuts: Keyboard,
  general: SlidersHorizontal,
  notifications: Bell,
  security: ShieldCheck,
  update: RefreshCw,
  about: Info,
};

interface Props {
  onClose: () => void;
  theme: ReturnType<typeof useTheme>;
}

export default function SettingsPage({ onClose, theme }: Props) {
  // Esc 统一交给全局浮层栈：设置页下面可能还压着确认框，只关最上层
  useOverlay("settings", true, onClose);
  const [section, setSection] = useState<string>(
    () => settingsSections()[0]?.id ?? "appearance",
  );
  const [rules, setRules] = useState("");
  const [saved, setSaved] = useState(false);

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
              {settingsSections().map((s) => {
                const Icon = SECTION_ICONS[s.id];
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
              />
            )}
            {section === "notifications" && <NotificationSection />}
            {section === "security" && <SecuritySection />}
            {section === "update" && <UpdateSection />}
            {section === "about" && (
              <AboutSection onOpenUpdate={() => setSection("update")} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
