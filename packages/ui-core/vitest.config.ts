import { defineConfig } from "vitest/config";

// 共享包的测试独立于应用：组件的 mock 路径（./Markdown、../lib/clipboard）
// 只有在包自己的目录里才成立。
export default defineConfig({
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
