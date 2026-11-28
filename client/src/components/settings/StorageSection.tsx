import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowRightLeft, CheckCircle2, HardDrive, Plus, RefreshCw, Trash2, Zap } from "lucide-react";
import {
  activateStorageBackend,
  cancelStorageJob,
  createStorageBackend,
  createStorageJob,
  deleteStorageBackend,
  getStorageOverview,
  runStorageJob,
  testStorageBackend,
  type StorageBackend,
  type StorageKind,
  type StorageJob,
} from "../../api/storage";
import { friendlyMessage } from "../../api/client";
import { formatBytes } from "../../lib/format";
import { queryKeys } from "../../lib/queryKeys";
import { toast } from "../Toaster";
import { Button, Field, Input, Pill } from "../ui";

/**
 * 存储设置（系统设置风格的分组面板）。
 *
 * 语义提醒：挂载是站点级单实例，用户无感知；这里只暴露「当前挂载 / 后端列表 / 迁移进度」。
 * 凭据只写不读：保存后仅显示「已配置」，不回显任何字段。
 */

const KIND_LABEL: Record<StorageKind, string> = {
  r2: "Cloudflare R2",
  s3: "S3 兼容",
  gdrive: "Google Drive",
};

function Group({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <section className="rounded-[10px] border border-line bg-surface-1">
      <header className="border-b border-line px-3 py-2">
        <h3 className="text-base font-semibold text-ink">{title}</h3>
        {description && <p className="mt-0.5 text-2xs text-ink-3">{description}</p>}
      </header>
      <div className="divide-y divide-line">{children}</div>
    </section>
  );
}

function Row({ children }: { children: ReactNode }) {
  return <div className="flex items-center justify-between gap-3 px-3 py-2">{children}</div>;
}

function KindBadge({ kind }: { kind: StorageKind }) {
  return <Pill tone={kind === "gdrive" ? "accent" : "neutral"}>{KIND_LABEL[kind]}</Pill>;
}

function JobCard({ job, targetName }: { job: StorageJob; targetName?: string }) {
  const queryClient = useQueryClient();
  const run = useMutation({
    mutationFn: () => runStorageJob(job.id),
    onSuccess: (res) => {
      toast(res.done ? "迁移已完成" : `已推进 ${res.processed} 个对象`, "info");
      void queryClient.invalidateQueries({ queryKey: queryKeys.storage });
    },
    onError: (e) => toast(friendlyMessage(e), "error"),
  });
  const cancel = useMutation({
    mutationFn: () => cancelStorageJob(job.id),
    onSuccess: () => {
      toast("迁移已取消", "info");
      void queryClient.invalidateQueries({ queryKey: queryKeys.storage });
    },
    onError: (e) => toast(friendlyMessage(e), "error"),
  });

  const total = job.total_objects || 0;
  const pct = total ? Math.min(100, Math.round((job.moved_objects / total) * 100)) : 0;
  const finished = job.status === "done";
  const stopped = job.status === "cancelled" || job.status === "failed";

  return (
    <div className="space-y-1.5 px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-ink">迁移到 {targetName ?? "目标后端"}</span>
        <Pill tone={finished ? "success" : stopped ? "warn" : "accent"}>
          {finished ? "已完成" : stopped ? (job.status === "cancelled" ? "已取消" : "失败") : "进行中"}
        </Pill>
        <span className="num text-2xs text-ink-3">
          {job.moved_objects}/{total} 项 · {formatBytes(job.moved_bytes)}
          {job.failed_objects ? ` · ${job.failed_objects} 项失败` : ""}
        </span>
      </div>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-label="迁移进度"
        className="h-1.5 overflow-hidden rounded-full bg-bg-sub"
      >
        <div className="h-full rounded-full bg-primary transition-[width] duration-(--duration-320)" style={{ width: `${pct}%` }} />
      </div>
      {job.error && <p className="text-2xs text-danger-text">{job.error}</p>}
      {!finished && !stopped && (
        <div className="flex items-center gap-1.5 pt-0.5">
          <Button size="sm" variant="ghost" disabled={run.isPending} onClick={() => run.mutate()}>
            <Zap size={13} aria-hidden />
            推进一批
          </Button>
          <Button size="sm" variant="danger" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
            取消迁移
          </Button>
          <span className="text-2xs text-ink-3">Cron 每分钟自动推进；手动推进用于立即观察进度。</span>
        </div>
      )}
    </div>
  );
}

export function StorageSection() {
  const queryClient = useQueryClient();
  const overview = useQuery({ queryKey: queryKeys.storage, queryFn: getStorageOverview });

  const [kind, setKind] = useState<Exclude<StorageKind, "r2">>("s3");
  const [name, setName] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [bucket, setBucket] = useState("");
  const [region, setRegion] = useState("");
  const [accessKeyId, setAccessKeyId] = useState("");
  const [secretAccessKey, setSecretAccessKey] = useState("");
  const [folderId, setFolderId] = useState("");
  const [authMode, setAuthMode] = useState<"service_account" | "refresh_token">("service_account");
  const [clientEmail, setClientEmail] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [refreshToken, setRefreshToken] = useState("");
  const [target, setTarget] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const backends = overview.data?.backends ?? [];
  const active = overview.data?.active;
  const distribution = new Map((overview.data?.distribution ?? []).map((d) => [d.backendId, d]));

  const create = useMutation({
    mutationFn: () => {
      const config: Record<string, unknown> =
        kind === "s3"
          ? { endpoint, bucket, ...(region ? { region } : {}) }
          : { authMode, ...(folderId ? { folderId } : {}) };
      const secrets: Record<string, string> =
        kind === "s3"
          ? { accessKeyId, secretAccessKey }
          : authMode === "service_account"
            ? { clientEmail, privateKey }
            : { clientId, clientSecret, refreshToken };
      return createStorageBackend({ kind, name: name.trim(), config, secrets });
    },
    onSuccess: () => {
      toast("存储后端已保存", "info");
      setName("");
      setEndpoint("");
      setBucket("");
      setRegion("");
      setAccessKeyId("");
      setSecretAccessKey("");
      setFolderId("");
      setClientEmail("");
      setPrivateKey("");
      setClientId("");
      setClientSecret("");
      setRefreshToken("");
      void queryClient.invalidateQueries({ queryKey: queryKeys.storage });
    },
    onError: (e) => toast(friendlyMessage(e), "error"),
  });

  const activate = useMutation({
    mutationFn: (id: string) => activateStorageBackend(id),
    onSuccess: () => {
      toast("已切换挂载后端，新上传立即写入该后端", "info");
      void queryClient.invalidateQueries({ queryKey: queryKeys.storage });
    },
    onError: (e) => toast(friendlyMessage(e), "error"),
  });

  const probe = useMutation({
    mutationFn: (id: string) => testStorageBackend(id),
    onSuccess: (res) => toast(res.ok ? `连接正常（${res.latencyMs ?? 0}ms）` : `连接失败：${res.error ?? "未知错误"}`, res.ok ? "info" : "error"),
    onError: (e) => toast(friendlyMessage(e), "error"),
  });

  const remove = useMutation({
    mutationFn: (id: string) => deleteStorageBackend(id),
    onSuccess: () => {
      toast("后端已删除", "info");
      setConfirmDelete(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.storage });
    },
    onError: (e) => toast(friendlyMessage(e), "error"),
  });

  const migrate = useMutation({
    mutationFn: () => createStorageJob(target),
    onSuccess: () => {
      toast("迁移作业已创建，Cron 会每分钟推进一批", "info");
      void queryClient.invalidateQueries({ queryKey: queryKeys.storage });
    },
    onError: (e) => toast(friendlyMessage(e), "error"),
  });

  const s3Ready = endpoint.trim() !== "" && bucket.trim() !== "" && accessKeyId !== "" && secretAccessKey !== "";
  const gdriveReady =
    authMode === "service_account" ? clientEmail !== "" && privateKey !== "" : clientId !== "" && clientSecret !== "" && refreshToken !== "";
  const canCreate = name.trim() !== "" && (kind === "s3" ? s3Ready : gdriveReady);
  const migratable = backends.filter((b) => !b.isActive);

  return (
    <div className="space-y-3">
      <section className="rounded-[10px] border border-line bg-surface-1">
        <header className="flex items-center gap-2 border-b border-line px-3 py-2">
          <HardDrive size={15} aria-hidden className="text-primary" />
          <h3 className="text-base font-semibold text-ink">当前挂载</h3>
          {overview.data && (
            <span className="ml-auto flex items-center gap-2 text-2xs text-ink-3">
              <RefreshCw
                size={13}
                aria-hidden
                className={`cursor-pointer ${overview.isFetching ? "animate-spin" : ""}`}
                onClick={() => void overview.refetch()}
              />
              刷新
            </span>
          )}
        </header>
        <div className="px-3 py-2">
          {overview.isPending && <p className="text-sm text-ink-2">加载中…</p>}
          {overview.isError && <p className="text-sm text-danger-text">{friendlyMessage(overview.error)}</p>}
          {active && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-ink">{active.name}</span>
              <span className="text-2xs text-ink-3">
                {active.capabilities.parallelParts ? "分片可并发" : "分片串行"} ·{" "}
                {active.capabilities.serverSideCopy ? "支持服务端复制" : "复制走读+写"}
              </span>
            </div>
          )}
          {overview.data && !overview.data.encryptionConfigured && (
            <p className="mt-2 flex items-center gap-1.5 text-2xs text-warn-text">
              <AlertTriangle size={13} aria-hidden />
              未配置 STORAGE_ENC_KEY，无法保存外部存储凭据；请先设置 Worker secret。
            </p>
          )}
        </div>
      </section>

      <Group title="已配置的后端" description="任一时刻只有一个后端被挂载；切换只影响新写入，已有对象按各自指针读取。">
        {!backends.length && <Row><span className="text-sm text-ink-3">还没有挂载外部后端，当前使用内置 R2。</span></Row>}
        {backends.map((b: StorageBackend) => {
          const dist = distribution.get(b.id);
          return (
            <div key={b.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
              <span className="text-sm font-medium text-ink">{b.name}</span>
              <KindBadge kind={b.kind} />
              {b.isActive && <Pill tone="success">已挂载</Pill>}
              {!b.hasSecrets && b.kind !== "r2" && <Pill tone="warn">缺凭据</Pill>}
              <span className="num text-2xs text-ink-3">
                {dist ? `${dist.objects} 个对象 · ${formatBytes(dist.bytes)}` : "0 个对象"}
              </span>
              <span className="ml-auto flex items-center gap-1">
                <Button size="sm" variant="ghost" disabled={probe.isPending} onClick={() => probe.mutate(b.id)}>
                  测试
                </Button>
                {!b.isActive && (
                  <Button size="sm" variant="ghost" disabled={activate.isPending} onClick={() => activate.mutate(b.id)}>
                    挂载
                  </Button>
                )}
                {confirmDelete === b.id ? (
                  <>
                    <Button size="sm" variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(b.id)}>
                      确认删除
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(null)}>
                      取消
                    </Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`删除 ${b.name}`}
                    disabled={b.isActive}
                    onClick={() => setConfirmDelete(b.id)}
                  >
                    <Trash2 size={13} aria-hidden />
                  </Button>
                )}
              </span>
            </div>
          );
        })}
      </Group>

      <Group title="新增外部后端" description="凭据以 AES-256-GCM 加密入库，保存后不回显；挂载时先做一次连通性探测。">
        <div className="space-y-2 px-3 py-2">
          <div className="segmented w-fit" role="group" aria-label="存储类型">
            {(["s3", "gdrive"] as const).map((k) => (
              <button key={k} type="button" data-active={kind === k} aria-pressed={kind === k} onClick={() => setKind(k)}>
                {k === "s3" ? "S3 兼容" : "Google Drive"}
              </button>
            ))}
          </div>
          <Field label="名称">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：家庭归档盘" />
          </Field>

          {kind === "s3" ? (
            <div className="grid gap-2 sm:grid-cols-2">
              <Field label="Endpoint" hint="https:// 开头；R2 用 <account>.r2.cloudflarestorage.com">
                <Input value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="https://s3.example.com" />
              </Field>
              <Field label="Bucket">
                <Input value={bucket} onChange={(e) => setBucket(e.target.value)} placeholder="mstor-archive" />
              </Field>
              <Field label="Region" hint="可选，默认 auto">
                <Input value={region} onChange={(e) => setRegion(e.target.value)} placeholder="auto" />
              </Field>
              <Field label="Access Key ID">
                <Input value={accessKeyId} onChange={(e) => setAccessKeyId(e.target.value)} autoComplete="off" />
              </Field>
              <Field label="Secret Access Key">
                <Input type="password" value={secretAccessKey} onChange={(e) => setSecretAccessKey(e.target.value)} autoComplete="off" />
              </Field>
            </div>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              <Field label="Folder ID" hint="可选；留空落在“我的云端硬盘”根目录">
                <Input value={folderId} onChange={(e) => setFolderId(e.target.value)} />
              </Field>
              <Field label="授权方式">
                <div className="segmented w-fit" role="group" aria-label="授权方式">
                  {(["service_account", "refresh_token"] as const).map((m) => (
                    <button key={m} type="button" data-active={authMode === m} aria-pressed={authMode === m} onClick={() => setAuthMode(m)}>
                      {m === "service_account" ? "服务账号" : "刷新令牌"}
                    </button>
                  ))}
                </div>
              </Field>
              {authMode === "service_account" ? (
                <>
                  <Field label="服务账号邮箱">
                    <Input value={clientEmail} onChange={(e) => setClientEmail(e.target.value)} placeholder="mstor@project.iam.gserviceaccount.com" />
                  </Field>
                  <Field label="私钥（PKCS#8 PEM）" className="sm:col-span-2">
                    <textarea
                      value={privateKey}
                      onChange={(e) => setPrivateKey(e.target.value)}
                      rows={3}
                      className="w-full rounded-input border border-[color:var(--control-border)] bg-[color:var(--control-bg)] px-2 py-1.5 font-mono text-xs text-ink shadow-soft focus:border-primary focus:outline-none"
                      placeholder="-----BEGIN PRIVATE KEY-----"
                    />
                  </Field>
                </>
              ) : (
                <>
                  <Field label="Client ID">
                    <Input value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" />
                  </Field>
                  <Field label="Client Secret">
                    <Input type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} autoComplete="off" />
                  </Field>
                  <Field label="Refresh Token" className="sm:col-span-2">
                    <Input type="password" value={refreshToken} onChange={(e) => setRefreshToken(e.target.value)} autoComplete="off" />
                  </Field>
                </>
              )}
            </div>
          )}

          <div className="flex items-center gap-2">
            <Button disabled={!canCreate || create.isPending} onClick={() => create.mutate()}>
              <Plus size={14} aria-hidden />
              保存后端
            </Button>
            <span className="text-2xs text-ink-3">
              {kind === "s3" ? "需要 endpoint、bucket 与访问密钥" : "需要完整凭据才可保存"}
            </span>
          </div>
        </div>
      </Group>

      <Group title="迁移数据" description="把对象从当前后端搬到目标后端；按对象分组搬迁并校验，指针单批切换，可随时取消。">
        <div className="space-y-2 px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="迁移目标后端"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              className="h-7 rounded-input border border-[color:var(--control-border)] bg-[color:var(--control-bg)] px-2 text-base text-ink"
            >
              <option value="">选择目标后端…</option>
              {migratable.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}（{KIND_LABEL[b.kind]}）
                </option>
              ))}
            </select>
            <Button disabled={!target || migrate.isPending} onClick={() => migrate.mutate()}>
              <ArrowRightLeft size={14} aria-hidden />
              开始迁移
            </Button>
            <span className="text-2xs text-ink-3">新写入始终落当前挂载后端；迁移只搬既有对象。</span>
          </div>

          {(overview.data?.jobs ?? []).map((job) => (
            <JobCard key={job.id} job={job} targetName={backends.find((b) => b.id === job.target_backend_id)?.name} />
          ))}
          {overview.data && !overview.data.jobs.length && (
            <p className="flex items-center gap-1.5 text-2xs text-ink-3">
              <CheckCircle2 size={13} aria-hidden />
              没有进行中的迁移任务。
            </p>
          )}
        </div>
      </Group>
    </div>
  );
}
