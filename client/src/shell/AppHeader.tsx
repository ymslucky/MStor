import { LogOut, Menu } from "lucide-react";
import { CommandPalette } from "../components/CommandPalette";
import { NotificationBell } from "../components/NotificationBell";
import { IconButton } from "../components/ui";

/** 统一顶栏：品牌 + 当前页 + 当前空间在左，全局搜索与通知在右。 */
export function AppHeader({
  title,
  workspaceName,
  accountName,
  unreadCount = 0,
  onLogout,
  onOpenMenu,
}: {
  title: string;
  workspaceName?: string;
  accountName?: string;
  unreadCount?: number;
  onLogout: () => void;
  onOpenMenu: () => void;
}) {
  return (
    <header className="toolbar shrink-0">
      <span className="md:hidden">
        <IconButton label="打开导航" onClick={onOpenMenu}>
          <Menu size={17} aria-hidden />
        </IconButton>
      </span>
      <span className="shell-brand" aria-hidden>
        MStor
      </span>
      <span className="shell-crumb">
        <span className="shell-title">{title}</span>
        <span className="shell-sub">{workspaceName ?? "我的空间"}{accountName ? ` · ${accountName}` : ""}</span>
      </span>

      <div className="ml-auto flex shrink-0 items-center gap-1">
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
