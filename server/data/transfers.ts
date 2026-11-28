import { errors, HttpError } from "../lib/errors";
import { assertQuota, childPath, getNode, isDescendant, resolveParent, subtreePrefix, subtreeRange, uniqueName } from "../lib/nodes";
import { storageDeltaStmt } from "./storage";
import { auditStmt } from "../lib/audit";
import type { NodeRow, TransferLinkRow } from "../types";

/**
 * 转存链接（ADR-0012）。
 *
 * 链接是 capability：只回答「是什么、几项、多大」，不含字节流；同实例转存由这里完成整树复制。
 * 跨实例协议端点（manifest / objects）在 routes/transfers.ts，只认 token。
 */

/** 单个链接允许转存的节点上限：超过时提示分批，避免 manifest 撑爆 D1 行与响应体 */
export const MAX_TRANSFER_ITEMS = 2000;

export function transferUrl(publicUrl: string, token: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/t/${token}`;
}

export async function createTransferLink(
  db: D1Database,
  workspaceId: string,
  actorId: string,
  nodeId: string,
  token: string,
): Promise<TransferLinkRow> {
  const node = await getNode(db, workspaceId, nodeId);
  if (!node || node.deleted_at) throw errors.notFound();
  const id = crypto.randomUUID();
  const now = Date.now();
  await db.batch([
    db
      .prepare("INSERT INTO transfer_links (id, workspace_id, node_id, token, created_by, created_at) VALUES (?1,?2,?3,?4,?5,?6)")
      .bind(id, workspaceId, nodeId, token, actorId, now),
    auditStmt(db, {
      workspaceId,
      actorId,
      action: "transfer.create",
      targetId: nodeId,
      resourceType: "transfer_link",
      resourceId: id,
      category: "security",
      severity: "info",
    }),
  ]);
  return (await db.prepare("SELECT * FROM transfer_links WHERE id = ?1").bind(id).first<TransferLinkRow>())!;
}

export async function listTransferLinks(db: D1Database, workspaceId: string) {
  const { results } = await db
    .prepare(
      `SELECT t.id, t.token, t.node_id, t.imports, t.last_import_at, t.created_at, t.revoked_at,
              n.name AS node_name, n.is_dir AS node_is_dir, n.size AS node_size
         FROM transfer_links t JOIN nodes n ON n.id = t.node_id
        WHERE t.workspace_id = ?1
        ORDER BY t.created_at DESC`,
    )
    .bind(workspaceId)
    .all();
  return results;
}

export async function revokeTransferLink(db: D1Database, workspaceId: string, id: string, actorId: string): Promise<void> {
  const res = await db
    .prepare(
      `UPDATE transfer_links SET revoked_at = ?1
        WHERE id = ?2 AND revoked_at IS NULL
          AND node_id IN (SELECT id FROM nodes WHERE workspace_id = ?3)`,
    )
    .bind(Date.now(), id, workspaceId)
    .run();
  if (!res.meta.changes) throw errors.notFound();
  await auditStmt(db, {
    workspaceId,
    actorId,
    action: "transfer.revoke",
    targetId: id,
    resourceType: "transfer_link",
    resourceId: id,
    category: "security",
    severity: "warn",
  }).run();
}

/** 活跃链接；撤销/不存在一律 null（调用方统一 404，不泄露存在性） */
export async function findActiveLink(db: D1Database, token: string): Promise<TransferLinkRow | null> {
  const row = await db
    .prepare("SELECT * FROM transfer_links WHERE token = ?1 AND revoked_at IS NULL")
    .bind(token)
    .first<TransferLinkRow>();
  return row ?? null;
}

export async function requireActiveLink(db: D1Database, token: string): Promise<TransferLinkRow> {
  const link = await findActiveLink(db, token);
  if (!link) throw errors.notFound();
  return link;
}

/** 链接指向的对象必须是活跃节点（源侧删除后链接立即失效） */
export async function linkTarget(db: D1Database, link: TransferLinkRow): Promise<NodeRow> {
  const node = await getNode(db, link.workspace_id, link.node_id);
  if (!node || node.deleted_at) throw errors.notFound();
  return node;
}

export interface LinkSummary {
  root: Pick<NodeRow, "id" | "name" | "is_dir" | "size" | "mime">;
  items: number;
  bytes: number;
}

export async function linkSummary(db: D1Database, link: TransferLinkRow): Promise<LinkSummary> {
  const root = await linkTarget(db, link);
  if (!root.is_dir) {
    return { root: pick(root), items: 1, bytes: root.size ?? 0 };
  }
  const { lo, hi } = subtreeRange(subtreePrefix(root));
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS items, COALESCE(SUM(size), 0) AS bytes FROM nodes
        WHERE workspace_id = ?1 AND deleted_at IS NULL AND (id = ?2 OR (path >= ?3 AND path < ?4))`,
    )
    .bind(link.workspace_id, root.id, lo, hi)
    .first<{ items: number; bytes: number }>();
  return { root: pick(root), items: row?.items ?? 1, bytes: row?.bytes ?? 0 };
}

function pick(n: NodeRow) {
  return { id: n.id, name: n.name, is_dir: n.is_dir, size: n.size, mime: n.mime };
}

/** 子树行（父先于子）：path 升序保证父节点先出现，用于 manifest 与复制 */
export async function subtreeRows(db: D1Database, workspaceId: string, root: NodeRow): Promise<NodeRow[]> {
  if (!root.is_dir) return [root];
  const { lo, hi } = subtreeRange(subtreePrefix(root));
  const { results } = await db
    .prepare(
      `SELECT * FROM nodes
        WHERE workspace_id = ?1 AND deleted_at IS NULL AND (id = ?2 OR (path >= ?3 AND path < ?4))
        ORDER BY path ASC, name ASC`,
    )
    .bind(workspaceId, root.id, lo, hi)
    .all<NodeRow>();
  return results;
}

/** 子树内相对父路径：根为 ""，子项为 "dir" / "dir/sub" */
export function relativePath(root: NodeRow, row: NodeRow): string {
  if (row.id === root.id) return "";
  const prefix = subtreePrefix(root);
  return row.path.startsWith(prefix) ? row.path.slice(prefix.length).replace(/\/$/, "") : row.name;
}

export interface TransferManifestItem {
  id: string;
  name: string;
  /** 相对链接根的路径：根为 ""，子项为 "dir" / "dir/sub" */
  path: string;
  /** 父项路径：根为 null，根的直系子项为 "" */
  parent: string | null;
  isDir: boolean;
  size: number | null;
  mime: string | null;
  sha256: string | null;
}

/**
 * manifest 条目：父先于子（rows 已按 path 升序）。
 * path 用名字链而不是 node id 链，目标实例重建目录树时不需要回查源实例。
 */
export function buildManifestItems(root: NodeRow, rows: NodeRow[]): TransferManifestItem[] {
  const relById = new Map<string, string>();
  const items: TransferManifestItem[] = [];
  for (const row of rows) {
    if (row.id === root.id) {
      relById.set(row.id, "");
      items.push({ id: row.id, name: row.name, path: "", parent: null, isDir: row.is_dir === 1, size: row.size, mime: row.mime, sha256: row.sha256 });
      continue;
    }
    const parentRel = relById.get(row.parent_id);
    if (parentRel === undefined) continue; // 断链数据：跳过而不是写半个 manifest
    const rel = parentRel === "" ? row.name : `${parentRel}/${row.name}`;
    relById.set(row.id, rel);
    items.push({ id: row.id, name: row.name, path: rel, parent: parentRel, isDir: row.is_dir === 1, size: row.size, mime: row.mime, sha256: row.sha256 });
  }
  return items;
}

export interface ImportResult {
  nodeId: string;
  name: string;
  imported: number;
  bytes: number;
}

/**
 * 同实例转存：把源子树复制到目标 workspace 的 parentId 下。
 * 对象引用（r2_key/backend_id）保持不变——同一实例内不复制字节，按逻辑字节计配额。
 */
export async function importSubtreeLocally(
  db: D1Database,
  link: TransferLinkRow,
  targetWorkspaceId: string,
  actorId: string,
  parentId: string,
): Promise<ImportResult> {
  const root = await linkTarget(db, link);
  const parent = await resolveParent(db, targetWorkspaceId, parentId);
  if (!parent || !parent.is_dir) throw errors.notFound();
  // 自己转存自己：目标目录若在源子树内会复制出递归嵌套，直接拒绝（跨 workspace 不存在这个关系）
  if (link.workspace_id === targetWorkspaceId && (await isDescendant(db, link.workspace_id, root.id, parent.id))) {
    throw errors.badRequest("不能转存到源目录自身或其子目录");
  }
  const rows = await subtreeRows(db, link.workspace_id, root);
  if (rows.length > MAX_TRANSFER_ITEMS) {
    throw new HttpError(413, "TRANSFER_TOO_LARGE", `对象超过 ${MAX_TRANSFER_ITEMS} 项，请分批转存`);
  }
  const bytes = rows.reduce((sum, r) => sum + (r.is_dir ? 0 : (r.size ?? 0)), 0);
  if (bytes > 0) await assertQuota(db, targetWorkspaceId, bytes);

  const rootName = await uniqueName(db, targetWorkspaceId, parent.id, root.name);
  const mapping = new Map<string, { id: string; path: string }>();
  const rootPath = childPath(parent);
  const newRootId = crypto.randomUUID();
  mapping.set(root.id, { id: newRootId, path: rootPath });

  const now = Date.now();
  const insert = db.prepare(
    "INSERT INTO nodes (id, workspace_id, created_by, parent_id, path, name, is_dir, r2_key, backend_id, size, mime, sha256, thumb_key, thumb_backend_id, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?15)",
  );
  const stmts: D1PreparedStatement[] = [
    insert.bind(
      newRootId, targetWorkspaceId, actorId, parent.id, rootPath, rootName, root.is_dir,
      root.r2_key, root.backend_id, root.size, root.mime, root.sha256, root.thumb_key, root.thumb_backend_id, now,
    ),
  ];
  for (const row of rows) {
    if (row.id === root.id) continue;
    const parentMapping = mapping.get(row.parent_id);
    if (!parentMapping) continue; // 异常数据：跳过断链，不写出半棵树
    const id = crypto.randomUUID();
    const path = `${parentMapping.path}${parentMapping.id}/`;
    mapping.set(row.id, { id, path });
    stmts.push(
      insert.bind(
        id, targetWorkspaceId, actorId, parentMapping.id, path, row.name, row.is_dir,
        row.r2_key, row.backend_id, row.size, row.mime, row.sha256, row.thumb_key, row.thumb_backend_id, now,
      ),
    );
  }
  stmts.push(
    db.prepare("UPDATE workspaces SET used_bytes = used_bytes + ?1 WHERE id = ?2").bind(bytes, targetWorkspaceId),
    storageDeltaStmt(db, targetWorkspaceId, { active: bytes }),
    db.prepare("UPDATE transfer_links SET imports = imports + 1, last_import_at = ?1 WHERE id = ?2").bind(now, link.id),
    auditStmt(db, {
      workspaceId: targetWorkspaceId,
      actorId,
      action: "transfer.import",
      targetId: link.node_id,
      resourceType: "transfer_link",
      resourceId: link.id,
      meta: { sourceWorkspace: link.workspace_id, items: rows.length, bytes },
      category: "security",
      severity: "info",
    }),
  );
  await db.batch(stmts);
  return { nodeId: newRootId, name: rootName, imported: rows.length, bytes };
}

/** 目标实例拉取来源实例的对象字节：按节点所属后端读取 */
export async function readObjectForTransfer(db: D1Database, workspaceId: string, nodeId: string) {
  const node = await getNode(db, workspaceId, nodeId);
  if (!node || node.deleted_at || node.is_dir || !node.r2_key) return null;
  return node;
}
