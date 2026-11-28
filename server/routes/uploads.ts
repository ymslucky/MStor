import { Hono } from "hono";
import type { AppEnv, Env } from "../env";
import { randomId } from "../lib/crypto";
import { errors, HttpError } from "../lib/errors";
import { assertQuota, adjustUsedBytes, childPath, resolveParent, uniqueName, validateNodeName } from "../lib/nodes";
import { isUniqueViolation } from "../lib/sql";
import { assertGlobalBudget, storageDeltaStmt } from "../data/storage";
import { activeBackend, resolveBackend, type StorageEnv } from "../storage/registry";

import { PART_SIZE } from "../lib/constants";
export { PART_SIZE }; // 兼容既有引用方（me.ts 已改为直接从 lib 取）

export const uploads = new Hono<AppEnv>();

interface UploadRow {
  id: string;
  workspace_id: string;
  parent_id: string;
  name: string;
  size: number;
  r2_key: string;
  r2_upload_id: string;
  backend_id: string | null;
}

uploads.post("/", async (c) => {
  const user = c.get("user");
  const { parentId = "", name, size, idempotencyKey: bodyIdem } = await c.req.json<{ parentId?: string; name: string; size: number; mime?: string; idempotencyKey?: string }>();
  const safeName = validateNodeName(name);
  if (!Number.isFinite(size) || size <= 0) throw errors.badRequest("参数不合法");
  const limit = Number(c.env.SMALL_FILE_LIMIT);
  if (!Number.isFinite(limit)) throw new Error("SMALL_FILE_LIMIT 未配置或非法");
  if (size <= limit) throw errors.badRequest("小文件请使用直传接口");
  const parent = await resolveParent(c.env.DB, c.get("workspace").id, parentId);
  if (!parent || !parent.is_dir) throw errors.notFound();
  // 幂等：同一个 Key 重复 init 返回同一会话（客户端刷新/重试不会产生第二个 multipart、也不会重复占预算）
  const idem = (c.req.header("idempotency-key") ?? bodyIdem ?? "").trim();
  if (idem) {
    const existing = await c.env.DB.prepare(
      "SELECT id FROM uploads WHERE workspace_id = ?1 AND idempotency_key = ?2 AND status = 'pending'",
    ).bind(c.get("workspace").id, idem).first<{ id: string }>();
    if (existing) return c.json({ uploadId: existing.id, partSize: PART_SIZE, resumed: true }, 200);
  }
  await assertGlobalBudget(c.env, size);
  await assertQuota(c.env.DB, c.get("workspace").id, size, Number(c.env.DEFAULT_QUOTA_BYTES));
  const id = randomId();
  const key = `${c.get("workspace").id}/${id}`;
  // 分片写入当前挂载后端（ADR-0009）；Drive 的 create 会预建文件并返回 resumable 会话
  const backend = await activeBackend(c.env);
  const { uploadId } = await backend.provider.multipart.create(key, { contentLength: size });
  await c.env.DB.prepare(
    "INSERT INTO uploads (id, workspace_id, owner_id, parent_id, name, size, r2_key, r2_upload_id, backend_id, idempotency_key, status, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'pending',?11,?11)"
  ).bind(id, c.get("workspace").id, user.id, parent.id, safeName, size, key, uploadId, backend.id, idem || null, Date.now()).run();
  return c.json({ uploadId: id, partSize: PART_SIZE }, 201);
});

uploads.get("/", async (c) => {
  // 未完成的大文件会话：刷新/换页后前端据此恢复进度（分片状态在客户端 IndexedDB，这里只给会话元数据）
  const { results } = await c.env.DB.prepare(
    `SELECT id, name, size, mime, status, created_at, updated_at FROM uploads
     WHERE workspace_id = ?1 AND owner_id = ?2 AND status IN ('pending','completing')
     ORDER BY created_at DESC LIMIT 100`,
  ).bind(c.get("workspace").id, c.get("user").id).all();
  return c.json({ uploads: results, partSize: PART_SIZE });
});

uploads.post("/:id/part-urls", async (c) => {
  const user = c.get("user");
  const { partNumbers } = await c.req.json<{ partNumbers: number[] }>();
  if (!Array.isArray(partNumbers) || !partNumbers.length || partNumbers.length > 1000 || partNumbers.some((n) => !Number.isInteger(n) || n < 1 || n > 10000))
    throw errors.badRequest("partNumbers 不合法");
  const row = await c.env.DB.prepare("SELECT * FROM uploads WHERE id = ?1 AND owner_id = ?2 AND status = 'pending'")
    .bind(c.req.param("id"), user.id).first<UploadRow>();
  if (!row) throw errors.notFound();
  const backend = await resolveBackend(c.env, row.backend_id);
  const parts = await Promise.all(
    partNumbers.map(async (partNumber) => {
      const offset = (partNumber - 1) * PART_SIZE;
      const length = Math.min(PART_SIZE, row.size - offset);
      const part = await backend.provider.multipart.presignPart({
        key: row.r2_key,
        uploadId: row.r2_upload_id,
        partNumber,
        offset,
        length,
        totalSize: row.size,
      });
      return { partNumber, ...part };
    }),
  );
  // 兼容既有契约：urls 仍是字符串数组；额外头（Drive 的 Content-Range）按同下标给出
  // 不能并行的后端（Drive resumable）由前端按顺序发；这里显式告知，避免客户端猜测
  return c.json({
    urls: parts.map((p) => p.url),
    partHeaders: parts.map((p) => p.headers ?? null),
    parallel: backend.provider.capabilities.parallelParts,
  });
});

uploads.post("/:id/complete", async (c) => {
  const user = c.get("user");
  const { parts, mime, sha256 } = await c.req.json<{
    parts?: { partNumber: number; etag: string }[]; mime?: string; sha256?: string;
  }>();
  if (parts !== undefined && (!Array.isArray(parts) || parts.length > 10000)) throw errors.badRequest("parts 不合法");
  // S3/R2 ETag 是带双引号的 32 位 hex；白名单校验同时挡住 XML 注入
  if (parts?.some((p) => !/^"[0-9a-f]{32}"$/i.test(p.etag))) throw errors.badRequest("etag 不合法");
  if (sha256 !== undefined && !/^[0-9a-f]{64}$/i.test(sha256)) throw errors.badRequest("sha256 不合法");
  const row = await c.env.DB.prepare("SELECT * FROM uploads WHERE id = ?1 AND owner_id = ?2 AND status = 'pending'")
    .bind(c.req.param("id"), user.id).first<UploadRow>();
  if (!row) throw errors.notFound();
  const backend = await resolveBackend(c.env, row.backend_id);
  const sorted = parts ? [...parts].sort((a, b) => a.partNumber - b.partNumber) : undefined;
  const completed = await backend.provider.multipart.complete(row.r2_key, row.r2_upload_id, sorted);
  // 硬校验：分片路径此前信任客户端声明的 size，这里以存储实际大小为准（SECURITY.md §5）
  const actual = await backend.provider.head(completed.key);
  const actualSize = actual?.size ?? completed.size;
  if (actualSize !== row.size) {
    await backend.provider.multipart.abort(completed.key, row.r2_upload_id).catch(() => undefined);
    await c.env.DB.prepare("DELETE FROM uploads WHERE id = ?1").bind(row.id).run();
    throw new HttpError(400, "SIZE_MISMATCH", `文件实际大小 ${actualSize} 与声明 ${row.size} 不符`);
  }
  // 物化路径需要父行（uploads 表只存 parent_id；'' 为历史遗留边界 → 根哨兵行）
  const parent = await resolveParent(c.env.DB, c.get("workspace").id, row.parent_id);
  if (!parent || !parent.is_dir) throw errors.notFound();
  const parentPath = childPath(parent);
  let finalName = await uniqueName(c.env.DB, c.get("workspace").id, parent.id, row.name);
  const now = Date.now();
  const buildBatch = (n: string) => [
    c.env.DB.prepare("UPDATE uploads SET status = 'done' WHERE id = ?1").bind(row.id),
    c.env.DB.prepare(
      "INSERT INTO nodes (id, workspace_id, parent_id, path, name, is_dir, r2_key, backend_id, size, mime, sha256, created_at, updated_at, deleted_at) VALUES (?1,?2,?3,?4,?5,0,?6,?7,?8,?9,?10,?11,?11,NULL)"
    ).bind(row.id, c.get("workspace").id, parent.id, parentPath, n, completed.key, backend.id, actualSize, mime ?? "application/octet-stream",
      sha256 ? sha256.toLowerCase() : null, now),
  ];
  try {
    await c.env.DB.batch(buildBatch(finalName));
  } catch (e) {
    // uniqueName 与 batch 之间并发同名撞唯一索引：换名重试一次（存储上传已完成，无需重传）
    if (!isUniqueViolation(e)) throw e;
    finalName = await uniqueName(c.env.DB, c.get("workspace").id, parent.id, row.name);
    await c.env.DB.batch(buildBatch(finalName));
  }
  await adjustUsedBytes(c.env.DB, c.get("workspace").id, actualSize);
  await storageDeltaStmt(c.env.DB, c.get("workspace").id, { active: actualSize }).run();
  return c.json({ nodeId: row.id, name: finalName }, 201);
});

uploads.delete("/:id", async (c) => {
  const user = c.get("user");
  const row = await c.env.DB.prepare("SELECT * FROM uploads WHERE id = ?1 AND owner_id = ?2 AND status = 'pending'")
    .bind(c.req.param("id"), user.id).first<UploadRow>();
  if (!row) throw errors.notFound();
  const backend = await resolveBackend(c.env, row.backend_id);
  await backend.provider.multipart.abort(row.r2_key, row.r2_upload_id);
  await c.env.DB.prepare("DELETE FROM uploads WHERE id = ?1").bind(row.id).run();
  return c.json({ ok: true });
});

/** cron 清理遗弃的 pending multipart 会话：用户中途放弃（关页/断网）后无人 abort，
 * 存储侧会对已传分片持续计费。超过 24h 的 pending 一律 abort + 删行（PK 扫描，行数=遗弃数）。 */
export async function abortStaleUploads(env: Env): Promise<void> {
  const cutoff = Date.now() - 24 * 3600_000;
  const { results } = await env.DB.prepare(
    "SELECT id, r2_key, r2_upload_id, backend_id FROM uploads WHERE status = 'pending' AND created_at < ?1"
  ).bind(cutoff).all<Pick<UploadRow, "id" | "r2_key" | "r2_upload_id" | "backend_id">>();
  await Promise.all(results.map(async (row) => {
    try {
      const backend = await resolveBackend(env as StorageEnv, row.backend_id);
      await backend.provider.multipart.abort(row.r2_key, row.r2_upload_id);
      await env.DB.prepare("DELETE FROM uploads WHERE id = ?1").bind(row.id).run();
    } catch (e) {
      console.warn("abortStaleUploads: 清理 pending 会话失败", row.id, e);
    }
  }));
}
