import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { useParams } from "react-router-dom";
import { Cloud, Download, FolderOpen } from "lucide-react";
import { ApiError, friendlyMessage } from "../api/client";
import { downloadShared, fetchShare, fetchShareChildren } from "../api/shares";
import type { PublicNode } from "../api/types";
import { NodeIcon } from "../components/NodeIcon";
import { toast } from "../components/Toaster";
import { Button, Input } from "../components/ui";
import { formatBytes } from "../lib/format";
import { queryKeys } from "../lib/queryKeys";

interface Crumb {
  id: string;
  name: string;
}

/**
 * 公开分享页：匿名访客看到的是「一扇只读窗口」，没有假信号灯（没有窗口行为就不画窗口控件）。
 * 标题栏只承担品牌与对象名；内容区是 Finder 式只读列表。
 */
function ShareWindow({ subtitle, children, narrow }: { subtitle?: string; children: ReactNode; narrow?: boolean }) {
  return (
    <div className="desktop flex min-h-dvh items-center justify-center sm:p-6">
      <div className={`window h-auto max-h-[88dvh] w-full ${narrow ? "max-w-sm" : "max-w-2xl"}`}>
        <div className="titlebar">
          <span
            aria-hidden
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] bg-primary text-ink-inverse"
          >
            <Cloud size={12} strokeWidth={2.4} />
          </span>
          <span className="text-sm font-semibold text-ink">MStor 分享</span>
          {subtitle && <span className="min-w-0 flex-1 truncate text-xs text-ink-3">{subtitle}</span>}
          <span className="ml-auto text-2xs text-ink-3">只读 · 可随时撤销</span>
        </div>
        {children}
      </div>
    </div>
  );
}

export default function SharePage() {
  const { token = "" } = useParams();
  const [password, setPassword] = useState("");
  const [entered, setEntered] = useState(false);
  // 空密码点「解锁」时 query key 不能保持不变，否则不会重新请求；用非零 attempt 强制刷新
  const [attempt, setAttempt] = useState(0);
  // 已提交查询用的提取码：仅点「解锁」时更新，输入过程不触发请求
  const [usedPassword, setUsedPassword] = useState("");
  const [crumbs, setCrumbs] = useState<Crumb[]>([]);
  const [current, setCurrent] = useState<{ id: string; name: string } | null>(null);

  const info = useQuery({
    meta: { silent: true },
    queryKey: queryKeys.share(token, entered ? usedPassword : "", attempt),
    queryFn: () => fetchShare(token, entered ? usedPassword : undefined),
    retry: false,
  });

  const error = info.error instanceof ApiError ? info.error : null;
  const needsPassword = error?.code === "SHARE_PASSWORD";
  const rateLimited = error?.code === "SHARE_RATE_LIMITED" || error?.status === 429;
  const expired = error?.status === 410;
  const gone = error?.status === 404 && !needsPassword && !expired;

  // 子目录请求同样用已提交的密码，避免实时输入影响请求
  const children = useQuery({
    meta: { silent: true },
    queryKey: queryKeys.shareChildren(token, current?.id ?? "", usedPassword),
    queryFn: () => fetchShareChildren(token, current!.id, usedPassword || undefined),
    enabled: !!current,
  });

  if (info.isPending) {
    return (
      <ShareWindow narrow>
        <div className="p-8 text-center text-sm text-ink-2" aria-busy="true">
          正在打开分享…
        </div>
      </ShareWindow>
    );
  }
  // 已提交且因提取码失败时也回到门内，允许改码重试
  if (needsPassword && !rateLimited) {
    return (
      <ShareWindow narrow>
        <div className="space-y-3 p-5 text-center">
          <p className="text-sm text-ink" aria-live="polite">
            {entered ? (error?.message ?? "提取码不正确，请重试") : "该分享需要提取码"}
          </p>
          <Input
            aria-label="提取码"
            autoComplete="off"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <Button
            className="w-full"
            onClick={() => {
              setUsedPassword(password);
              setEntered(true);
              setAttempt((n) => n + 1);
            }}
          >
            解锁
          </Button>
          <p className="text-2xs text-ink-3">提取码由分享者提供；连续失败会暂时限制尝试。</p>
        </div>
      </ShareWindow>
    );
  }
  if (rateLimited) {
    return (
      <ShareWindow narrow>
        <div className="p-5 text-center">
          <h1 className="text-base font-semibold text-ink">尝试次数过多</h1>
          <p className="mt-2 text-sm leading-relaxed text-ink-2">请稍后再试，或联系分享者重新生成链接。</p>
        </div>
      </ShareWindow>
    );
  }
  if (expired || gone) {
    return (
      <ShareWindow narrow>
        <div className="p-5 text-center">
          <h1 className="text-base font-semibold text-ink">{gone ? "分享链接不存在" : "分享链接不可用"}</h1>
          <p className="mt-2 text-sm leading-relaxed text-ink-2">
            {gone ? "链接可能已被撤销，请向分享者确认。" : (error?.message ?? "分享已过期或已失效，请联系分享者。")}
          </p>
        </div>
      </ShareWindow>
    );
  }
  if (error) {
    return (
      <ShareWindow narrow>
        <div className="p-5 text-center">
          <h1 className="text-base font-semibold text-ink">打开分享失败</h1>
          <p className="mt-2 text-sm leading-relaxed text-ink-2">{friendlyMessage(error)}</p>
          <Button className="mt-4 w-full" onClick={() => void info.refetch()}>
            重试
          </Button>
          <p className="mt-3 text-2xs text-ink-3">如果仍无法打开，请联系分享者重新生成链接。</p>
        </div>
      </ShareWindow>
    );
  }
  if (!info.data) return null;

  // 文件夹分享：current 决定层级；单文件分享：仅展示自身（id 来自 ShareInfo，供拼 raw 下载）
  const files: PublicNode[] = current
    ? (children.data?.children ?? [])
    : info.data.isDir
      ? (info.data.children ?? [])
      : [{ id: info.data.id, name: info.data.name, isDir: false, size: info.data.size, mime: info.data.mime }];

  const download = (f: PublicNode) => {
    // 用「已提交」的提取码：用户解锁后又在输入框里改了值但未再次提交时，下载不能拿实时输入
    downloadShared(token, f.id, f.name, usedPassword || undefined).catch(() => {
      toast("下载失败，请检查网络后重试", "error");
    });
  };

  const enterDir = (f: PublicNode) => {
    // 根目录已有同名按钮，进入子目录时才把父目录压入面包屑，避免重复
    setCrumbs(current ? [...crumbs, { id: current.id, name: current.name }] : crumbs);
    setCurrent({ id: f.id, name: f.name });
  };

  const meta = [
    info.data.isDir ? "文件夹" : formatBytes(info.data.size),
    info.data.expiresAt ? `有效期至 ${new Date(info.data.expiresAt).toLocaleDateString("zh-CN")}` : "无期限",
    info.data.hasPassword ? "需要提取码" : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <ShareWindow subtitle={meta}>
      <div className="flex items-center gap-2 border-b border-line px-3 py-1.5">
        {info.data.isDir ? (
          <button
            className="flex items-center gap-1.5 rounded-[6px] px-1.5 py-0.5 text-base text-ink hover:bg-[color:var(--state-hover)]"
            onClick={() => {
              setCurrent(null);
              setCrumbs([]);
            }}
          >
            <FolderOpen size={14} aria-hidden className="text-primary" />
            {info.data.name}
          </button>
        ) : (
          <span className="flex items-center gap-1.5 px-1.5 text-base text-ink">
            <FolderOpen size={14} aria-hidden className="text-primary" />
            单个文件
          </span>
        )}
        {crumbs.map((c, i) => (
          <span key={c.id} className="flex items-center gap-1">
            <span aria-hidden className="text-ink-3">
              ›
            </span>
            <button
              className="rounded-[6px] px-1 text-base text-ink hover:bg-[color:var(--state-hover)]"
              onClick={() => {
                // 该项变为当前目录，从 crumbs 中移除，避免按钮与「（当前）」重复
                setCrumbs(crumbs.slice(0, i));
                setCurrent(c);
              }}
            >
              {c.name}
            </button>
          </span>
        ))}
        {current && <span className="text-2xs text-ink-3">当前：{current.name}</span>}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {!info.data.isDir ? (
          // 单文件分享：不重复渲染名称，直接给对象与唯一的下载动作
          <div className="flex flex-col items-center gap-3 px-4 py-8 text-center">
            <NodeIcon node={{ is_dir: 0, mime: info.data.mime }} size={48} className="shrink-0" />
            <div>
              <p className="text-lg font-semibold break-all text-ink">{info.data.name}</p>
              <p className="mt-0.5 text-sm text-ink-3">{formatBytes(info.data.size)}</p>
            </div>
            <Button onClick={() => download(files[0]!)}>
              <Download size={14} aria-hidden />
              下载 {info.data.name}
            </Button>
          </div>
        ) : (
          <>
        <div className="list-header mx-1 rounded-[6px]">
          <span className="flex-1">名称</span>
          <span className="w-20 text-right">大小</span>
          <span className="w-24 text-right">操作</span>
        </div>
        {files.map((f) => (
          <div key={f.id} className="row mx-1" role="row">
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <NodeIcon node={{ is_dir: f.isDir ? 1 : 0, mime: f.mime }} size={16} className="shrink-0" />
              {f.isDir ? (
                <button
                  className="row-name min-w-0 truncate text-left text-ink"
                  onClick={() => enterDir(f)}
                >
                  {f.name}
                </button>
              ) : (
                <span className="row-name min-w-0 truncate text-ink">{f.name}</span>
              )}
            </span>
            <span className="row-meta w-20 text-right">{f.isDir ? "—" : formatBytes(f.size)}</span>
            <span className="w-24 text-right">
              {!f.isDir && (
                <button
                  className="inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-sm text-primary-text hover:bg-[color:var(--selection-bg)]"
                  onClick={() => download(f)}
                >
                  <Download size={13} aria-hidden />
                  下载 {f.name}
                </button>
              )}
            </span>
          </div>
        ))}
        {/* 加载中/失败/空目录必须区分：切目录时不能先闪一下「空文件夹」 */}
        {current && children.isPending ? (
          <p className="py-10 text-center text-sm text-ink-3" aria-busy="true">
            加载中…
          </p>
        ) : current && children.isError ? (
          <p className="py-10 text-center text-sm text-danger-text">子目录加载失败：{children.error.message}</p>
        ) : !files.length ? (
          <p className="py-10 text-center text-sm text-ink-3">空文件夹</p>
        ) : null}
          </>
        )}
      </div>
    </ShareWindow>
  );
}
