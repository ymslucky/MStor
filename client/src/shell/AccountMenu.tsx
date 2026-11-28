import { LogOut, Settings } from "lucide-react";
import { NavLink } from "react-router-dom";
import { IconButton } from "../components/ui";

/** 侧栏账户行：头像 + 名字 + 角色文字，设置与退出保持 28px 图标按钮。 */
export function AccountMenu({
  account,
  collapsed,
  onLogout,
  actingAs = false,
}: {
  account: { name: string; role: "admin" | "member" };
  collapsed: boolean;
  onLogout: () => void;
  actingAs?: boolean;
}) {
  const roleLabel = actingAs ? "管理员代管" : account.role === "admin" ? "管理员" : "成员";
  return (
    <div className={collapsed ? "flex flex-col items-center gap-1" : "flex items-center gap-2 px-1"}>
      <span
        aria-hidden
        title={collapsed ? account.name : undefined}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary text-2xs font-semibold text-ink-inverse"
      >
        {account.name.charAt(0)}
      </span>
      {collapsed ? (
        <span className="sr-only">
          {account.name} · {roleLabel}
        </span>
      ) : (
        <div className="min-w-0 flex-1 leading-tight">
          <p className="truncate text-sm font-medium text-ink">{account.name}</p>
          <p className="truncate text-2xs text-ink-3">{roleLabel}</p>
        </div>
      )}
      <NavLink
        to="/settings"
        aria-label="设置"
        title="设置"
        className="inline-flex h-6 w-6 items-center justify-center rounded-[5px] text-ink-2 transition-colors hover:bg-[color:var(--state-hover)] hover:text-ink"
      >
        <Settings size={14} aria-hidden />
      </NavLink>
      <IconButton label="退出" onClick={onLogout}>
        <LogOut size={14} aria-hidden />
      </IconButton>
    </div>
  );
}
