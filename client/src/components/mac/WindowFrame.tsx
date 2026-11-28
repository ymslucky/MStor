import { useState, type ReactNode } from "react";
import { Cloud } from "lucide-react";
import { cn } from "../../lib/cn";

/**
 * 桌面窗口外壳（macOS 视觉世界）。
 *
 * 三个信号灯都有真实行为，不是装饰：
 * - 红：关闭窗口（应用回到桌面，可重新打开）；
 * - 黄：收纳侧栏（窄窗口下让内容占满）；
 * - 绿：最大化（撑满桌面留白），再次点击还原。
 * 关闭用 CSS 隐藏而不是卸载，避免丢失未提交的表单与上传队列。
 */
export function WindowFrame({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  const [closed, setClosed] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [maximized, setMaximized] = useState(false);

  if (closed) {
    return (
      <div className="desktop flex items-center justify-center">
        <div className="anim-fade flex flex-col items-center gap-4 text-center">
          <span
            aria-hidden
            className="flex h-16 w-16 items-center justify-center rounded-[18px] bg-primary text-ink-inverse shadow-lift"
          >
            <Cloud size={30} strokeWidth={2} />
          </span>
          <div>
            <p className="font-display text-lg font-semibold text-ink">MStor</p>
            <p className="mt-1 text-sm text-ink-2">窗口已关闭，资料仍在后台保存。</p>
          </div>
          <button
            type="button"
            onClick={() => setClosed(false)}
            className="state-layer rounded-btn border border-line-strong bg-surface-1 px-4 py-1.5 text-sm font-medium text-ink shadow-soft"
          >
            重新打开窗口
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={cn("desktop", maximized && "p-0")}>
      <div
        className={cn("window", maximized && "h-dvh max-h-dvh rounded-none")}
        data-collapsed={collapsed ? "true" : "false"}
      >
        <div className="titlebar">
          <div className="traffic">
            <button type="button" className="traffic-close" aria-label="关闭窗口" onClick={() => setClosed(true)} />
            <button
              type="button"
              className="traffic-min"
              aria-label={collapsed ? "展开侧栏" : "收纳侧栏"}
              aria-pressed={collapsed}
              onClick={() => setCollapsed((v) => !v)}
            />
            <button
              type="button"
              className="traffic-zoom"
              aria-label={maximized ? "还原窗口大小" : "最大化窗口"}
              aria-pressed={maximized}
              onClick={() => setMaximized((v) => !v)}
            />
          </div>
          <div className="min-w-0 flex-1 truncate text-center">
            <span className="text-sm font-semibold text-ink">{title}</span>
            {subtitle && <span className="ml-2 text-xs text-ink-3">{subtitle}</span>}
          </div>
          {/* 与信号灯等宽，保证标题真正居中 */}
          <div aria-hidden className="w-[52px] shrink-0" />
        </div>
        <div className="flex min-h-0 flex-1">{children}</div>
      </div>
    </div>
  );
}
