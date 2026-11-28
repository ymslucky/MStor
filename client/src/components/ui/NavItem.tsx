import type * as React from "react";
import { NavLink } from "react-router-dom";
import { cn } from "../../lib/cn";

/** 侧栏来源列表项（macOS source list）：26px 行高、圆角 6、当前项蓝底浅色。 */
export function NavItem({
  to,
  icon,
  end,
  onNavigate,
  children,
}: {
  to: string;
  icon?: React.ReactNode;
  end?: boolean;
  onNavigate?: () => void;
  children: React.ReactNode;
}) {
  return (
    <NavLink
      to={to}
      end={end}
      onClick={onNavigate}
      style={{ minHeight: "var(--density-row-h)" }}
      className={({ isActive }) =>
        cn(
          "flex items-center gap-2 rounded-[6px] px-2 text-base transition-colors",
          isActive
            ? "bg-[color:var(--selection-bg)] font-medium text-primary-text"
            : "state-layer text-ink-2 hover:text-ink",
        )
      }
    >
      {({ isActive }) => (
        <>
          {icon && (
            <span aria-hidden className={cn("shrink-0", isActive ? "text-primary" : "text-ink-3")}>
              {icon}
            </span>
          )}
          <span className="truncate">{children}</span>
        </>
      )}
    </NavLink>
  );
}
