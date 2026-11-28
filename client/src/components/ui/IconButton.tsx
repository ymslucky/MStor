import type * as React from "react";

// 图标按钮：圆形柔光 hover，active 用主色浅底
export function IconButton({
  label,
  className = "",
  active = false,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string; active?: boolean }) {
  const state = active ? "bg-primary-soft text-primary-text" : "state-layer text-ink-2 hover:bg-bg-sub hover:text-ink";
  return (
    <button
      aria-label={label}
      title={label}
      className={`inline-flex h-[30px] w-[30px] items-center justify-center rounded-[6px] transition-[background-color,color,box-shadow] duration-(--duration-fast) ease-(--ease-out-soft) tap focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-[color:var(--selection-bg)] ${state} ${className}`}
      {...rest}
    />
  );
}
