import type * as React from "react";
import { cn } from "../../lib/cn";

/** 系统按钮：28px 高、圆角 7；主操作系统蓝，次操作白面 + hairline，危险操作为系统红。 */
export function Button({
  variant = "primary",
  size = "md",
  className = "",
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "ghost" | "danger"; size?: "md" | "sm" }) {
  const base =
    "state-layer inline-flex items-center justify-center gap-1.5 rounded-btn border font-medium whitespace-nowrap transition-colors duration-(--duration-fast) ease-[var(--ease-standard)] disabled:opacity-45 disabled:pointer-events-none";
  const sizes = { md: "h-7 px-3 text-base", sm: "h-6 px-2 text-sm" };
  const variants = {
    primary: "border-transparent bg-primary text-ink-inverse shadow-soft hover:bg-accent-hover",
    ghost:
      "border-[color:var(--control-border)] bg-[color:var(--control-bg)] text-ink shadow-soft hover:bg-bg-sub",
    danger: "border-[color:var(--control-border)] bg-[color:var(--control-bg)] text-danger-text shadow-soft hover:bg-danger-soft",
  };
  return <button className={cn(base, sizes[size], variants[variant], className)} {...rest} />;
}
