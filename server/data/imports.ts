import { HttpError, errors } from "../lib/errors";
import { assertQuota, childPath, resolveParent, uniqueName } from "../lib/nodes";
import { assertGlobalBudget, storageDeltaStmt } from "./storage";
import { recordAudit } from "../lib/audit";
import { activeBackend, type StorageEnv } from "../storage/registry";
import { MAX_TRANSFER_ITEMS, type TransferManifestItem } from "./transfers";
import type { ImportJobRow } from "../types";

/**
 * 跨实例转存（ADR-0013）：先探测来源实例与 manifest，再按项流式拉取写入当前挂载后端。
 * 作业式推进（cron 每分钟一批），可取消；每项独立落库，失败不写半棵树。
 */

export const IMPORT_ITEMS_PER_TICK = 4;

/** 创建作业需要实例地址（用于自实例判断与审计），推进只需要存储与 DB */
type ImportEnv = StorageEnv & { PUBLIC_URL: string };
const PROBE_TIMEOUT_MS = 8_000;
const OBJECT_TIMEOUT_MS = 120_000;

interface ManifestBody {
  app?: string;
  protocol?: number;
  instance?: string;
  root?: { name: string; isDir: boolean };
  items?: TransferManifestItem[];
}

const PRIVATE_HOST = /^(localhost|127\.|0\.0\.0\.0$|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|metadata\.google\.internal$|\[?::1\]?$|.*\.local$)/i;

/** 从公开链接解析来源实例与 token；只接受 https 的 /t/<token>，并挡掉常见内网目标（SSRF 第一层） */
export function parseTransferUrl(raw: string): { origin: string; token: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw errors.badRequest("链接格式不正确");
  }
  if (url.protocol !== "https:") throw errors.badRequest("只支持 https 链接");
  if (url.username || url.password) throw errors.badRequest("链接不能包含凭据");
  if (url.port && url.port !== "443") throw errors.badRequest("只支持 443 端口");
  if (PRIVATE_HOST.test(url.hostname)) throw errors.badRequest("不允许转存到内网地址");
  const m = /^\/t\/([A-Za-z0-9_-]{16,64})\/?$/.exec(url.pathname);
  if (!m) throw errors.badRequest("不是有效的 MStor 转存链接");
  return { origin: url.origin, token: m[1] };
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new HttpError(502, "TRANSFER_SOURCE_ERROR", `来源实例返回 ${res.status}`);
  return res.json();
}

/** 目标实例写入前校验来源确实是 MStor 且协议兼容 */
export async function probeSource(origin: string): Promise<{ instance: string }> {
  let meta: { app?: string; protocol?: number; instance?: string };
  try {
    meta = (await fetchJson(`${origin}/api/meta`, PROBE_TIMEOUT_MS)) as typeof meta;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, "TRANSFER_SOURCE_UNREACHABLE", "无法访问来源实例");
  }
  if (meta.app !== "mstor" || meta.protocol !== 1) {
    throw new HttpError(400, "TRANSFER_SOURCE_UNSUPPORTED", "来源不是兼容的 MStor 实例");
  }
  return { instance: String(meta.instance ?? new URL(origin).host) };
}

async function fetchManifest(origin: string, token: string): Promise<ManifestBody> {
  let body: ManifestBody;
  try {
    body = (await fetchJson(`${origin}/api/t/${token}/manifest`, PROBE_TIMEOUT_MS)) as ManifestBody;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, "TRANSFER_SOURCE_UNREACHABLE", "无法读取来源清单");
  }
  if (body.app !== "mstor" || body.protocol !== 1 || !Array.isArray(body.items) || !body.items.length) {
    throw new HttpError(400, "TRANSFER_MANIFEST_INVALID", "来源清单不合法");
  }
  if (body.items.length > MAX_TRANSFER_ITEMS) {
    throw new HttpError(413, "TRANSFER_TOO_LARGE", `对象超过 ${MAX_TRANSFER_ITEMS} 项，请分批转存`);
  }
  if (body.items[0]?.path !== "") throw new HttpError(400, "TRANSFER_MANIFEST_INVALID", "来源清单缺少根对象");
  return body;
}

export async function createImportJob(
  env: ImportEnv,
  workspaceId: string,
  userId: string,
  parentId: string,
  rawUrl: string,
): Promise<ImportJobRow> {
  const { origin, token } = parseTransferUrl(rawUrl);
  const self = new URL(env.PUBLIC_URL).host;
  if (new URL(origin).host === self) throw errors.badRequest("同实例请直接使用转存按钮");
  const parent = await resolveParent(env.DB, workspaceId, parentId);
  if (!parent || !parent.is_dir) throw errors.notFound();

  await probeSource(origin);
  const manifest = await fetchManifest(origin, token);
  const items = manifest.items!;
  const bytes = items.reduce((sum, it) => sum + (it.isDir ? 0 : (it.size ?? 0)), 0);
  await assertQuota(env.DB, workspaceId, bytes);
  await assertGlobalBudget(env, bytes);

  const id = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO import_jobs (id, workspace_id, user_id, parent_id, source_kind, source_origin, source_token,
       status, total_items, manifest, mapping, cursor, created_at, updated_at)
     VALUES (?1,?2,?3,?4,'remote',?5,?6,'pending',?7,?8,'{}',0,?9,?9)`,
  )
    .bind(id, workspaceId, userId, parent.id, origin, token, items.length, JSON.stringify(items), now)
    .run();
  await recordAudit(env.DB, {
    workspaceId,
    actorId: userId,
    action: "transfer.import_remote",
    resourceType: "import_job",
    resourceId: id,
    meta: { origin, items: items.length, bytes },
    category: "security",
    severity: "warn",
  });
  return (await env.DB.prepare("SELECT * FROM import_jobs WHERE id = ?1").bind(id).first<ImportJobRow>())!;
}

interface MappingEntry {
  id: string;
  path: string;
}

function jobUpdate(env: StorageEnv, job: ImportJobRow): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE import_jobs SET status=?2, done_items=?3, failed_items=?4, mapping=?5, cursor=?6, error=?7,
       updated_at=?8, finished_at=?9 WHERE id=?1`,
  ).bind(
    job.id,
    job.status,
    job.done_items,
    job.failed_items,
    job.mapping,
    job.cursor,
    job.error,
    Date.now(),
    job.finished_at,
  );
}

export async function advanceImportJob(
  env: StorageEnv,
  jobId: string,
  limit = IMPORT_ITEMS_PER_TICK,
): Promise<{ job: ImportJobRow; processed: number; done: boolean }> {
  const job = await env.DB.prepare("SELECT * FROM import_jobs WHERE id = ?1").bind(jobId).first<ImportJobRow>();
  if (!job) throw errors.notFound();
  if (job.status === "done" || job.status === "cancelled" || job.status === "failed") {
    return { job, processed: 0, done: true };
  }
  if (job.status === "pending") {
    job.status = "running";
    await env.DB.prepare("UPDATE import_jobs SET status='running', updated_at=?2 WHERE id=?1").bind(job.id, Date.now()).run();
  }

  const items = JSON.parse(job.manifest ?? "[]") as TransferManifestItem[];
  const mapping = JSON.parse(job.mapping ?? "{}") as Record<string, MappingEntry>;
  const backend = await activeBackend(env);
  const parent = await resolveParent(env.DB, job.workspace_id, job.parent_id);
  if (!parent || !parent.is_dir) {
    job.status = "failed";
    job.error = "目标目录不存在";
    job.finished_at = Date.now();
    await jobUpdate(env, job).run();
    return { job, processed: 0, done: true };
  }

  let processed = 0;
  for (let i = job.cursor; i < items.length && processed < limit; i += 1) {
    const item = items[i]!;
    try {
      if (item.isDir) {
        const parentEntry = item.parent === null ? { id: parent.id, path: childPath(parent) } : mapping[item.parent];
        if (!parentEntry) throw new Error("父目录未创建");
        const id = crypto.randomUUID();
        const name = item.parent === null ? await uniqueName(env.DB, job.workspace_id, parent.id, item.name) : item.name;
        const path = `${parentEntry.path}${parentEntry.id}/`;
        await env.DB.prepare(
          "INSERT INTO nodes (id, workspace_id, created_by, parent_id, path, name, is_dir, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,1,?7,?7)",
        )
          .bind(id, job.workspace_id, job.user_id, parentEntry.id, path, name, Date.now())
          .run();
        mapping[item.path] = { id, path };
      } else {
        const parentEntry = item.parent === null ? { id: parent.id, path: childPath(parent) } : mapping[item.parent];
        if (!parentEntry) throw new Error("父目录未创建");
        const size = item.size ?? 0;
        await assertQuota(env.DB, job.workspace_id, size);
        await assertGlobalBudget(env, size);
        const res = await fetch(`${job.source_origin}/api/t/${job.source_token}/objects/${item.id}`, {
          signal: AbortSignal.timeout(OBJECT_TIMEOUT_MS),
        });
        if (!res.ok || !res.body) throw new Error(`来源对象读取失败：${res.status}`);
        const id = crypto.randomUUID();
        const key = `${job.workspace_id}/${id}`;
        const put = await backend.provider.put(key, res.body, {
          contentType: item.mime ?? undefined,
          contentLength: size,
        });
        const name = item.parent === null ? await uniqueName(env.DB, job.workspace_id, parent.id, item.name) : item.name;
        const path = `${parentEntry.path}${parentEntry.id}/`;
        await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO nodes (id, workspace_id, created_by, parent_id, path, name, is_dir, r2_key, backend_id, size, mime, sha256, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,0,?7,?8,?9,?10,?11,?12,?12)",
          ).bind(id, job.workspace_id, job.user_id, parentEntry.id, path, name, put.key, backend.id, put.size, item.mime, item.sha256, Date.now()),
          env.DB.prepare("UPDATE workspaces SET used_bytes = used_bytes + ?1 WHERE id = ?2").bind(put.size, job.workspace_id),
          storageDeltaStmt(env.DB, job.workspace_id, { active: put.size }),
        ]);
        mapping[item.path] = { id, path };
      }
      job.done_items += 1;
      processed += 1;
    } catch (e) {
      job.failed_items += 1;
      job.error = e instanceof Error ? e.message : String(e);
      processed += 1;
      // 配额/预算不足不是单点失败：继续推进只会把剩余项全部打失败，直接终止作业
      if (e instanceof HttpError && (e.status === 403 || e.status === 507)) {
        job.status = "failed";
        job.finished_at = Date.now();
        job.cursor = i + 1;
        break;
      }
    }
    job.cursor = i + 1;
  }

  job.mapping = JSON.stringify(mapping);
  if (job.cursor >= items.length) {
    job.status = "done";
    job.finished_at = Date.now();
  } else {
    job.status = "running";
  }
  await jobUpdate(env, job).run();
  return { job, processed, done: job.status === "done" };
}

export async function cancelImportJob(env: StorageEnv, workspaceId: string, jobId: string, actorId: string): Promise<ImportJobRow> {
  const job = await env.DB.prepare("SELECT * FROM import_jobs WHERE id = ?1 AND workspace_id = ?2")
    .bind(jobId, workspaceId)
    .first<ImportJobRow>();
  if (!job) throw errors.notFound();
  if (job.status === "done") return job;
  job.status = "cancelled";
  job.finished_at = Date.now();
  await jobUpdate(env, job).run();
  await recordAudit(env.DB, {
    workspaceId,
    actorId,
    action: "transfer.import_cancel",
    resourceType: "import_job",
    resourceId: job.id,
    meta: { done: job.done_items, failed: job.failed_items },
    category: "security",
    severity: "warn",
  });
  return job;
}

/** cron：推进所有 pending/running 作业各一批 */
export async function advanceImportJobs(env: StorageEnv): Promise<number> {
  const { results } = await env.DB.prepare(
    "SELECT id FROM import_jobs WHERE status IN ('pending','running') ORDER BY created_at LIMIT 3",
  ).all<{ id: string }>();
  let processed = 0;
  for (const row of results) {
    try {
      const res = await advanceImportJob(env, row.id);
      processed += res.processed;
    } catch (e) {
      console.warn("advanceImportJobs 失败", row.id, e);
    }
  }
  return processed;
}
