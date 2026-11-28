import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, ExternalLink, Link2, RefreshCw, Trash2 } from "lucide-react";
import { cancelImportJob, createImportJob, listImportJobs, listTransferLinks, revokeTransferLink, runImportJob, transferUrl } from "../api/transfers";
import { friendlyMessage } from "../api/client";
import { formatBytes } from "../lib/format";
import { queryKeys } from "../lib/queryKeys";
import { toast } from "../components/Toaster";
import { Button, EmptyState, Input, Pill } from "../components/ui";

/** 转存管理：自己创建的链接 + 从外部链接发起的跨实例作业 */
export default function TransfersPage() {
  const queryClient = useQueryClient();
  const [linkInput, setLinkInput] = useState("");
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const links = useQuery({ queryKey: queryKeys.transfers, queryFn: listTransferLinks });
  const jobs = useQuery({ queryKey: queryKeys.imports, queryFn: listImportJobs });

  const revoke = useMutation({
    mutationFn: (id: string) => revokeTransferLink(id),
    onSuccess: () => {
      toast("转存链接已撤销", "info");
      setConfirmId(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.transfers });
      void queryClient.invalidateQueries({ queryKey: queryKeys.filesAll });
    },
    onError: (e) => toast(friendlyMessage(e), "error"),
  });

  const startImport = useMutation({
    mutationFn: () => createImportJob(linkInput.trim()),
    onSuccess: () => {
      toast("转存作业已创建，每分钟推进一批", "info");
      setLinkInput("");
      void queryClient.invalidateQueries({ queryKey: queryKeys.imports });
    },
    onError: (e) => toast(friendlyMessage(e), "error"),
  });

  const run = useMutation({
    mutationFn: (id: string) => runImportJob(id),
    onSuccess: (res) => {
      toast(res.done ? "转存已完成" : `已推进 ${res.processed} 项`, "info");
      void queryClient.invalidateQueries({ queryKey: queryKeys.imports });
      void queryClient.invalidateQueries({ queryKey: queryKeys.filesAll });
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
    },
    onError: (e) => toast(friendlyMessage(e), "error"),
  });

  const cancel = useMutation({
    mutationFn: (id: string) => cancelImportJob(id),
    onSuccess: () => {
      toast("转存作业已取消", "info");
      void queryClient.invalidateQueries({ queryKey: queryKeys.imports });
    },
    onError: (e) => toast(friendlyMessage(e), "error"),
  });

  const copy = async (token: string) => {
    try {
      await navigator.clipboard.writeText(transferUrl(token));
      toast("链接已复制", "info");
    } catch {
      toast("复制失败，请手动选择链接", "error");
    }
  };

  return (
    <div className="mx-auto w-full max-w-4xl space-y-4">
      <header>
        <h1 className="text-lg font-semibold tracking-tight text-ink">转存</h1>
        <p className="mt-0.5 text-2xs text-ink-3">创建链接交给别人复制，或从其他实例的链接拉取到你自己的空间。</p>
      </header>

      <section className="rounded-panel border border-line">
        <header className="flex items-center gap-2 border-b border-line px-3 py-2">
          <Link2 size={15} aria-hidden className="text-primary" />
          <h2 className="text-base font-semibold text-ink">从链接转存</h2>
          <RefreshCw
            size={13}
            aria-hidden
            className={`ml-auto cursor-pointer text-ink-3 ${jobs.isFetching ? "animate-spin" : ""}`}
            onClick={() => void jobs.refetch()}
          />
        </header>
        <div className="flex flex-wrap items-center gap-2 px-3 py-2">
          <Input
            aria-label="转存链接"
            className="min-w-0 flex-1"
            placeholder="https://其他实例/t/…"
            value={linkInput}
            onChange={(e) => setLinkInput(e.target.value)}
          />
          <Button disabled={!linkInput.trim() || startImport.isPending} onClick={() => startImport.mutate()}>
            开始转存
          </Button>
        </div>
        <div className="space-y-2 px-3 pb-3">
          {(jobs.data?.jobs ?? []).map((job) => {
            const pct = job.totalItems ? Math.min(100, Math.round((job.doneItems / job.totalItems) * 100)) : 0;
            const running = job.status === "pending" || job.status === "running";
            return (
              <div key={job.id} className="rounded-btn border border-line px-2.5 py-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="truncate text-ink">{job.sourceOrigin}</span>
                  <Pill tone={job.status === "done" ? "success" : job.status === "failed" ? "danger" : job.status === "cancelled" ? "warn" : "accent"}>
                    {job.status === "done" ? "已完成" : job.status === "failed" ? "失败" : job.status === "cancelled" ? "已取消" : "进行中"}
                  </Pill>
                  <span className="num text-ink-3">
                    {job.doneItems}/{job.totalItems}
                    {job.failedItems ? ` · ${job.failedItems} 失败` : ""}
                  </span>
                  {running && (
                    <span className="ml-auto flex items-center gap-1">
                      <Button size="sm" variant="ghost" disabled={run.isPending} onClick={() => run.mutate(job.id)}>
                        推进一批
                      </Button>
                      <Button size="sm" variant="danger" disabled={cancel.isPending} onClick={() => cancel.mutate(job.id)}>
                        取消
                      </Button>
                    </span>
                  )}
                </div>
                <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-bg-sub" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="转存进度">
                  <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
                </div>
                {job.error && <p className="mt-1 text-2xs text-danger-text">{job.error}</p>}
              </div>
            );
          })}
          {jobs.data && !jobs.data.jobs.length && <p className="text-2xs text-ink-3">还没有跨实例转存作业。</p>}
        </div>
      </section>

      <section className="rounded-panel border border-line">
        <header className="flex items-center gap-2 border-b border-line px-3 py-2">
          <ExternalLink size={15} aria-hidden className="text-primary" />
          <h2 className="text-base font-semibold text-ink">我创建的链接</h2>
          <span className="ml-auto text-2xs text-ink-3">{links.data?.links.length ?? 0} 条</span>
        </header>
        <div className="divide-y divide-line">
          {(links.data?.links ?? []).map((link) => (
            <div key={link.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
              <span className="min-w-0 flex-1 truncate text-sm text-ink">{link.node_name}</span>
              <Pill tone={link.revoked_at ? "warn" : "success"}>{link.revoked_at ? "已撤销" : "可用"}</Pill>
              <span className="num text-2xs text-ink-3">
                {link.node_is_dir ? "目录" : formatBytes(link.node_size)}
                {link.imports ? ` · 已转存 ${link.imports} 次` : ""}
              </span>
              <span className="flex items-center gap-1">
                <Button size="sm" variant="ghost" disabled={!!link.revoked_at} onClick={() => void copy(link.token)}>
                  <Copy size={13} aria-hidden />
                  复制
                </Button>
                {confirmId === link.id ? (
                  <>
                    <Button size="sm" variant="danger" disabled={revoke.isPending} onClick={() => revoke.mutate(link.id)}>
                      确认撤销
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmId(null)}>
                      取消
                    </Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`撤销 ${link.node_name} 的转存链接`}
                    disabled={!!link.revoked_at}
                    onClick={() => setConfirmId(link.id)}
                  >
                    <Trash2 size={13} aria-hidden />
                  </Button>
                )}
              </span>
            </div>
          ))}
        </div>
        {links.data && !links.data.links.length && (
          <div className="p-4">
            <EmptyState
              icon={Link2}
              title="还没有转存链接"
              description="在文件上右键或用行内菜单选择「转存」，生成一条链接。"
            />
          </div>
        )}
      </section>
    </div>
  );
}
