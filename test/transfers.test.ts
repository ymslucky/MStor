import { env, fetchMock, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, test } from "vitest";
import { seedNode, seedUser, sessionHeaders, workspaceOf } from "./helpers";
import type { UserRow } from "../server/types";

/**
 * 转存（ADR-0012 / ADR-0013）：
 * 链接是 capability——匿名可见 manifest 但不可见用户态信息；同实例整树复制；跨实例服务端拉取。
 */

const REMOTE = "https://remote.test";
const TOKEN = "abcdefghijklmnop1234";
const json = { "content-type": "application/json" };

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => fetchMock.deactivate());

async function createLink(user: UserRow, nodeId: string): Promise<{ id: string; token: string }> {
  const res = await SELF.fetch("https://example.com/api/transfers", {
    method: "POST",
    headers: { ...(await sessionHeaders(user)), ...json },
    body: JSON.stringify({ nodeId }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; token: string };
}

test("匿名只能拿到 manifest 与对象字节，拿不到链接归属信息", async () => {
  const u = await seedUser();
  const ws = await workspaceOf(u.id);
  const file = await seedNode({ owner_id: u.id, name: "a.txt", size: 5, mime: "text/plain", r2_key: `${ws}/obj-1` });
  await env.BUCKET.put(`${ws}/obj-1`, new TextEncoder().encode("hello"));
  const link = await createLink(u, file.id);

  const info = await SELF.fetch(`https://example.com/api/t/${link.token}`);
  expect(info.status).toBe(401);

  const manifest = await SELF.fetch(`https://example.com/api/t/${link.token}/manifest`);
  expect(manifest.status).toBe(200);
  const body = (await manifest.json()) as { app: string; protocol: number; items: { id: string; path: string }[] };
  expect(body.app).toBe("mstor");
  expect(body.items).toHaveLength(1);
  expect(body.items[0]!.path).toBe("");

  const obj = await SELF.fetch(`https://example.com/api/t/${link.token}/objects/${file.id}`);
  expect(obj.status).toBe(200);
  expect(await obj.text()).toBe("hello");

  // 链接之外的对象不可通过该 token 读取
  const other = await seedNode({ owner_id: u.id, name: "b.txt", size: 1, r2_key: `${ws}/obj-2` });
  const denied = await SELF.fetch(`https://example.com/api/t/${link.token}/objects/${other.id}`);
  expect(denied.status).toBe(404);
});

test("同实例转存整棵目录：结构、配额与撤销", async () => {
  const owner = await seedUser();
  const other = await seedUser();
  const dir = await seedNode({ owner_id: owner.id, name: "album", is_dir: 1 });
  await seedNode({ owner_id: owner.id, name: "a.jpg", parent_id: dir.id, size: 10, mime: "image/jpeg", r2_key: "k-a" });
  await seedNode({ owner_id: owner.id, name: "b.jpg", parent_id: dir.id, size: 20, mime: "image/jpeg", r2_key: "k-b" });
  const link = await createLink(owner, dir.id);

  const imported = await SELF.fetch(`https://example.com/api/t/${link.token}/import`, {
    method: "POST",
    headers: { ...(await sessionHeaders(other)), ...json },
    body: JSON.stringify({ parentId: "" }),
  });
  expect(imported.status).toBe(201);
  const result = (await imported.json()) as { imported: number; bytes: number; name: string };
  expect(result.imported).toBe(3);
  expect(result.bytes).toBe(30);
  expect(result.name).toBe("album");

  const targetWs = await workspaceOf(other.id);
  const rows = await env.DB.prepare("SELECT name, is_dir, size FROM nodes WHERE workspace_id = ?1 AND name <> '' ORDER BY name")
    .bind(targetWs)
    .all<{ name: string; is_dir: number; size: number | null }>();
  expect(rows.results.map((r) => r.name)).toEqual(["a.jpg", "album", "b.jpg"]);
  const used = await env.DB.prepare("SELECT used_bytes FROM workspaces WHERE id = ?1").bind(targetWs).first<{ used_bytes: number }>();
  expect(used?.used_bytes).toBe(30);

  // 撤销后所有入口 404
  const revoke = await SELF.fetch(`https://example.com/api/transfers/${link.id}`, {
    method: "DELETE",
    headers: await sessionHeaders(owner),
  });
  expect(revoke.status).toBe(200);
  const after = await SELF.fetch(`https://example.com/api/t/${link.token}/import`, {
    method: "POST",
    headers: { ...(await sessionHeaders(other)), ...json },
    body: JSON.stringify({ parentId: "" }),
  });
  expect(after.status).toBe(404);
});

test("自己不能把目录转存到它的子目录里", async () => {
  const owner = await seedUser();
  const dir = await seedNode({ owner_id: owner.id, name: "album", is_dir: 1 });
  const sub = await seedNode({ owner_id: owner.id, name: "sub", is_dir: 1, parent_id: dir.id });
  const link = await createLink(owner, dir.id);
  const res = await SELF.fetch(`https://example.com/api/t/${link.token}/import`, {
    method: "POST",
    headers: { ...(await sessionHeaders(owner)), ...json },
    body: JSON.stringify({ parentId: sub.id }),
  });
  expect(res.status).toBe(400);
});

test("跨实例转存：探测实例 → 拉取 manifest → 逐项写入", async () => {
  const u = await seedUser();
  const headers = await sessionHeaders(u);

  fetchMock.get(REMOTE).intercept({ method: "GET", path: "/api/meta" }).reply(200, {
    app: "mstor", protocol: 1, instance: "remote.test", name: "MStor",
  }, { headers: { "content-type": "application/json" } });
  fetchMock.get(REMOTE).intercept({ method: "GET", path: `/api/t/${TOKEN}/manifest` }).reply(200, {
    app: "mstor",
    protocol: 1,
    instance: "remote.test",
    root: { name: "album", isDir: true },
    items: [
      { id: "r", name: "album", path: "", parent: null, isDir: true, size: null, mime: null, sha256: null },
      { id: "f", name: "a.txt", path: "a.txt", parent: "", isDir: false, size: 5, mime: "text/plain", sha256: null },
    ],
  }, { headers: { "content-type": "application/json" } });
  fetchMock.get(REMOTE).intercept({ method: "GET", path: `/api/t/${TOKEN}/objects/f` }).reply(200, "hello", {
    headers: { "content-type": "text/plain" },
  });

  const created = await SELF.fetch("https://example.com/api/imports", {
    method: "POST",
    headers: { ...headers, ...json },
    body: JSON.stringify({ url: `${REMOTE}/t/${TOKEN}`, parentId: "" }),
  });
  expect(created.status).toBe(201);
  const job = (await created.json()) as { id: string; totalItems: number; status: string };
  expect(job.totalItems).toBe(2);

  const run = await SELF.fetch(`https://example.com/api/imports/${job.id}/run`, { method: "POST", headers });
  expect(run.status).toBe(200);
  const result = (await run.json()) as { processed: number; done: boolean };
  expect(result.processed).toBe(2);
  expect(result.done).toBe(true);

  const ws = await workspaceOf(u.id);
  const rows = await env.DB.prepare("SELECT name, is_dir, size FROM nodes WHERE workspace_id = ?1 AND name <> '' ORDER BY name")
    .bind(ws)
    .all<{ name: string; is_dir: number; size: number }>();
  expect(rows.results.map((r) => r.name)).toEqual(["a.txt", "album"]);
  expect(rows.results.find((r) => r.name === "a.txt")?.size).toBe(5);
});

test("跨实例转存拒绝非 MStor 来源与不安全 URL", async () => {
  const u = await seedUser();
  const headers = { ...(await sessionHeaders(u)), ...json };

  const insecure = await SELF.fetch("https://example.com/api/imports", {
    method: "POST", headers, body: JSON.stringify({ url: `http://remote.test/t/${TOKEN}`, parentId: "" }),
  });
  expect(insecure.status).toBe(400);

  const privateHost = await SELF.fetch("https://example.com/api/imports", {
    method: "POST", headers, body: JSON.stringify({ url: `https://127.0.0.1/t/${TOKEN}`, parentId: "" }),
  });
  expect(privateHost.status).toBe(400);

  fetchMock.get(REMOTE).intercept({ method: "GET", path: "/api/meta" }).reply(200, { app: "nextcloud", protocol: 1 });
  const notMstor = await SELF.fetch("https://example.com/api/imports", {
    method: "POST", headers, body: JSON.stringify({ url: `${REMOTE}/t/${TOKEN}`, parentId: "" }),
  });
  expect(notMstor.status).toBe(400);
  expect((await notMstor.json() as { error: { code: string } }).error.code).toBe("TRANSFER_SOURCE_UNSUPPORTED");
});
