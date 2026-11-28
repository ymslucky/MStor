import type { ReactNode } from "react";

/**
 * 应用外壳：canon 结构，不再是「窗口」。
 * 旧 mac 世界的关闭/收纳/最大化信号灯已退役——它们属于被替换的视觉世界，
 * 页面标题与空间信息由下方 AppHeader 承担。
 */
export function WindowFrame({ children }: { title?: string; subtitle?: string; children: ReactNode }) {
  return <div className="app-shell">{children}</div>;
}
