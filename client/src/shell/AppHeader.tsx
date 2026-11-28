import { LogOut, Menu } from "lucide-react";
import { CommandPalette } from "../components/CommandPalette";
import { NotificationBell } from "../components/NotificationBell";
import { IconButton } from "../components/ui";

/** 统一工具栏：与标题栏同材质，左侧是当前空间，右侧是全局搜索与通知。 */
export function AppHeader({
  workspaceName,
  accountName,
  unreadCount = 0,
  onLogout,
  onOpenMenu,
}: {
  workspaceName?: string;
  accountName?: string;
  unreadCount?: number;
  onLogout: () => void;
  onOpenMenu: () => void;
}) {
  return (
    <header className="toolbar shrink-0">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="md:hidden">
          <IconButton label="打开导航" onClick={onOpenMenu}>
            <Menu size={17} aria-hidden />
          </IconButton>
        </span>
        <div className="min-w-0 leading-tight">
          <p className="truncate text-sm font-semibold text-ink">{workspaceName ?? "我的资料"}</p>
          <p className="truncate text-2xs text-ink-3">{accountName ? `${accountName} · 私人空间` : "私人空间"}</p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <CommandPalette />
        <NotificationBell initialUnread={unreadCount} />
        <span className="md:hidden">
          <IconButton label="退出" onClick={onLogout}>
            <LogOut size={17} aria-hidden />
          </IconButton>
        </span>
      </div>
    </header>
  );
}
