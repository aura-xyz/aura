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

  it("默认显示 Aura Code，切到 Aura Work 后更新文案并写入本地存储", async () => {
    const user = userEvent.setup();
    render(<ModeSwitcher />);

    const trigger = screen.getByRole("combobox", { name: "应用模式" });
    expect(trigger).toHaveTextContent("Aura Code");

    await user.click(trigger);
    await user.click(screen.getByRole("option", { name: /Aura Work/ }));

    expect(trigger).toHaveTextContent("Aura Work");
    expect(localStorage.getItem(APP_MODE_KEY)).toBe("work");
  });

  it("切换后再次挂载仍保持上次选择", () => {
    setAppMode("work");
    render(<ModeSwitcher />);
    expect(screen.getByRole("combobox", { name: "应用模式" })).toHaveTextContent(
      "Aura Work",
    );
  });
});
