import type { LucideIcon } from "lucide-react";
import type * as React from "react";

/** 空态：安静地说明下一步，让空位置仍然有方向。 */
export function EmptyState({ icon: Icon, title, description, action }: { icon: LucideIcon; title: string; description?: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-16 text-center" data-testid="empty-state">
      <span className="flex h-[52px] w-[52px] items-center justify-center rounded-[16px] bg-primary-soft text-primary-text shadow-soft">
        <Icon size={24} strokeWidth={1.7} aria-hidden />
      </span>
      <h2 className="mt-4 text-base font-semibold text-ink">{title}</h2>
      {description && <p className="mt-1 max-w-sm text-xs leading-relaxed text-ink-3">{description}</p>}
      {action && <div className="mt-5 flex flex-wrap justify-center gap-2">{action}</div>}
    </div>
  );
}
