import { Hono } from "hono";
import type { AppEnv } from "../env";
import { errors, HttpError } from "../lib/errors";
import { encryptSecrets } from "../lib/secrets";
import { auditStmt, recordAudit } from "../lib/audit";
import { requireAdmin } from "../middleware/admin";
import { activeBackend, buildProvider, invalidateBackendCache, resolveBackend, type BackendRow, type StorageEnv } from "../storage/registry";
import { advanceMigrationJob, cancelMigrationJob, createMigrationJob, type StorageJobRow } from "../storage/migrate";
import type { StorageKind } from "../storage/types";

/**
 * 存储管理端点（STORAGE.md §7）。
 *
 * 安全约定：
 * - 全部 requireAdmin；
 * - secrets 只写不读：任何响应都不回传 secrets 或密文；
 * - 删除/激活都要防止把当前挂载或仍有对象的后端移除。
 */
export const storage = new Hono<AppEnv>();

storage.use("*", requireAdmin);

const KINDS: StorageKind[] = ["r2", "s3", "gdrive"];

function asStorageEnv(env: AppEnv["Bindings"]): StorageEnv {
  return env;
}

function publicBackend(row: BackendRow) {
  // 白名单：只暴露 kind/name/active 与 config 的非敏感键
  let config: Record<string, unknown> = {};
  try {
    config = JSON.parse(row.config) as Record<string, unknown>;
  } catch {
    config = {};
  }
  const safeConfig: Record<string, unknown> = {};
  for (const key of ["endpoint", "bucket", "region", "folderId", "authMode", "sharedDriveId"]) {
    if (config[key] !== undefined) safeConfig[key] = config[key];
  }
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    isActive: row.is_active === 1,
    hasSecrets: !!row.secrets,
    config: safeConfig,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseKind(raw: unknown): StorageKind {
  if (typeof raw !== "string" || !KINDS.includes(raw as StorageKind)) throw errors.badRequest("kind 须为 r2 / s3 / gdrive");
  return raw as StorageKind;
}

function validateConfig(kind: StorageKind, config: unknown): Record<string, unknown> {
  if (config === undefined || config === null) return {};
  if (typeof config !== "object" || Array.isArray(config)) throw errors.badRequest("config 须为对象");
  const cfg = config as Record<string, unknown>;
  if (kind === "s3") {
    if (typeof cfg.endpoint !== "string" || !/^https:\/\//.test(cfg.endpoint)) throw errors.badRequest("S3 endpoint 须为 https URL");
    if (typeof cfg.bucket !== "string" || !cfg.bucket) throw errors.badRequest("S3 bucket 必填");
    if (cfg.region !== undefined && typeof cfg.region !== "string") throw errors.badRequest("S3 region 须为字符串");
    if (cfg.pathStyle !== undefined && typeof cfg.pathStyle !== "boolean") throw errors.badRequest("pathStyle 须为布尔值");
  }
  if (kind === "gdrive") {
    for (const key of ["folderId", "sharedDriveId"]) {
      if (cfg[key] !== undefined && typeof cfg[key] !== "string") throw errors.badRequest(`${key} 须为字符串`);
    }
    if (cfg.authMode !== undefined && !["service_account", "refresh_token"].includes(String(cfg.authMode))) {
      throw errors.badRequest("authMode 须为 service_account 或 refresh_token");
    }
  }
  return cfg;
}

function validateSecrets(kind: StorageKind, raw: unknown): Record<string, string> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw errors.badRequest("secrets 须为对象");
  const s = raw as Record<string, unknown>;
  const need = (key: string) => typeof s[key] === "string" && (s[key] as string).length > 0;
  if (kind === "s3") {
    if (!need("accessKeyId") || !need("secretAccessKey")) throw errors.badRequest("S3 凭据不完整");
  }
  if (kind === "gdrive") {
    const saReady = need("clientEmail") && need("privateKey");
    const rtReady = need("clientId") && need("clientSecret") && need("refreshToken");
    if (!saReady && !rtReady) throw errors.badRequest("Google Drive 凭据不完整（service account 或 refresh token）");
  }
  if (kind === "r2") return null; // 绑定型后端不需要凭据
  return Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v === "string")) as Record<string, string>;
}

async function rowOr404(env: AppEnv["Bindings"], id: string): Promise<BackendRow> {
  const row = await env.DB.prepare("SELECT * FROM storage_backends WHERE id = ?1").bind(id).first<BackendRow>();
  if (!row) throw errors.notFound();
  return row;
}

storage.get("/", async (c) => {
  const env = asStorageEnv(c.env);
  const [active, rows, distribution, jobs] = await Promise.all([
    activeBackend(env),
    c.env.DB.prepare("SELECT * FROM storage_backends ORDER BY created_at").all<BackendRow>(),
    c.env.DB.prepare(
      `SELECT COALESCE(backend_id,'r2') AS backendId, COUNT(*) AS objects, COALESCE(SUM(size),0) AS bytes
         FROM nodes WHERE deleted_at IS NULL AND is_dir = 0 GROUP BY 1 ORDER BY objects DESC`,
    ).all<{ backendId: string; objects: number; bytes: number }>(),
    c.env.DB.prepare("SELECT * FROM storage_jobs ORDER BY created_at DESC LIMIT 5").all<StorageJobRow>(),
  ]);
  return c.json({
    active: { id: active.id, kind: active.kind, name: active.name, capabilities: active.provider.capabilities },
    backends: rows.results.map(publicBackend),
    distribution: distribution.results,
    jobs: jobs.results,
    encryptionConfigured: !!c.env.STORAGE_ENC_KEY,
  });
});

storage.post("/backends", async (c) => {
  const body = await c.req.json<{ kind?: unknown; name?: unknown; config?: unknown; secrets?: unknown }>();
  const kind = parseKind(body.kind);
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 64) : "";
  if (!name) throw errors.badRequest("名称必填");
  const config = validateConfig(kind, body.config);
  const secrets = validateSecrets(kind, body.secrets);
  const encrypted = secrets ? await encryptSecrets(JSON.stringify(secrets), c.env.STORAGE_ENC_KEY) : null;
  const id = crypto.randomUUID();
  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO storage_backends (id, kind, name, config, secrets, is_active, created_at, updated_at)
     VALUES (?1,?2,?3,?4,?5,0,?6,?6)`,
  )
    .bind(id, kind, name, JSON.stringify(config), encrypted, now)
    .run();
  invalidateBackendCache(id);
  await recordAudit(c.env.DB, {
    actorId: c.get("selfId"),
    action: "admin.storage_backend_create",
    targetId: id,
    resourceType: "storage_backend",
    resourceId: id,
    meta: { kind, name },
    category: "admin",
    severity: "warn",
    requestId: c.req.header("cf-ray") ?? null,
  });
  return c.json(publicBackend(await rowOr404(c.env, id)), 201);
});

storage.patch("/backends/:id", async (c) => {
  const row = await rowOr404(c.env, c.req.param("id"));
  const body = await c.req.json<{ name?: unknown; config?: unknown; secrets?: unknown }>();
  const sets: string[] = ["updated_at = ?"];
  const binds: unknown[] = [Date.now()];
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim()) throw errors.badRequest("名称不合法");
    sets.push("name = ?");
    binds.push(body.name.trim().slice(0, 64));
  }
  if (body.config !== undefined) {
    sets.push("config = ?");
    binds.push(JSON.stringify(validateConfig(row.kind, body.config)));
  }
  if (body.secrets !== undefined) {
    const secrets = validateSecrets(row.kind, body.secrets);
    sets.push("secrets = ?");
    binds.push(secrets ? await encryptSecrets(JSON.stringify(secrets), c.env.STORAGE_ENC_KEY) : null);
  }
  await c.env.DB.prepare(`UPDATE storage_backends SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, row.id).run();
  invalidateBackendCache(row.id);
  return c.json(publicBackend(await rowOr404(c.env, row.id)));
});

storage.delete("/backends/:id", async (c) => {
  const row = await rowOr404(c.env, c.req.param("id"));
  if (row.is_active === 1) throw new HttpError(409, "STORAGE_BACKEND_ACTIVE", "不能删除当前挂载的后端");
  const { n } = (await c.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM nodes WHERE COALESCE(backend_id,'r2') = ?1",
  ).bind(row.id).first<{ n: number }>())!;
  if (n > 0) throw new HttpError(409, "STORAGE_BACKEND_IN_USE", "该后端仍有对象，请先迁移");
  await c.env.DB.prepare("DELETE FROM storage_backends WHERE id = ?1").bind(row.id).run();
  invalidateBackendCache(row.id);
  await recordAudit(c.env.DB, {
    actorId: c.get("selfId"),
    action: "admin.storage_backend_delete",
    targetId: row.id,
    resourceType: "storage_backend",
    resourceId: row.id,
    meta: { kind: row.kind, name: row.name },
    category: "admin",
    severity: "warn",
    requestId: c.req.header("cf-ray") ?? null,
  });
  return c.json({ ok: true });
});

storage.post("/backends/:id/activate", async (c) => {
  const row = await rowOr404(c.env, c.req.param("id"));
  // 先验一次可用性：激活一个连不上的后端会让所有上传失败
  const provider = await buildProvider(asStorageEnv(c.env), row);
  await provider.head("__mstor_probe__");
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE storage_backends SET is_active = 0, updated_at = ?1 WHERE is_active = 1").bind(Date.now()),
    c.env.DB.prepare("UPDATE storage_backends SET is_active = 1, updated_at = ?1 WHERE id = ?2").bind(Date.now(), row.id),
    auditStmt(c.env.DB, {
      actorId: c.get("selfId"),
      action: "admin.storage_backend_activate",
      targetId: row.id,
      resourceType: "storage_backend",
      resourceId: row.id,
      meta: { kind: row.kind, name: row.name },
      category: "admin",
      severity: "critical",
      requestId: c.req.header("cf-ray") ?? null,
    }),
  ]);
  invalidateBackendCache();
  return c.json({ ok: true, active: row.id });
});

storage.post("/backends/:id/test", async (c) => {
  const row = await rowOr404(c.env, c.req.param("id"));
  try {
    const provider = await buildProvider(asStorageEnv(c.env), row);
    const started = Date.now();
    const head = await provider.head(`__mstor_probe__${Date.now()}`);
    return c.json({ ok: true, reachable: true, latencyMs: Date.now() - started, probeExists: head !== null });
  } catch (e) {
    return c.json({ ok: false, reachable: false, error: e instanceof Error ? e.message : "未知错误" });
  }
});

storage.post("/jobs", async (c) => {
  const { targetBackendId } = await c.req.json<{ targetBackendId?: unknown }>();
  if (typeof targetBackendId !== "string" || !targetBackendId) throw errors.badRequest("targetBackendId 必填");
  const target = await resolveBackend(asStorageEnv(c.env), targetBackendId);
  const job = await createMigrationJob(asStorageEnv(c.env), target.id);
  await recordAudit(c.env.DB, {
    actorId: c.get("selfId"),
    action: "admin.storage_migrate_start",
    targetId: target.id,
    resourceType: "storage_job",
    resourceId: job.id,
    meta: { target: target.id, total: job.total_objects },
    category: "admin",
    severity: "critical",
    requestId: c.req.header("cf-ray") ?? null,
  });
  return c.json(job, 201);
});

storage.get("/jobs", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM storage_jobs ORDER BY created_at DESC LIMIT 20").all<StorageJobRow>();
  return c.json({ jobs: results });
});

storage.get("/jobs/:id", async (c) => {
  const job = await c.env.DB.prepare("SELECT * FROM storage_jobs WHERE id = ?1").bind(c.req.param("id")).first<StorageJobRow>();
  if (!job) throw errors.notFound();
  const failures = await c.env.DB.prepare(
    "SELECT object_key, attempts, last_error, dead_at FROM storage_job_failures WHERE job_id = ?1 ORDER BY updated_at DESC LIMIT 20",
  )
    .bind(job.id)
    .all();
  return c.json({ job, failures: failures.results });
});

storage.post("/jobs/:id/run", async (c) => {
  const result = await advanceMigrationJob(asStorageEnv(c.env), c.req.param("id"));
  return c.json({
    job: result.job,
    processed: result.processed,
    done: result.done,
  });
});

storage.post("/jobs/:id/cancel", async (c) => {
  const job = await cancelMigrationJob(asStorageEnv(c.env), c.req.param("id"));
  await recordAudit(c.env.DB, {
    actorId: c.get("selfId"),
    action: "admin.storage_migrate_cancel",
    targetId: job.target_backend_id,
    resourceType: "storage_job",
    resourceId: job.id,
    meta: { moved: job.moved_objects },
    category: "admin",
    severity: "warn",
    requestId: c.req.header("cf-ray") ?? null,
  });
  return c.json(job);
});
