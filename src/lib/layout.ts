/**
 * 对话区内容宽度（v0.8.0）。
 *
 * 输入卡、编辑提示条、目标条、命令面板、@ 浮层、消息流必须共用**同一条**限宽链：
 * 少抄一处，浮层就会比输入卡宽出几个像素，看起来像两个不同的层。
 * 此前这条链在八处各写一遍，调宽度要逐行改，漏改一次就错位。
 *
 * 为什么用类串而不是 Tailwind `@utility`：调用处需要与其他类拼在同一串里，
 * 常量拼接没有额外抽象成本，也不会在 `tailwind-merge` 之外引入新语义。
 */
export const CONTENT_WIDTH = "w-full max-w-[760px]";

/** 设置页表单最大宽度（Design System §6.2：720px 居中）。 */
export const SETTINGS_WIDTH = "w-full max-w-[720px]";
