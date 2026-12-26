/**
 * 插件运行时注册表（v0.10.0）。
 *
 * 唯一的真相在 Rust：`get_plugin_runtime` 只返回**已启用且清单有效**的插件。
 * 这里把结果放进一个 `useSyncExternalStore` 外置 store；启动、安装、卸载、
 * 启停、重载、更新之后都调 `refreshPlugins()`，App 由订阅结果派生侧栏入口、
 * 命令面板项与设置分区。
 *
 * 没装插件（或插件被禁用/卸载）时 store 为空，界面上就**不存在**对应入口——
 * 主包不硬编码任何插件入口。
 */
import { useSyncExternalStore } from "react";
import { getPluginRuntime, type PluginRuntime } from "./plugins";

export type PluginRuntimeState = {
  /** 已启用插件；只有 refresh 成功后才会变化（引用稳定） */
  runtimes: PluginRuntime[];
  /** 是否至少成功拉取过一次 */
  loaded: boolean;
  /** 最近一次拉取的错误（成功时为空串） */
  error: string;
};

const EMPTY: PluginRuntimeState = { runtimes: [], loaded: false, error: "" };

let snapshot: PluginRuntimeState = EMPTY;
const listeners = new Set<() => void>();
let inflight: Promise<PluginRuntime[]> | null = null;

function emit(next: PluginRuntimeState) {
  snapshot = next;
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function getPluginRuntimeState(): PluginRuntimeState {
  return snapshot;
}

/**
 * 重新从后端拉取已启用插件。
 *
 * 并发调用合并到同一个请求；失败时保留上一次成功的条目（瞬时失败不该让
 * 已装插件的入口凭空消失），但把错误原因记录下来。
 */
export function refreshPlugins(): Promise<PluginRuntime[]> {
  if (inflight) return inflight;
  inflight = getPluginRuntime()
    .then((list) => {
      emit({ runtimes: list, loaded: true, error: "" });
      return list;
    })
    .catch((e: unknown) => {
      const message = typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
      emit({ ...snapshot, loaded: true, error: message });
      return snapshot.runtimes;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** 订阅已启用插件列表。 */
export function usePluginRuntimeState(): PluginRuntimeState {
  return useSyncExternalStore(
    subscribe,
    getPluginRuntimeState,
    getPluginRuntimeState,
  );
}

export function usePluginRuntimes(): PluginRuntime[] {
  return usePluginRuntimeState().runtimes;
}

/** 清空注册表状态（测试隔离用）。 */
export function resetPluginRegistryForTests(): void {
  snapshot = EMPTY;
  inflight = null;
  listeners.forEach((fn) => fn());
}
