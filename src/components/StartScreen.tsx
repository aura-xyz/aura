import { useEffect, useState, type ReactNode } from "react";
import { History } from "lucide-react";
import type { AppMode } from "../lib/appMode";
import {
  WORK_EXAMPLE_CARDS,
  buildExampleCards,
  type ExampleCard,
} from "../lib/exampleCards";
import { listSkills } from "../lib/api";
import { CONTENT_WIDTH } from "../lib/layout";
import SkillCard from "./ui/SkillCard";
import HelpTip from "./ui/HelpTip";
import { useProfile } from "../lib/profile";

/**
 * 空状态首页（v0.9.0 改造，见《Aura Code 空状态主页改造设计文档》）。
 *
 * 内容列 760px 居中，纵向节奏固定：
 *   Logo →12→ 标题 →6→ 副标题 →28→ 复合输入体 →10→ 状态行 →16→ 继续上次 →20→ 技能网格
 *
 * 示例卡来自内置技能（`buildExampleCards`），3 列等宽网格，点一下把引导语交给上层。
 */
export default function StartScreen({
  children,
  onPick,
  recentSession,
  appMode = "code",
}: {
  /** 复合输入体（由外层传入，组件本身不管输入逻辑） */
  children: ReactNode;
  /** 点示例卡片：把引导语填进输入框 */
  onPick: (prompt: string) => void;
  /** 最近一条会话：给了就显示「继续上次」直达胶囊 */
  recentSession?: { title: string; onOpen: () => void };
  /** 应用模式（v0.9.0）：Work 用办公副标题与固定办公技能卡 */
  appMode?: AppMode;
}) {
  const isWork = appMode === "work";
  // 本地昵称：只做问候（不进任何请求/会话标题）
  const profile = useProfile();
  const [cards, setCards] = useState<ExampleCard[]>(() =>
    isWork ? WORK_EXAMPLE_CARDS : [],
  );

  useEffect(() => {
    if (isWork) {
      setCards(WORK_EXAMPLE_CARDS);
      return;
    }
    let cancelled = false;
    listSkills()
      .then((skills) => {
        if (!cancelled) setCards(buildExampleCards(skills, appMode));
      })
      .catch(() => {
        // 拿不到技能就只显示头部与输入区，不报错——开始界面不该有失败态
      });
    return () => {
      cancelled = true;
    };
  }, [isWork, appMode]);

  return (
    <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-6 pb-[6vh] pt-0">
      {/* 极淡品牌光晕：方向保留，透明度再降一档，只给纵深不染灰 */}
      <div className="aura-start-glow" aria-hidden />

      <div className={`relative flex ${CONTENT_WIDTH} flex-col items-center`}>
        <img
          src="/logo.png"
          alt="Aura"
          draggable={false}
          className={`h-10 w-10 select-none ${playLogoIntro() ? "aura-logo-in" : ""}`}
        />
        <div className="mt-3 flex items-center gap-1">
          <h2 className="text-xl font-bold tracking-[-0.02em] text-primary">
            Aura
          </h2>
          <HelpTip
            label={
              isWork
                ? "本地优先的桌面 AI 助理，帮你处理文档、表格与日常任务。"
                : "Minimal surface. Maximum logic."
            }
          />
        </div>
        <p className="mt-1.5 text-sm text-secondary">
          Hi，{profile.nickname}
        </p>

        {/* 复合输入体：紧跟在副标题下方 28px */}
        <div className="mt-7 w-full">{children}</div>

        {recentSession && (
          <button
            type="button"
            onClick={recentSession.onOpen}
            title={recentSession.title}
            className="mt-4 flex h-8 max-w-full items-center gap-2 rounded-full border border-subtle bg-elevated px-3 text-sm shadow-xs transition-colors duration-150 hover:border-default hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/30"
          >
            <History size={14} aria-hidden className="shrink-0 text-secondary" />
            <span className="shrink-0 font-medium text-secondary">继续上次</span>
            <span className="max-w-70 truncate font-medium text-primary">
              {recentSession.title}
            </span>
          </button>
        )}

        {/* 技能示例：3 列等宽网格，gap 12px */}
        {cards.length > 0 && (
          <div className="mt-5 grid w-full grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {cards.map((c) => (
              <SkillCard
                key={c.name}
                title={c.title}
                subtitle={c.subtitle}
                onClick={() => onPick(c.prompt)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * logo 入场只在本次应用会话里播一次。
 *
 * 开始界面每次新建对话都会重新挂载，动画跟着重播会显得拖沓；
 * 用模块级标记把「首次」限定在这一进程内，刷新页面自然重来。
 */
let logoIntroPlayed = false;
function playLogoIntro(): boolean {
  if (logoIntroPlayed) return false;
  logoIntroPlayed = true;
  return true;
}
