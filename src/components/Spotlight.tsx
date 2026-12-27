/**
 * 轻量多步界面引导（Spotlight，v0.10.0 第 8 批）。
 *
 * 应用内轻遮罩 + 高亮目标：用目标外扩 6px 的边框 + 巨大 box-shadow 做「挖空」
 * 效果，右侧/下方跟一张紧凑气泡卡片（320px）。步骤靠 `data-spotlight` 属性
 * 定位；目标缺失或折叠态（矩形为 0 / 完全在视口外）自动跳过，不自动展开
 * 侧栏或右侧工作台。跳过 / Esc / 完成 / 关闭都写 `spotlight_completed`。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, X } from "lucide-react";
import Button from "./ui/Button";
import { useOverlay } from "../hooks/useOverlay";
import {
  SPOTLIGHT_CARD_WIDTH,
  SPOTLIGHT_MARGIN,
  SPOTLIGHT_STEPS,
  availableSteps,
  findSpotlightTarget,
  markSpotlightCompleted,
  placeCard,
  visibleRect,
  type Box,
  type CardPlacement,
  type SpotlightStepDef,
} from "../lib/spotlight";

interface Props {
  onClose: () => void;
}

interface Layout {
  rect: Box;
  card: CardPlacement;
}

const HIGHLIGHT_PAD = 6;

export default function Spotlight({ onClose }: Props) {
  const [steps, setSteps] = useState<SpotlightStepDef[]>(() => availableSteps(document));
  const [idx, setIdx] = useState(0);
  const stepsRef = useRef(steps);
  stepsRef.current = steps;
  const [layout, setLayout] = useState<Layout | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const finishingRef = useRef(false);
  const step = steps[idx];

  const finish = useCallback(() => {
    if (finishingRef.current) return;
    finishingRef.current = true;
    void markSpotlightCompleted(true);
    onClose();
  }, [onClose]);

  // Esc 走全局浮层栈：只关最上层
  useOverlay("spotlight", true, finish);

  // 一个可用目标都没有：不阻塞，直接记完成并关闭
  useEffect(() => {
    if (steps.length === 0) finish();
  }, [steps.length, finish]);

  useLayoutEffect(() => {
    if (!step) return;
    const targetName = step.target;
    const stepId = step.id;
    const preferred = step.preferred;
    let lastKey = "";
    let lastLayout: Layout | null = null;

    function apply(next: Layout | null) {
      lastLayout = next;
      setLayout((prev) => {
        if (prev === next) return prev;
        return next;
      });
    }

    function measure() {
      // 每次都用实时可见目标刷新步骤表：别的目标消失/出现也要同步序号
      const list = availableSteps(document);
      if (list.length === 0) {
        finish();
        return;
      }
      const same = list.findIndex((s) => s.id === stepId);
      if (same < 0) {
        // 当前目标没了（折叠 / 隐藏 / 换页）：保持顺序找其后第一个可用步骤，
        // 不死守旧下标；当前目标还在时只同步列表与序号，不跳步。
        const curOrder = SPOTLIGHT_STEPS.findIndex((s) => s.id === stepId);
        let next = list.findIndex(
          (s) => SPOTLIGHT_STEPS.findIndex((x) => x.id === s.id) > curOrder,
        );
        if (next < 0) next = list.length - 1;
        setLayout(null);
        stepsRef.current = list;
        setSteps(list);
        setIdx(next);
        return;
      }
      const idsKey = list.map((s) => s.id).join(",");
      if (idsKey !== stepsRef.current.map((s) => s.id).join(",")) {
        stepsRef.current = list;
        setSteps(list);
        setIdx(same);
      }
      const rect = visibleRect(findSpotlightTarget(document, targetName));
      if (!rect) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const measuredW = cardRef.current?.offsetWidth || SPOTLIGHT_CARD_WIDTH;
      const width = Math.min(
        measuredW,
        Math.max(0, vw - SPOTLIGHT_MARGIN * 2),
      );
      const height = cardRef.current?.offsetHeight || 180;
      const card = placeCard(
        rect,
        { width, height },
        { width: vw, height: vh },
        preferred,
      );
      const key = [
        rect.left,
        rect.top,
        rect.width,
        rect.height,
        card.left,
        card.top,
        card.placement,
        width,
        height,
      ].join(",");
      if (key === lastKey) return;
      lastKey = key;
      const next = { rect, card };
      if (
        lastLayout &&
        lastLayout.rect.left === next.rect.left &&
        lastLayout.rect.top === next.rect.top &&
        lastLayout.rect.width === next.rect.width &&
        lastLayout.rect.height === next.rect.height &&
        lastLayout.card.left === next.card.left &&
        lastLayout.card.top === next.card.top
      ) {
        return;
      }
      apply(next);
    }

    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    // 实时跟随：内层滚动、布局变化（输入框长高、面板展开）不会触发 resize，
    // 滚动事件也可能被局部容器吞掉；逐帧以实时 getBoundingClientRect 校正。
    let raf = 0;
    const canRaf = typeof window.requestAnimationFrame === "function";
    if (canRaf) {
      const tick = () => {
        measure();
        raf = window.requestAnimationFrame(tick);
      };
      raf = window.requestAnimationFrame(tick);
    }
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      if (canRaf) window.cancelAnimationFrame(raf);
    };
  }, [step, finish]);

  function goPrev() {
    if (idx <= 0) return;
    setLayout(null);
    setIdx((i) => Math.max(0, i - 1));
  }

  function goNext() {
    if (idx >= steps.length - 1) {
      finish();
      return;
    }
    setLayout(null);
    setIdx((i) => Math.min(steps.length - 1, i + 1));
  }

  if (!step) return null;

  const isLast = idx === steps.length - 1;
  const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
  const vh = typeof window !== "undefined" ? window.innerHeight : 768;
  const highlightStyle = layout
    ? (() => {
        // 高亮框按实时视口夹取：目标半截贴边时只罩住可见部分，不溢出屏幕
        const left = Math.max(0, layout.rect.left - HIGHLIGHT_PAD);
        const top = Math.max(0, layout.rect.top - HIGHLIGHT_PAD);
        const right = Math.min(vw, layout.rect.left + layout.rect.width + HIGHLIGHT_PAD);
        const bottom = Math.min(vh, layout.rect.top + layout.rect.height + HIGHLIGHT_PAD);
        return {
          left,
          top,
          width: Math.max(0, right - left),
          height: Math.max(0, bottom - top),
        };
      })()
    : undefined;

  return (
    <div
      data-testid="spotlight-overlay"
      className="fixed inset-0 z-[1100]"
      onClick={finish}
    >
      {layout && (
        <div
          data-testid="spotlight-highlight"
          aria-hidden
          style={{
            ...highlightStyle,
            boxShadow:
              "0 0 0 9999px color-mix(in srgb, var(--color-overlay, rgba(0, 0, 0, 0.45)) 55%, transparent)",
          }}
          className="pointer-events-none fixed rounded-lg border-2 border-brand"
        />
      )}

      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label="界面引导"
        data-testid="spotlight-card"
        onClick={(e) => e.stopPropagation()}
        style={{
          left: layout?.card.left ?? SPOTLIGHT_MARGIN,
          top: layout?.card.top ?? SPOTLIGHT_MARGIN,
          maxWidth: `calc(100vw - ${SPOTLIGHT_MARGIN * 2}px)`,
          visibility: layout ? "visible" : "hidden",
        }}
        className="fixed z-10 flex w-80 flex-col gap-3 rounded-xl border border-subtle bg-elevated p-4 shadow-lg"
      >
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-primary">{step.title}</h3>
              <span className="text-[11px] tabular-nums text-tertiary">
                {idx + 1} / {steps.length}
              </span>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-secondary">{step.body}</p>
          </div>
          <button
            type="button"
            aria-label="关闭引导"
            onClick={finish}
            className="shrink-0 rounded-md p-1 text-secondary transition-colors hover:text-primary"
          >
            <X size={14} />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex flex-1 items-center gap-1" aria-hidden>
            {steps.map((s, i) => (
              <span
                key={s.id}
                className={`h-1 rounded-full transition-all ${
                  i === idx ? "w-3 bg-brand" : "w-1 bg-subtle"
                }`}
              />
            ))}
          </div>
          <Button variant="ghost" size="sm" onClick={finish}>
            跳过
          </Button>
          {idx > 0 && (
            <Button variant="secondary" size="sm" onClick={goPrev}>
              <ArrowLeft size={12} aria-hidden className="mr-1" />
              上一步
            </Button>
          )}
          <Button variant="primary" size="sm" onClick={goNext}>
            {isLast ? "完成" : "下一步"}
            {!isLast && <ArrowRight size={12} aria-hidden className="ml-1" />}
          </Button>
        </div>
      </div>
    </div>
  );
}
