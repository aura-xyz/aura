import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import ModeSwitcher from "./ModeSwitcher";
import { APP_MODE_KEY, setAppMode } from "../lib/appMode";

describe("ModeSwitcher", () => {
  afterEach(() => {
    setAppMode("code");
    localStorage.removeItem(APP_MODE_KEY);
  });

  it("默认显示 Code 后缀，切到 Work 后更新并写入本地存储", async () => {
    const user = userEvent.setup();
    render(<ModeSwitcher />);

    const trigger = screen.getByRole("button", { name: "切换应用模式" });
    expect(trigger).toHaveTextContent("Code");

    await user.click(trigger);
    await user.click(screen.getByRole("menuitemradio", { name: /Aura Work/ }));

    expect(trigger).toHaveTextContent("Work");
    expect(localStorage.getItem(APP_MODE_KEY)).toBe("work");
  });

  it("切换后再次挂载仍保持上次选择", () => {
    setAppMode("work");
    render(<ModeSwitcher />);
    expect(screen.getByRole("button", { name: "切换应用模式" })).toHaveTextContent(
      "Work",
    );
  });
});
