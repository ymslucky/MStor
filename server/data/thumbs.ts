import { errors } from "../lib/errors";
import { getNode } from "../lib/nodes";
import { storageDeltaStmt } from "./storage";
import { activeBackend, resolveBackend, type StorageEnv } from "../storage/registry";

/** 缩略图上限：客户端用 Canvas 生成 WebP，256px 宽通常 < 40KB；512KB 足够宽容又防滥用 */
export const MAX_THUMB_BYTES = 512 * 1024;

export function thumbKey(workspaceId: string, nodeId: string): string {
  return `${workspaceId}/${nodeId}.thumb`;
}

/**
 * 写缩略图：小对象写入当前挂载后端，与文件对象一样记录后端指针（ADR-0009）。
 * 同一个 key 覆盖写（节点内容不可变，缩略图自然也不变），只有「从无到有」才计入 thumb_bytes。
 */
export async function putThumb(
  env: StorageEnv,
  workspaceId: string,
  nodeId: string,
  body: ReadableStream | ArrayBuffer,
  contentType: string,
): Promise<{ key: string; bytes: number }> {
  const node = await getNode(env.DB, workspaceId, nodeId);
  if (!node || node.is_dir || node.deleted_at) throw errors.notFound();
  if (!contentType.startsWith("image/")) throw errors.badRequest("缩略图必须是图片");
  const backend = await activeBackend(env);
  const key = thumbKey(workspaceId, nodeId);
  const obj = await backend.provider.put(key, body, { contentType });
  if (obj.size > MAX_THUMB_BYTES) {
    await backend.provider.remove([obj.key]).catch(() => undefined);
    throw errors.badRequest(`缩略图不得超过 ${Math.floor(MAX_THUMB_BYTES / 1024)}KB`);
  }
  const hadThumb = node.thumb_key !== null;
  await env.DB.batch([
    env.DB.prepare("UPDATE nodes SET thumb_key = ?1, thumb_backend_id = ?2, updated_at = ?3 WHERE id = ?4 AND workspace_id = ?5")
      .bind(obj.key, backend.id, Date.now(), nodeId, workspaceId),
    ...(hadThumb ? [] : [storageDeltaStmt(env.DB, workspaceId, { thumb: obj.size })]),
  ]);
  return { key: obj.key, bytes: obj.size };
}

export async function getThumb(
  env: StorageEnv,
  workspaceId: string,
  nodeId: string,
): Promise<{ body: ReadableStream; contentType: string } | null> {
  const node = await getNode(env.DB, workspaceId, nodeId);
  if (!node || !node.thumb_key || node.deleted_at) return null;
  const { provider } = await resolveBackend(env, node.thumb_backend_id ?? null);
  const obj = await provider.get(node.thumb_key);
  if (!obj) return null;
  return { body: obj.body as ReadableStream, contentType: obj.contentType ?? "image/webp" };
}
