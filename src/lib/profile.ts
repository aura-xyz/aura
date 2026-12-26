/**
 * 本地用户资料（v0.10.0 第 7 批）：昵称与头像。
 *
 * **仅本地展示**：存 localStorage，不进 API 请求、不改会话标题；侧边栏、
 * 空状态问候、关于页、向导共用同一份订阅。默认昵称「Aura 用户」，默认
 * 头像为按昵称稳定着色的纯色圆形（首字）。
 */
import { useSyncExternalStore } from "react";

export const PROFILE_KEY = "aura.profile.v1";
export const DEFAULT_NICKNAME = "Aura 用户";
/** 昵称最大显示长度（按码点计）。 */
export const NICKNAME_MAX = 20;

export interface Profile {
  nickname: string;
  /** 压缩后的 data URL；null = 用默认纯色头像 */
  avatar: string | null;
}

export const DEFAULT_PROFILE: Profile = {
  nickname: DEFAULT_NICKNAME,
  avatar: null,
};

const listeners = new Set<() => void>();
let snapshot: Profile | null = null;

/** 昵称归一化：去首尾空白、按码点截断；空串回退默认昵称。 */
export function normalizeNickname(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_NICKNAME;
  return Array.from(trimmed).slice(0, NICKNAME_MAX).join("");
}

/** 只接受压缩后的图片 data URL；其他值视为无效（回退默认头像）。 */
export function validAvatarDataUrl(value: unknown): value is string {
  return typeof value === "string" && /^data:image\/(png|jpeg|webp);base64,/i.test(value);
}

function readStorage(): Profile {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (!raw) return { ...DEFAULT_PROFILE };
    const parsed = JSON.parse(raw) as Partial<Profile>;
    return {
      nickname:
        typeof parsed.nickname === "string"
          ? normalizeNickname(parsed.nickname)
          : DEFAULT_NICKNAME,
      avatar: validAvatarDataUrl(parsed.avatar) ? parsed.avatar : null,
    };
  } catch {
    return { ...DEFAULT_PROFILE };
  }
}

export function loadProfile(): Profile {
  if (!snapshot) snapshot = readStorage();
  return snapshot;
}

export function saveProfile(next: Profile): void {
  const normalized: Profile = {
    nickname: normalizeNickname(next.nickname),
    avatar: validAvatarDataUrl(next.avatar) ? next.avatar : null,
  };
  snapshot = normalized;
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify(normalized));
  } catch {
    // localStorage 不可用：本次会话保留内存态
  }
  listeners.forEach((fn) => fn());
}

export function updateProfile(patch: Partial<Profile>): void {
  saveProfile({ ...loadProfile(), ...patch });
}

/** 清空资料（测试隔离用）。 */
export function resetProfileForTests(): void {
  snapshot = null;
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useProfile(): Profile {
  return useSyncExternalStore(subscribe, loadProfile, loadProfile);
}

/** 默认头像的纯色底：同一昵称永远同一色（与工作区分区着色同一思路）。 */
const AVATAR_TINTS = [
  "bg-brand text-inverse",
  "bg-success text-inverse",
  "bg-link text-inverse",
  "bg-danger text-inverse",
  "bg-skill-market text-inverse",
] as const;

export function profileTint(name: string): string {
  let hash = 0;
  for (const ch of name) {
    hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  }
  return AVATAR_TINTS[hash % AVATAR_TINTS.length];
}

/** 默认头像首字：按码点取，中文/emoji 不会被切坏；空名回退 A。 */
export function profileInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "A";
  return Array.from(trimmed)[0].toUpperCase();
}
