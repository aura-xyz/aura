import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_NICKNAME,
  NICKNAME_MAX,
  PROFILE_KEY,
  loadProfile,
  normalizeNickname,
  profileInitial,
  profileTint,
  resetProfileForTests,
  saveProfile,
  updateProfile,
  validAvatarDataUrl,
} from "./profile";

beforeEach(() => {
  localStorage.clear();
  resetProfileForTests();
});

describe("昵称归一化", () => {
  it("去首尾空白；空串回退默认昵称", () => {
    expect(normalizeNickname("  小明  ")).toBe("小明");
    expect(normalizeNickname("")).toBe(DEFAULT_NICKNAME);
    expect(normalizeNickname("   ")).toBe(DEFAULT_NICKNAME);
    expect(DEFAULT_NICKNAME).toBe("Aura 用户");
  });

  it("超长按码点截断，emoji 不会被切成半个代理对", () => {
    const long = "😀".repeat(NICKNAME_MAX + 5);
    const out = normalizeNickname(long);
    expect(Array.from(out)).toHaveLength(NICKNAME_MAX);
    expect(out).not.toContain("\uFFFD");
  });

  it("默认头像首字：取首码点大写，空名回退 A", () => {
    expect(profileInitial("jack")).toBe("J");
    expect(profileInitial("小明")).toBe("小");
    expect(profileInitial("😀hi")).toBe("😀");
    expect(profileInitial("   ")).toBe("A");
  });

  it("同昵称同底色，来自现有语义色 Token", () => {
    expect(profileTint("Jack")).toBe(profileTint("Jack"));
    expect(profileTint("Jack")).toBe(profileTint("Jack"));
    for (const hint of ["Jack", "小明", "Aura 用户", "😀"]) {
      expect(profileTint(hint)).toMatch(/^bg-(brand|success|link|danger|skill-market) text-inverse$/);
    }
  });
});

describe("资料持久化（仅本地）", () => {
  it("默认资料为「Aura 用户」+ 纯色头像", () => {
    expect(loadProfile()).toEqual({ nickname: DEFAULT_NICKNAME, avatar: null });
  });

  it("保存后写入 localStorage，重启（清内存快照）仍读得到", () => {
    saveProfile({
      nickname: "  小明  ",
      avatar: "data:image/webp;base64,UklGRg==",
    });
    const raw = JSON.parse(localStorage.getItem(PROFILE_KEY) || "{}");
    expect(raw.nickname).toBe("小明");
    resetProfileForTests();
    expect(loadProfile()).toEqual({
      nickname: "小明",
      avatar: "data:image/webp;base64,UklGRg==",
    });
  });

  it("非法头像（非 data URL/外链）回退默认头像", () => {
    localStorage.setItem(
      PROFILE_KEY,
      JSON.stringify({ nickname: "A", avatar: "https://evil.example/x.png" }),
    );
    resetProfileForTests();
    expect(loadProfile().avatar).toBeNull();
    expect(validAvatarDataUrl("https://evil.example/x.png")).toBe(false);
    expect(validAvatarDataUrl("javascript:alert(1)")).toBe(false);
    expect(validAvatarDataUrl("data:image/jpeg;base64,AAA")).toBe(true);
  });

  it("损坏 JSON 回退默认值，不抛错", () => {
    localStorage.setItem(PROFILE_KEY, "{broken");
    resetProfileForTests();
    expect(loadProfile()).toEqual({ nickname: DEFAULT_NICKNAME, avatar: null });
  });

  it("updateProfile 只改传入字段并保留其余字段", () => {
    saveProfile({ nickname: "小明", avatar: null });
    updateProfile({ avatar: "data:image/png;base64,AAA" });
    expect(loadProfile()).toEqual({
      nickname: "小明",
      avatar: "data:image/png;base64,AAA",
    });
  });
});
