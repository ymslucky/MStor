import { Hono } from "hono";
import type { AppEnv } from "../env";
import { randomToken } from "../lib/crypto";
import { errors } from "../lib/errors";
import { getNode, isDescendant } from "../lib/nodes";
import { resolveBackend } from "../storage/registry";
import {
  buildManifestItems,  createTransferLink,
  importSubtreeLocally,
  linkSummary,
  linkTarget,
  listTransferLinks,
  requireActiveLink,
  revokeTransferLink,
  subtreeRows,
  transferUrl,
  MAX_TRANSFER_ITEMS,
} from "../data/transfers";

/** 已登录用户的转存链接管理（ADR-0012） */
export const transfers = new Hono<AppEnv>();

transfers.post("/", async (c) => {
  const { nodeId } = await c.req.json<{ nodeId?: unknown }>();
  if (typeof nodeId !== "string" || !nodeId) throw errors.badRequest("nodeId 必填");
  const token = randomToken(16);
  const link = await createTransferLink(c.env.DB, c.get("workspace").id, c.get("selfId"), nodeId, token);
  return c.json({ id: link.id, token, url: transferUrl(c.env.PUBLIC_URL, token) }, 201);
});

transfers.get("/", async (c) => {
  return c.json({ links: await listTransferLinks(c.env.DB, c.get("workspace").id) });
});

transfers.delete("/:id", async (c) => {
  await revokeTransferLink(c.env.DB, c.get("workspace").id, c.req.param("id"), c.get("selfId"));
  return c.json({ ok: true });
});

/**
 * 登录后可见的链接信息 + 同实例转存。
 * 匿名请求由 accessMiddleware 直接 401；这里不提供任何未登录内容视图。
 */
export const transferAuthed = new Hono<AppEnv>();

transferAuthed.get("/:token", async (c) => {
  const link = await requireActiveLink(c.env.DB, c.req.param("token"));
  const summary = await linkSummary(c.env.DB, link);
  return c.json({
    ...summary,
    mine: link.workspace_id === c.get("workspace").id,
    sameInstance: true,
  });
});

transferAuthed.post("/:token/import", async (c) => {
  const { parentId = "" } = await c.req.json<{ parentId?: string }>().catch(() => ({ parentId: "" }));
  const link = await requireActiveLink(c.env.DB, c.req.param("token"));
  const result = await importSubtreeLocally(c.env.DB, link, c.get("workspace").id, c.get("selfId"), parentId);
  return c.json(result, 201);
});

/** 跨实例协议端点：只认 token，不需要登录态（ADR-0013 §2） */
export const transferProtocol = new Hono<AppEnv>();

transferProtocol.get("/:token/manifest", async (c) => {
  const link = await requireActiveLink(c.env.DB, c.req.param("token"));
  const root = await linkTarget(c.env.DB, link);
  const rows = await subtreeRows(c.env.DB, link.workspace_id, root);
  if (rows.length > MAX_TRANSFER_ITEMS) {
    return c.json(
      { error: { code: "TRANSFER_TOO_LARGE", message: `对象超过 ${MAX_TRANSFER_ITEMS} 项，请分批转存` } },
      413,
    );
  }
  return c.json({
    app: "mstor",
    protocol: 1,
    instance: new URL(c.env.PUBLIC_URL).host,
    root: { name: root.name, isDir: root.is_dir === 1, size: root.size, mime: root.mime },
    items: buildManifestItems(root, rows),
  });
});

transferProtocol.get("/:token/objects/:nodeId", async (c) => {
  const link = await requireActiveLink(c.env.DB, c.req.param("token"));
  const root = await linkTarget(c.env.DB, link);
  const nodeId = c.req.param("nodeId");
  const node = await getNode(c.env.DB, link.workspace_id, nodeId);
  if (!node || node.deleted_at || node.is_dir || !node.r2_key) throw errors.notFound();
  if (node.id !== root.id && !(await isDescendant(c.env.DB, link.workspace_id, root.id, node.id))) {
    throw errors.notFound();
  }
  const { provider } = await resolveBackend(c.env, node.backend_id);
  const rangeHeader = c.req.header("range");
  const m = rangeHeader ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.toLowerCase()) : null;
  const size = node.size ?? 0;
  let range: { offset: number; length?: number } | undefined;
  if (m) {
    const offset = m[1] === "" ? Math.max(0, size - Number(m[2])) : Number(m[1]);
    const length = m[2] === "" ? undefined : Math.min(Number(m[2]) - offset + 1, size - offset);
    if (offset >= size || (length !== undefined && length <= 0)) {
      return c.json({ error: { code: "RANGE_INVALID", message: "Range 越界" } }, 416);
    }
    range = { offset, length };
  }
  const obj = await provider.get(node.r2_key, range);
  if (!obj) throw errors.notFound();
  const headers: Record<string, string> = {
    "content-type": node.mime ?? "application/octet-stream",
    "content-length": String(range?.length ?? size),
    "accept-ranges": "bytes",
    "cache-control": "private, no-store",
    "x-mstor-instance": new URL(c.env.PUBLIC_URL).host,
  };
  if (range) {
    headers["content-range"] = `bytes ${range.offset}-${range.offset + (range.length ?? size - range.offset) - 1}/${size}`;
  }
  return new Response(obj.body, { status: range ? 206 : 200, headers });
});
