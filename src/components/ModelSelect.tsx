import { Check, ChevronDown } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { ModelInfo } from "../lib/api";

interface Props {
  models: ModelInfo[];
  selectedModel: string;
  onChange: (id: string) => void;
}

interface ModelGroup {
  provider: string;
  models: ModelInfo[];
}

interface MenuPos {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

const MENU_MARGIN = 12;
const MENU_GAP = 8;
const MENU_MAX_WIDTH = 360;

export default function ModelSelect({ models, selectedModel, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<MenuPos | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // 菜单通过 Portal 挂到 body（fixed）：输入容器有 overflow:hidden，
  // 放在里面会被裁掉/被边框吃掉。位置由触发按钮 rect 动态计算。
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    function place() {
      const r = triggerRef.current?.getBoundingClientRect();
      if (!r) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.min(MENU_MAX_WIDTH, vw - MENU_MARGIN * 2);
      let left = r.right - width; // 优先与触发按钮右边缘对齐
      left = Math.max(MENU_MARGIN, Math.min(left, vw - MENU_MARGIN - width));
      const spaceBelow = vh - r.bottom - MENU_GAP - MENU_MARGIN;
      const spaceAbove = r.top - MENU_GAP - MENU_MARGIN;
      const openUp = spaceBelow < 240 && spaceAbove > spaceBelow;
      const maxHeight = Math.max(160, Math.min(360, openUp ? spaceAbove : spaceBelow));
      setPos(
        openUp
          ? { left, width, bottom: vh - r.top + MENU_GAP, maxHeight }
          : { left, width, top: r.bottom + MENU_GAP, maxHeight },
      );
    }
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      const t = e.target as Node;
      if (rootRef.current?.contains(t) || panelRef.current?.contains(t)) return;
      setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const groups = useMemo<ModelGroup[]>(() => {
    // 只展示已收藏模型；按厂商真实分组（保持首次出现顺序）。
    // 注意不能用「与上一组比较」的相邻聚合：同一厂商的模型在数组中一旦
    // 不连续（例如先收藏 A 厂商、再收藏 B 厂商、再收藏 A 厂商），
    // 就会被拆成多个同名标题。
    const map = new Map<string, ModelInfo[]>();
    for (const m of models.filter((x) => x.pinned)) {
      const name = m.provider_name || m.provider;
      const bucket = map.get(name);
      if (bucket) bucket.push(m);
      else map.set(name, [m]);
    }
    return [...map].map(([provider, list]) => ({ provider, models: list }));
  }, [models]);

  // 复合 key 是主键，但旧配置里可能存着 v0.1.x 的裸 id；两种都要认，
  // 否则明明有模型却找不到选中项，界面一直显示「加载中…」。
  const selected =
    models.find((m) => m.key === selectedModel) ??
    models.find((m) => m.id === selectedModel);
  const selectedCapsule = selected
    ? capsuleName(displayName(selected))
    : null;

  /** 模型显示名：优先后端维护的 label，回退到完整 id */
  function displayName(m: ModelInfo): string {
    return m.label.trim() || m.id;
  }

  /**
   * 胶囊可见部分：禁止直接铺开 E:\Models\... 长路径，只留文件名；
   * 末尾的量化等级（Q4_K_M / F16 …）拆成独立小标签展示。
   * 完整路径只放 hover 的 title 里。
   */
  function capsuleName(raw: string): { name: string; quant: string } {
    const base = (raw.split(/[\\/]/).pop() ?? raw).replace(/\.gguf$/i, "");
    const m =
      /^(.*?)[-_\s]+((?:Q\d+(?:_[A-Za-z0-9]+)*|IQ\d[A-Za-z0-9_]*|F16|FP16|BF16|INT4|INT8|W4A16))$/i.exec(
        base,
      );
    return m ? { name: m[1]!, quant: m[2]! } : { name: base, quant: "" };
  }

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="选择模型"
        aria-expanded={open}
        disabled={models.length === 0}
        title={
          selected
            ? `${displayName(selected)} · ${selected.id}`
            : models.length === 0
              ? "无可用模型"
              : "选择模型"
        }
        className="flex min-w-0 max-w-64 items-center gap-1.5 rounded-full px-2 py-1.5 font-mono text-sm text-secondary transition-colors duration-150 hover:bg-muted hover:text-primary disabled:opacity-60"
      >
        {/* 「加载中…」把三种状态混成一个：模型没加载完、一个模型都没配、
            以及有模型但还没选（或选中项已失效）。后两种是稳定状态，
            永远显示加载中会让人以为模型服务坏了（实测反馈）。 */}
        <span className="min-w-0 truncate text-left">
          {selectedCapsule
            ? selectedCapsule.name
            : models.length === 0
              ? "无可用模型"
              : "选择模型"}
        </span>
        {selectedCapsule?.quant && (
          <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-xs leading-none text-tertiary">
            {selectedCapsule.quant}
          </span>
        )}
        <ChevronDown
          size={12}
          className={`shrink-0 text-tertiary transition-transform duration-150 ${open ? "rotate-180" : ""}`}
          aria-hidden
        />
      </button>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            role="listbox"
            aria-label="模型列表"
            style={
              pos
                ? {
                    position: "fixed",
                    left: pos.left,
                    width: pos.width,
                    top: pos.top,
                    bottom: pos.bottom,
                    maxHeight: pos.maxHeight,
                  }
                : { position: "fixed", left: MENU_MARGIN, top: MENU_MARGIN }
            }
            className="z-50 overflow-y-auto overscroll-contain rounded-lg border border-subtle bg-elevated p-1.5 shadow-md"
          >
            {groups.map((g) => (
              <div key={g.provider}>
                <div className="px-2 pb-1 pt-1.5 text-xs font-medium text-secondary">
                  {g.provider}
                </div>
                {g.models.map((m) => {
                  const isActive = m.key === selectedModel;
                  const capsule = capsuleName(displayName(m));
                  return (
                    <button
                      key={m.key}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      onClick={() => {
                        onChange(m.key);
                        setOpen(false);
                      }}
                      title={`${displayName(m)} · ${m.id}`}
                      className={`flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors duration-150 ${
                        isActive ? "bg-primary-50" : "hover:bg-subtle"
                      }`}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="min-w-0 truncate font-mono text-sm text-primary">
                            {capsule.name}
                          </span>
                          {capsule.quant && (
                            <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-xs leading-none text-tertiary">
                              {capsule.quant}
                            </span>
                          )}
                        </span>
                        {/* 长路径只做次级单行说明，不撑破菜单；完整值在 title */}
                        <span
                          className="mt-0.5 block max-w-full truncate text-xs text-tertiary"
                          title={m.id}
                        >
                          {m.id}
                        </span>
                      </span>
                      <span className="flex w-4 shrink-0 justify-end">
                        {isActive && (
                          <Check size={14} className="text-primary-500" />
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}
