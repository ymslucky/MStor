import { Cloud } from "lucide-react";
import { NavItem } from "../components/ui";
import { sectionsFor } from "./nav";

/** 侧栏来源列表：品牌、当前空间、分组导航（macOS source list 的密度与节奏）。 */
export function LibraryRail({
  workspaceName,
  isPlatformAdmin = false,
}: {
  workspaceName?: string;
  isPlatformAdmin?: boolean;
}) {
  const sections = sectionsFor(isPlatformAdmin);
  return (
    <>
      <div className="flex items-center gap-2 px-3 pt-3 pb-2">
        <span
          aria-hidden
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] bg-primary text-ink-inverse shadow-soft"
        >
          <Cloud size={14} strokeWidth={2.2} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-base font-semibold text-ink">MStor</p>
        </div>
      </div>

      {workspaceName && (
        <p className="truncate px-3 pb-2 text-2xs text-ink-3" title={workspaceName}>
          {workspaceName}
        </p>
      )}

      <nav aria-label="主导航" className="flex flex-1 flex-col gap-4 overflow-y-auto px-2 pb-3">
        {sections.map((section) => (
          <div key={section.title}>
            <p className="px-2 pb-1 text-2xs font-semibold tracking-[0.06em] text-ink-3 uppercase">
              {section.title}
            </p>
            <div className="flex flex-col gap-px">
              {section.items.map(({ to, label, Icon }) => (
                <NavItem key={to} to={to} end={to === "/"} icon={<Icon size={15} strokeWidth={1.9} />}>
                  {label}
                </NavItem>
              ))}
            </div>
          </div>
        ))}
      </nav>
    </>
  );
}
