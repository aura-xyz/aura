/**
 * 文本输入框（Design System §7.1 / §6.3）。
 *
 * 高度 32、圆角 8、白底（bg-elevated）+ border-default；focus 用主色描边 +
 * 25% 主色 focus ring。`mono` 用于路径 / 模型名 / 版本号等工程文本。
 */
import { forwardRef, type InputHTMLAttributes } from "react";

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  mono?: boolean;
}

const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    mono = false,
    className = "",
    type = "text",
    spellCheck = false,
    autoCorrect = "off",
    autoComplete = "off",
    ...rest
  },
  ref,
) {
  return (
    <input
      ref={ref}
      type={type}
      spellCheck={spellCheck}
      autoCorrect={autoCorrect}
      autoComplete={autoComplete}
      className={`h-8 w-full rounded-md border border-default bg-elevated px-2.5 text-sm text-primary outline-none transition-colors duration-150 placeholder:text-tertiary focus:border-primary-500/45 focus:ring-2 focus:ring-primary-500/[0.08] disabled:cursor-not-allowed disabled:opacity-50 ${
        mono ? "font-mono" : ""
      } ${className}`}
      {...rest}
    />
  );
});

export default Input;
