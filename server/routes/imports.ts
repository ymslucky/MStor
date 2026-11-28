import { Hono } from "hono";
import type { AppEnv } from "../env";
import { errors } from "../lib/errors";
import { advanceImportJob, cancelImportJob, createImportJob } from "../data/imports";
import type { ImportJobRow } from "../types";

/** 跨实例转存作业管理（ADR-0013）：创建、查看、推进、取消 */
export const imports = new Hono<AppEnv>();

/** 对外视图：不暴露来源 token、manifest 与内部 mapping（它们只属于服务端） */
function publicJob(job: ImportJobRow) {
  return {
    id: job.id,
    parentId: job.parent_id,
    sourceOrigin: job.source_origin,
    status: job.status,
    totalItems: job.total_items,
    doneItems: job.done_items,
    failedItems: job.failed_items,
    cursor: job.cursor,
    error: job.error,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
    finishedAt: job.finished_at,
  };
}

imports.post("/", async (c) => {
  const { url, parentId = "" } = await c.req.json<{ url?: unknown; parentId?: unknown }>();
  if (typeof url !== "string" || !url.trim()) throw errors.badRequest("请提供转存链接");
  if (typeof parentId !== "string") throw errors.badRequest("parentId 不合法");
  const job = await createImportJob(c.env, c.get("workspace").id, c.get("selfId"), parentId, url);
  return c.json(publicJob(job), 201);
});

imports.get("/", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM import_jobs WHERE workspace_id = ?1 ORDER BY created_at DESC LIMIT 20",
  )
    .bind(c.get("workspace").id)
    .all<ImportJobRow>();
  return c.json({ jobs: results.map(publicJob) });
});

imports.get("/:id", async (c) => {
  const job = await c.env.DB.prepare("SELECT * FROM import_jobs WHERE id = ?1 AND workspace_id = ?2")
    .bind(c.req.param("id"), c.get("workspace").id)
    .first<ImportJobRow>();
  if (!job) throw errors.notFound();
  return c.json(publicJob(job));
});

imports.post("/:id/run", async (c) => {
  const job = await c.env.DB.prepare("SELECT * FROM import_jobs WHERE id = ?1 AND workspace_id = ?2")
    .bind(c.req.param("id"), c.get("workspace").id)
    .first<ImportJobRow>();
  if (!job) throw errors.notFound();
  const res = await advanceImportJob(c.env, job.id);
  return c.json({ job: publicJob(res.job), processed: res.processed, done: res.done });
});

imports.delete("/:id", async (c) => {
  const job = await cancelImportJob(c.env, c.get("workspace").id, c.req.param("id"), c.get("selfId"));
  return c.json(publicJob(job));
});
