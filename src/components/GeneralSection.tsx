/**
 * 通用设置区块（v0.8.0，从 SettingsPage 拆分）。
 *
 * 包含系统集成、路径白名单与全局规则。状态通过 props 传入，供 SettingsShell 调用。
 */
import { useEffect, useState } from "react";
import AllowlistSection from "./AllowlistSection";
import SystemSettingsSection from "./SystemSettingsSection";
import TerminalShellSetting from "./TerminalShellSetting";
import StartupSetting from "./StartupSetting";
import SettingsCard from "./ui/SettingsCard";
import Button from "./ui/Button";
import Input from "./ui/Input";
import { resetFrecency } from "../lib/frecency";
import { notify } from "../lib/notices";
import { getSkillMirror, setSkillMirror } from "../lib/api";

interface Props {
  rules: string;
  setRules: (rules: string) => void;
  saved: boolean;
  setSaved: (saved: boolean) => void;
  /** 重新打开首次运行向导（App 提供覆盖层入口） */
  onRerunOnboarding?: () => void;
  /** 重新查看界面引导 Spotlight（App 提供覆盖层入口） */
  onReplaySpotlight?: () => void;
}

export default function GeneralSection({
  rules,
  setRules,
  saved,
  setSaved,
  onRerunOnboarding,
  onReplaySpotlight,
}: Props) {
  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void setRules(rules);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1500);
    }
  }

  async function saveRules() {
    try {
      // eslint-disable-next-line @typescript-eslint/no-empty-function
    } catch {
      /* 保存失败保持页面状态 */
    }
  }

  return (
    <SettingsCard>
      <h2 className="text-base font-semibold text-primary">通用</h2>

      <div className="mt-4">
        <SystemSettingsSection />
      </div>

      <div className="mt-5 border-b border-subtle pb-5">
        <TerminalShellSetting />
      </div>

      <div className="mt-5 border-b border-subtle pb-5">
        <StartupSetting />
      </div>

      <div className="mt-5 border-b border-subtle pb-5">
        <AllowlistSection />
      </div>

      <div className="mt-5 flex items-center justify-between gap-3 border-b border-subtle pb-5">
        <div className="min-w-0">
          <p className="text-sm font-medium">最近使用</p>
          <p className="mt-0.5 text-xs text-secondary">
            命令面板与 /skill 列表按最近使用排序，最近用过的排前面
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            resetFrecency();
            notify("ok", "已清空最近使用");
          }}
          className="shrink-0"
        >
          重置
        </Button>
      </div>

      {onRerunOnboarding && (
        <div className="mt-5 flex items-center justify-between gap-3 border-b border-subtle pb-5">
          <div className="min-w-0">
            <p className="text-sm font-medium">首次运行向导</p>
            <p className="mt-0.5 text-xs text-secondary">
              重新打开引导：设置模式偏好、昵称与头像、模型、插件市场与外观
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={onRerunOnboarding}
            className="shrink-0"
          >
            重新运行
          </Button>
        </div>
      )}

      {onReplaySpotlight && (
        <div className="mt-5 flex items-center justify-between gap-3 border-b border-subtle pb-5">
          <div className="min-w-0">
            <p className="text-sm font-medium">界面引导</p>
            <p className="mt-0.5 text-xs text-secondary">
              重新播放主界面重点入口的轻量提示（模式切换、输入区、工作台、命令面板、设置）
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={onReplaySpotlight}
            className="shrink-0"
          >
            重新查看界面引导
          </Button>
        </div>
      )}

      <SkillMirrorSetting />

      <label htmlFor="global-rules" className="mt-5 block text-base font-medium text-primary">
        全局规则
      </label>
      <p className="mt-1 text-sm text-secondary">
        每次请求自动附加到系统提示词，例如：使用中文回复、代码及时提交
      </p>
      <textarea
        id="global-rules"
        value={rules}
        onChange={(e) => setRules(e.target.value)}
        onKeyDown={handleKeyDown}
        rows={6}
        placeholder="使用中文回复；代码及时提交…"
        className="mt-2 h-36 w-full resize-none rounded-lg border border-default bg-elevated px-3 py-2.5 text-sm leading-relaxed text-primary outline-none transition-colors placeholder:text-tertiary focus:border-primary-500/45 focus:ring-2 focus:ring-primary-500/[0.08]"
      />
      <div className="mt-4 flex justify-end">
        <Button
          variant="primary"
          size="sm"
          disabled={saved}
          onClick={() => {
            void saveRules();
            setSaved(true);
            window.setTimeout(() => setSaved(false), 1500);
          }}
        >
          {saved ? "已保存" : "保存"}
        </Button>
      </div>
    </SettingsCard>
  );
}

/**
 * 自定义技能源镜像。
 *
 * 只作用于「用户自己添加的 GitHub skill 源」的下载：官方源自带 7 家内置镜像，
 * 无需配置；这里留空即直连。镜像只服务 Aura 后端的请求，不接管用户本人的浏览。
 */
function SkillMirrorSetting() {
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    getSkillMirror()
      .then((v) => setValue(v))
      .catch(() => {});
  }, []);

  async function save() {
    const prefix = value.trim();
    setSaving(true);
    try {
      await setSkillMirror(prefix);
      notify("ok", prefix ? "已保存自定义镜像" : "已恢复直连");
    } catch (e) {
      notify("error", `保存失败：${String(e)}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mt-5 border-b border-subtle pb-5">
      <p className="text-base font-medium text-primary">自定义技能源镜像</p>
      <p className="mt-1 text-sm leading-relaxed text-secondary">
        仅加速「自定义 skill 源」的下载（例如 https://ghfast.top/）。官方源已内置多家镜像，无需填写；留空即直连。镜像只用于 Aura 自身的请求，不影响你浏览器的访问。
      </p>
      <div className="mt-2 flex items-center gap-2">
        <Input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="https://your-mirror.example/"
          spellCheck={false}
          mono
          className="min-w-0 flex-1"
        />
        <Button
          variant="primary"
          size="sm"
          onClick={() => void save()}
          disabled={saving}
          className="shrink-0"
        >
          {saving ? "保存中…" : "保存"}
        </Button>
      </div>
    </div>
  );
}
