import { adjustUsedBytes } from "../lib/nodes";
import { randomId } from "../lib/crypto";
import { invalidateBackendCache, resolveBackend, type ResolvedBackend, type StorageEnv } from "./registry";
import { DEFAULT_BACKEND_ID } from "./types";

/**
 * 迁移作业引擎（ADR-0010）。
 *
 * 单位是「对象组」：同一后端内被多个节点共享的同一 key 只搬一次，指针一次切完。
 * 单组流程：source.get → target.put → 校验 → 单 batch 切指针 → 旧 key 入 orphan_objects。
 * 作业幂等：重复执行同一组只会覆盖目标对象并重复切换同一指针。
 */

/** 单次推进的组数上限：每组约 2 次存储调用 + 2-3 条 D1，控制在免费子请求预算内 */
export const GROUPS_PER_TICK = 4;

/** 读取候选节点的窗口大小：要大于组数×共享倍数，避免一次只取到 4 行却含 1 组 */
const NODE_WINDOW = 40;

/** 小对象全量哈希校验上限；更大的对象只校验 size（见 STORAGE.md §6） */
export const HASH_LIMIT_BYTES = 16 * 1024 * 1024;

const MAX_ATTEMPTS = 3;

export type JobStatus = "pending" | "running" | "paused" | "cancelled" | "done" | "failed";

export interface StorageJobRow {
  id: string;
  source_backend_id: string;
  target_backend_id: string;
  status: JobStatus;
  total_objects: number;
  moved_objects: number;
  moved_bytes: number;
  failed_objects: number;
  cursor_created_at: number | null;
  cursor_id: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

interface Candidate {
  id: string;
  workspace_id: string;
  r2_key: string;
  backend_id: string | null;
  thumb_key: string | null;
  thumb_backend_id: string | null;
  size: number | null;
  sha256: string | null;
  mime: string | null;
  created_at: number;
}

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function backendKey(backendId: string | null): string {
  return backendId ?? DEFAULT_BACKEND_ID;
}

export async function createMigrationJob(env: StorageEnv, targetBackendId: string): Promise<StorageJobRow> {
  const target = await resolveBackend(env, targetBackendId);
  // 源 = 除目标外的其他后端；当前实现按「某个具体源」建作业，默认取隐含 R2 与既有指针分布中最多的那个
  const sourceId = await dominantSourceBackend(env, target.id);
  const { n } = (await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM nodes WHERE deleted_at IS NULL AND is_dir = 0 AND r2_key IS NOT NULL AND COALESCE(backend_id,'r2') = ?1",
  )
    .bind(sourceId)
    .first<{ n: number }>())!;
  const now = Date.now();
  const id = randomId();
  await env.DB.prepare(
    `INSERT INTO storage_jobs (id, source_backend_id, target_backend_id, status, total_objects, created_at, updated_at)
     VALUES (?1,?2,?3,'pending',?4,?5,?5)`,
  )
    .bind(id, sourceId, target.id, n, now)
    .run();
  return (await env.DB.prepare("SELECT * FROM storage_jobs WHERE id = ?1").bind(id).first<StorageJobRow>())!;
}

/** 迁移源：优先取与目标不同的、持有对象最多的后端（隐含 R2 用 id 'r2' 表示） */
async function dominantSourceBackend(env: StorageEnv, targetId: string): Promise<string> {
  const { results } = await env.DB.prepare(
    "SELECT COALESCE(backend_id,'r2') AS backend_id, COUNT(*) AS n FROM nodes WHERE deleted_at IS NULL AND is_dir = 0 AND r2_key IS NOT NULL GROUP BY 1 ORDER BY n DESC",
  ).all<{ backend_id: string; n: number }>();
  const candidate = results.find((r) => r.backend_id !== targetId);
  return candidate?.backend_id ?? DEFAULT_BACKEND_ID;
}

async function loadJob(env: StorageEnv, jobId: string): Promise<StorageJobRow> {
  const row = await env.DB.prepare("SELECT * FROM storage_jobs WHERE id = ?1").bind(jobId).first<StorageJobRow>();
  if (!row) {
    const e = new Error("迁移作业不存在") as Error & { status: number; code: string };
    e.status = 404;
    e.code = "NOT_FOUND";
    throw e;
  }
  return row;
}

function jobUpdate(env: StorageEnv, job: StorageJobRow): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE storage_jobs SET status=?2, moved_objects=?3, moved_bytes=?4, failed_objects=?5,
       cursor_created_at=?6, cursor_id=?7, error=?8, updated_at=?9, finished_at=?10 WHERE id=?1`,
  ).bind(
    job.id,
    job.status,
    job.moved_objects,
    job.moved_bytes,
    job.failed_objects,
    job.cursor_created_at,
    job.cursor_id,
    job.error,
    Date.now(),
    job.finished_at,
  );
}

async function recordFailure(env: StorageEnv, jobId: string, backendId: string, objectKey: string, message: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO storage_job_failures (job_id, backend_id, object_key, attempts, last_error, updated_at)
     VALUES (?1,?2,?3,1,?4,?5)
     ON CONFLICT(job_id, object_key) DO UPDATE SET
       attempts = storage_job_failures.attempts + 1,
       last_error = excluded.last_error,
       dead_at = CASE WHEN storage_job_failures.attempts + 1 >= ?6 THEN ?5 ELSE storage_job_failures.dead_at END,
       updated_at = excluded.updated_at`,
  )
    .bind(jobId, backendId, objectKey, message, now, MAX_ATTEMPTS)
    .run();
}

/** 推进一批；返回本批实际处理的对象组数。done=true 表示已到游标末尾 */
export async function advanceMigrationJob(
  env: StorageEnv,
  jobId: string,
  limit = GROUPS_PER_TICK,
): Promise<{ job: StorageJobRow; processed: number; done: boolean }> {
  const job = await loadJob(env, jobId);
  if (job.status === "done" || job.status === "cancelled" || job.status === "failed") {
    return { job, processed: 0, done: true };
  }

  const source = await resolveBackend(env, job.source_backend_id);
  const target = await resolveBackend(env, job.target_backend_id);
  if (source.id === target.id) {
    job.status = "failed";
    job.error = "源与目标后端相同";
    job.finished_at = Date.now();
    await jobUpdate(env, job).run();
    return { job, processed: 0, done: true };
  }

  const { results } = await env.DB.prepare(
    `SELECT id, workspace_id, r2_key, backend_id, thumb_key, thumb_backend_id, size, sha256, mime, created_at
       FROM nodes
      WHERE deleted_at IS NULL AND is_dir = 0 AND r2_key IS NOT NULL
        AND COALESCE(backend_id,'r2') = ?1
        AND (?2 IS NULL OR created_at > ?2 OR (created_at = ?2 AND id > ?3))
      ORDER BY created_at, id
      LIMIT ?4`,
  )
    .bind(job.source_backend_id, job.cursor_created_at, job.cursor_id, NODE_WINDOW)
    .all<Candidate>();

  if (!results.length) {
    job.status = "done";
    job.finished_at = Date.now();
    await jobUpdate(env, job).run();
    invalidateBackendCache();
    return { job, processed: 0, done: true };
  }

  // 按对象 key 分组（同一 key 的多个引用一次搬完）
  const groups = new Map<string, Candidate[]>();
  for (const row of results) {
    const list = groups.get(row.r2_key);
    if (list) list.push(row);
    else groups.set(row.r2_key, [row]);
  }

  let processed = 0;
  let lastNode: Candidate | null = null;
  for (const [oldKey, rows] of groups) {
    if (processed >= limit) break;
    const first = rows[0];
    const size = first.size ?? 0;
    const newKey = `${first.workspace_id}/${randomId()}`;
    try {
      if (await isDead(env, job.id, oldKey)) {
        lastNode = rows[rows.length - 1];
        continue;
      }
      await moveGroup(env, source, target, first, oldKey, newKey, size);
      job.moved_objects += 1;
      job.moved_bytes += size * rows.length;
      processed += 1;
    } catch (e) {
      job.failed_objects += 1;
      await recordFailure(env, job.id, source.id, oldKey, e instanceof Error ? e.message : String(e));
    }
    lastNode = rows[rows.length - 1];
  }

  if (lastNode) {
    job.cursor_created_at = lastNode.created_at;
    job.cursor_id = lastNode.id;
  }
  const exhausted = groups.size <= processed && results.length < NODE_WINDOW;
  job.status = exhausted ? "done" : "running";
  if (job.status === "done") job.finished_at = Date.now();
  await jobUpdate(env, job).run();
  invalidateBackendCache();
  return { job, processed, done: job.status === "done" };
}

async function isDead(env: StorageEnv, jobId: string, objectKey: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT dead_at FROM storage_job_failures WHERE job_id = ?1 AND object_key = ?2")
    .bind(jobId, objectKey)
    .first<{ dead_at: number | null }>();
  return !!row?.dead_at;
}

/** 搬迁一组：读 → 写 → 校验 → 切指针 → 旧 key 入孤儿队列 */
async function moveGroup(
  env: StorageEnv,
  source: ResolvedBackend,
  target: ResolvedBackend,
  first: Candidate,
  oldKey: string,
  newKey: string,
  size: number,
): Promise<void> {
  const src = await source.provider.get(oldKey);
  if (!src) throw new Error("源对象不存在");

  let movedKey: string;
  let movedSize: number;
  if (size <= HASH_LIMIT_BYTES) {
    const buf = await new Response(src.body).arrayBuffer();
    if (first.sha256) {
      const digest = await sha256Hex(buf);
      if (digest !== first.sha256.toLowerCase()) throw new Error("sha256 校验失败");
    }
    const put = await target.provider.put(newKey, buf, {
      contentType: first.mime ?? undefined,
      contentLength: buf.byteLength,
    });
    movedKey = put.key;
    movedSize = put.size;
    if (movedSize !== buf.byteLength) throw new Error("写入字节数与源不一致");
  } else {
    const put = await target.provider.put(newKey, src.body, {
      contentType: first.mime ?? undefined,
      contentLength: size,
    });
    movedKey = put.key;
    movedSize = put.size;
    if (movedSize !== size) throw new Error(`写入大小不一致：${movedSize}/${size}`);
  }

  // 指针切换：一次性覆盖该 key 的全部引用
  await env.DB.prepare(
    `UPDATE nodes SET r2_key = ?1, backend_id = ?2
      WHERE r2_key = ?3 AND COALESCE(backend_id,'r2') = ?4`,
  )
    .bind(movedKey, target.id, oldKey, source.id)
    .run();

  await env.DB.prepare(
    "INSERT OR REPLACE INTO orphan_objects (r2_key, workspace_id, backend_id, queued_at) VALUES (?1,?2,?3,?4)",
  )
    .bind(oldKey, first.workspace_id, source.id, Date.now())
    .run();

  // 缩略图跟随搬迁（同一节点组只处理一次）
  const thumbKey = first.thumb_key;
  if (thumbKey && backendKey(first.thumb_backend_id) === source.id) {
    const thumb = await source.provider.get(thumbKey);
    if (thumb) {
      const buf = await new Response(thumb.body).arrayBuffer();
      const put = await target.provider.put(`${first.workspace_id}/${randomId()}.thumb`, buf, {
        contentType: thumb.contentType,
        contentLength: buf.byteLength,
      });
      await env.DB.prepare(
        "UPDATE nodes SET thumb_key = ?1, thumb_backend_id = ?2 WHERE thumb_key = ?3 AND COALESCE(thumb_backend_id,'r2') = ?4",
      )
        .bind(put.key, target.id, thumbKey, source.id)
        .run();
      await env.DB.prepare(
        "INSERT OR REPLACE INTO orphan_objects (r2_key, workspace_id, backend_id, queued_at) VALUES (?1,?2,?3,?4)",
      )
        .bind(thumbKey, first.workspace_id, source.id, Date.now())
        .run();
    }
  }
}

export async function cancelMigrationJob(env: StorageEnv, jobId: string): Promise<StorageJobRow> {
  const job = await loadJob(env, jobId);
  if (job.status === "done") return job;
  job.status = "cancelled";
  job.finished_at = Date.now();
  await jobUpdate(env, job).run();
  return job;
}

/** cron 入口：推进所有 running/pending 作业各一批 */
export async function advanceRunningJobs(env: StorageEnv): Promise<number> {
  const { results } = await env.DB.prepare(
    "SELECT id FROM storage_jobs WHERE status IN ('pending','running') ORDER BY created_at LIMIT 3",
  ).all<{ id: string }>();
  let processed = 0;
  for (const row of results) {
    try {
      const res = await advanceMigrationJob(env, row.id);
      processed += res.processed;
    } catch (e) {
      console.warn("advanceRunningJobs 失败", row.id, e);
    }
  }
  return processed;
}

export { adjustUsedBytes };
