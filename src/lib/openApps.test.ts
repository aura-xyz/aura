import { describe, expect, it } from "vitest";
import { beforeEach } from "vitest";
import {
  LEGACY_OPEN_APP_CHOICE_KEY,
  loadOpenAppChoice,
  normalizeOpenAppMode,
  normalizeOpenApps,
  openAppChoiceKey,
  saveOpenAppChoice,
} from "./openApps";

describe("在…中打开：菜单数据", () => {
  it("空列表保持为空（默认项由后端保证，前端不再注入 explorer）", () => {
    expect(normalizeOpenApps([])).toEqual([]);
  });

  it("完全沿用后端顺序（默认项已由后端排在首位）", () => {
    const apps = normalizeOpenApps([
      { id: "xdg-open", name: "文件管理器" },
      { id: "vscode", name: "VS Code" },
      { id: "rider", name: "Rider" },
    ]);
    expect(apps.map((a) => a.id)).toEqual(["xdg-open", "vscode", "rider"]);
  });

  it("重复 id 与空 id 被去掉，未知应用仍保留", () => {
    const apps = normalizeOpenApps([
      { id: "xdg-open", name: "文件管理器" },
      { id: "vscode", name: "VS Code" },
      { id: "vscode", name: "VS Code 重复" },
      { id: "", name: "空" },
      { id: "future-ide", name: "未来 IDE" },
    ]);
    expect(apps.map((a) => a.id)).toEqual([
      "xdg-open",
      "vscode",
      "future-ide",
    ]);
  });
});

describe("默认打开方式记忆与模式隔离", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("Code/Work 使用独立存储键，互不覆盖", () => {
    expect(openAppChoiceKey("code")).toBe("aura-open-in-app-choice:code");
    expect(openAppChoiceKey("work")).toBe("aura-open-in-app-choice:work");
    saveOpenAppChoice("code", "vscode");
    saveOpenAppChoice("work", "word");
    expect(loadOpenAppChoice("code")).toBe("vscode");
    expect(loadOpenAppChoice("work")).toBe("word");
    expect(localStorage.getItem("aura-open-in-app-choice:code")).toBe("vscode");
    expect(localStorage.getItem("aura-open-in-app-choice:work")).toBe("word");
  });

  it("旧版单一键仅作为 Code 历史默认兜底，不影响 Work", () => {
    localStorage.setItem(LEGACY_OPEN_APP_CHOICE_KEY, "rider");
    expect(loadOpenAppChoice("code")).toBe("rider");
    expect(loadOpenAppChoice("work")).toBe("");
  });

  it("模式归一化未知值回落 code", () => {
    expect(normalizeOpenAppMode("work")).toBe("work");
    expect(normalizeOpenAppMode("code")).toBe("code");
    expect(normalizeOpenAppMode(undefined)).toBe("code");
    expect(normalizeOpenAppMode("other")).toBe("code");
  });
});
