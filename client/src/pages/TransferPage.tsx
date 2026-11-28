import { useQuery, useMutation } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useParams } from "react-router-dom";
import { ArrowDownToLine, Cloud, FolderOpen, LogIn } from "lucide-react";
import { ApiError } from "../api/client";
import { getTransferInfo, importTransfer } from "../api/transfers";
import { NodeIcon } from "../components/NodeIcon";
import { toast } from "../components/Toaster";
import { Button } from "../components/ui";
import { formatBytes } from "../lib/format";
import { queryKeys } from "../lib/queryKeys";

/**
 * 转存页（/t/:token，ADR-0012）：
 * 匿名只能看到「请登录」；登录后看到对象摘要与「转存到我的空间」，不提供任何下载或预览。
 */
export default function TransferPage() {
  const { token = "" } = useParams();
  const info = useQuery({
    meta: { silent: true },
    queryKey: queryKeys.transfer(token),
    queryFn: () => getTransferInfo(token),
    retry: false,
  });
  const doImport = useMutation({
    mutationFn: () => importTransfer(token),
    onSuccess: (res) => toast(`已转存「${res.name}」（${res.imported} 项）`, "info"),
    onError: (e) => toast(e instanceof Error ? e.message : "转存失败", "error"),
  });

  const error = info.error instanceof ApiError ? info.error : null;
  const needsLogin = error?.status === 401 || error?.status === 403;

  return (
    <div className="desktop flex min-h-dvh items-center justify-center sm:p-6">
      <div className="window h-auto max-h-[88dvh] w-full max-w-md">
        <div className="titlebar">
          <span aria-hidden className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] bg-primary text-ink-inverse">
            <Cloud size={12} strokeWidth={2.4} />
          </span>
          <span className="text-sm font-semibold text-ink">MStor 转存</span>
          <span className="ml-auto text-2xs text-ink-3">只读链接 · 需登录</span>
        </div>

        <div className="p-5">
          {info.isPending && <p className="py-6 text-center text-sm text-ink-2">正在打开链接…</p>}

          {needsLogin && (
            <div className="py-4 text-center">
              <LogIn size={26} aria-hidden className="mx-auto text-primary" />
              <h1 className="mt-3 text-base font-semibold text-ink">登录后才能转存</h1>
              <p className="mt-1 text-sm leading-relaxed text-ink-2">
                这条链接只用于把对象复制进你自己的空间。请先用 MStor 账号登录，再打开它。
              </p>
              <Button className="mt-4 w-full" onClick={() => window.location.assign("/")}>
                去登录
              </Button>
            </div>
          )}

          {error && !needsLogin && (
            <div className="py-4 text-center">
              <h1 className="text-base font-semibold text-ink">链接不可用</h1>
              <p className="mt-1 text-sm leading-relaxed text-ink-2">
                {error.status === 404 ? "链接可能已被撤销，或对象已被删除。" : error.message}
              </p>
            </div>
          )}

          {info.data && (
            <>
              <div className="flex items-center gap-3">
                {info.data.root.is_dir ? (
                  <FolderOpen size={28} aria-hidden className="shrink-0 text-primary" />
                ) : (
                  <NodeIcon node={{ is_dir: 0, mime: info.data.root.mime }} size={28} className="shrink-0" />
                )}
                <div className="min-w-0">
                  <p className="truncate text-base font-semibold text-ink" title={info.data.root.name}>
                    {info.data.root.name}
                  </p>
                  <p className="num text-xs text-ink-3">
                    {info.data.root.is_dir ? `${info.data.items} 项` : formatBytes(info.data.root.size)} ·{" "}
                    {formatBytes(info.data.bytes)}
                  </p>
                </div>
              </div>

              <div className="mt-4 space-y-2">
                <Button className="w-full" disabled={doImport.isPending} onClick={() => doImport.mutate()}>
                  <ArrowDownToLine size={15} aria-hidden />
                  转存到我的空间
                </Button>
                <p className="text-2xs leading-relaxed text-ink-3">
                  复制到你的空间根目录；不会从来源删除，也不会保留对来源的引用。
                  {info.data.mine ? "这是你自己创建的链接。" : ""}
                </p>
              </div>

              {doImport.isSuccess && (
                <p className="mt-3 rounded-btn bg-success-soft px-3 py-2 text-xs text-success-text">
                  已转存「{doImport.data.name}」，共 {doImport.data.imported} 项。{" "}
                  <Link to="/" className="underline">
                    去我的空间查看
                  </Link>
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
