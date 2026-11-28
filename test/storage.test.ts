import { env, fetchMock, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { decryptSecrets, encryptSecrets } from "../server/lib/secrets";
import { activeBackend, resolveBackend } from "../server/storage/registry";
import { sweepOrphanObjects } from "../server/data/trash";
import { seedNode, seedUser, sessionHeaders, workspaceOf } from "./helpers";

/**
 * 存储层测试（ADR-0009 / ADR-0010 / STORAGE.md）：
 * 凭据加密、默认后端回退、挂载切换、以及端到端迁移（搬对象 → 切指针 → 旧 key 进孤儿队列 → 清扫）。
 */

const S3_ORIGIN = "https://s3.test";
const TEST_KEY = "dGVzdC1zdG9yYWdlLWtleS0zMi1ieXRlcy1sb25nISE=";
const json = { "content-type": "application/json" };

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => fetchMock.deactivate());

function mockS3PutAndHead(size: number) {
  fetchMock.get(S3_ORIGIN).intercept({ method: "PUT", path: /^\/out\/.+/ }).reply(200, "");
  fetchMock.get(S3_ORIGIN).intercept({ method: "HEAD", path: /^\/out\/.+/ }).reply(200, undefined, {
    headers: { "content-length": String(size) },
  });
}

describe("凭据加密", () => {
  test("往返可解密，且密文不含明文", async () => {
    const secret = JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s3cr3t" });
    const cipher = await encryptSecrets(secret, TEST_KEY);
    expect(cipher).not.toContain("s3cr3t");
    expect(cipher.startsWith("v1.")).toBe(true);
    expect(await decryptSecrets(cipher, TEST_KEY)).toBe(secret);
  });

  test("密钥错误时拒绝解密（不返回残缺明文）", async () => {
    const cipher = await encryptSecrets("x", TEST_KEY);
    await expect(decryptSecrets(cipher, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")).rejects.toThrow();
  });

  test("未配置主密钥时拒绝加密", async () => {
    await expect(encryptSecrets("x", undefined)).rejects.toMatchObject({ code: "STORAGE_KEY_MISSING" });
  });
});

describe("后端注册表", () => {
  test("没有挂载行时回退隐式默认 R2 后端", async () => {
    const backend = await activeBackend(env);
    expect(backend.id).toBe("r2");
    expect(backend.kind).toBe("r2");
    expect(backend.provider.capabilities.multipart).toBe(true);
  });

  test("未挂载的后端可解析，但 active 仍是默认后端", async () => {
    const u = await seedUser({ platform_admin: 1 });
    const created = await SELF.fetch("https://example.com/api/me/admin/storage/backends", {
      method: "POST",
      headers: { ...(await sessionHeaders(u)), ...json },
      body: JSON.stringify({
        kind: "s3",
        name: "外部 S3",
        config: { endpoint: S3_ORIGIN, bucket: "out" },
        secrets: { accessKeyId: "AKIA", secretAccessKey: "s3cr3t" },
      }),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as Record<string, unknown>;
    expect(body.hasSecrets).toBe(true);
    // 响应里绝不能出现凭据或密文
    expect(JSON.stringify(body)).not.toContain("s3cr3t");
    expect(JSON.stringify(body)).not.toContain("v1.");

    const resolved = await resolveBackend(env, String(body.id));
    expect(resolved.kind).toBe("s3");
    expect((await activeBackend(env)).id).toBe("r2");
  });
});

describe("挂载切换", () => {
  test("激活后新的小文件写入目标后端，节点记录后端指针", async () => {
    const u = await seedUser({ platform_admin: 1 });
    const headers = await sessionHeaders(u);
    const created = await SELF.fetch("https://example.com/api/me/admin/storage/backends", {
      method: "POST",
      headers: { ...headers, ...json },
      body: JSON.stringify({
        kind: "s3",
        name: "外部 S3",
        config: { endpoint: S3_ORIGIN, bucket: "out" },
        secrets: { accessKeyId: "AKIA", secretAccessKey: "s3cr3t" },
      }),
    });
    const backend = (await created.json()) as { id: string };

    fetchMock.get(S3_ORIGIN).intercept({ method: "HEAD", path: /__mstor_probe__/ }).reply(404);
    const activated = await SELF.fetch(`https://example.com/api/me/admin/storage/backends/${backend.id}/activate`, {
      method: "POST",
      headers,
    });
    expect(activated.status).toBe(200);
    expect((await activeBackend(env)).id).toBe(backend.id);

    mockS3PutAndHead(1024);
    const upload = await SELF.fetch("https://example.com/api/files/upload?name=a.txt&parentId=", {
      method: "PUT",
      headers: { ...headers, "content-type": "text/plain" },
      body: "hello",
    });
    expect(upload.status).toBe(201);

    const wsId = await workspaceOf(u.id);
    const row = await env.DB.prepare(
      "SELECT backend_id, r2_key FROM nodes WHERE workspace_id = ?1 AND name = 'a.txt'",
    )
      .bind(wsId)
      .first<{ backend_id: string | null; r2_key: string }>();
    expect(row?.backend_id).toBe(backend.id);
    expect(row?.r2_key).toBeTruthy();
  });
});

describe("迁移作业", () => {
  test("搬对象 → 切指针 → 旧 key 进孤儿队列 → 清扫删除", async () => {
    const u = await seedUser({ platform_admin: 1 });
    const headers = await sessionHeaders(u);
    const wsId = await workspaceOf(u.id);

    // 源对象在默认 R2 后端
    const oldKey = `${wsId}/legacy-object`;
    const payload = new TextEncoder().encode("hello storage migration");
    await env.BUCKET.put(oldKey, payload);
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", payload))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const node = await seedNode({ owner_id: u.id, r2_key: oldKey, size: payload.byteLength, sha256: digest, mime: "text/plain" });

    const created = await SELF.fetch("https://example.com/api/me/admin/storage/backends", {
      method: "POST",
      headers: { ...headers, ...json },
      body: JSON.stringify({
        kind: "s3",
        name: "归档 S3",
        config: { endpoint: S3_ORIGIN, bucket: "out" },
        secrets: { accessKeyId: "AKIA", secretAccessKey: "s3cr3t" },
      }),
    });
    const target = (await created.json()) as { id: string };

    const jobRes = await SELF.fetch("https://example.com/api/me/admin/storage/jobs", {
      method: "POST",
      headers: { ...headers, ...json },
      body: JSON.stringify({ targetBackendId: target.id }),
    });
    expect(jobRes.status).toBe(201);
    const job = (await jobRes.json()) as { id: string; source_backend_id: string };
    expect(job.source_backend_id).toBe("r2");

    fetchMock.get(S3_ORIGIN).intercept({ method: "PUT", path: /^\/out\/.+/ }).reply(200, "");
    fetchMock.get(S3_ORIGIN).intercept({ method: "HEAD", path: /^\/out\/.+/ }).reply(200, undefined, {
      headers: { "content-length": String(payload.byteLength) },
    });

    const run = await SELF.fetch(`https://example.com/api/me/admin/storage/jobs/${job.id}/run`, {
      method: "POST",
      headers,
    });
    expect(run.status).toBe(200);
    const result = (await run.json()) as { processed: number; job: { status: string } };
    expect(result.processed).toBe(1);
    expect(result.job.status).toBe("done");

    const moved = await env.DB.prepare("SELECT r2_key, backend_id FROM nodes WHERE id = ?1")
      .bind(node.id)
      .first<{ r2_key: string; backend_id: string }>();
    expect(moved?.backend_id).toBe(target.id);
    expect(moved?.r2_key).not.toBe(oldKey);

    const orphan = await env.DB.prepare("SELECT r2_key, backend_id FROM orphan_objects WHERE r2_key = ?1")
      .bind(oldKey)
      .first<{ r2_key: string; backend_id: string }>();
    expect(orphan?.backend_id).toBe("r2");

    // 宽限期 0：旧 key 已无引用，应被物理删除
    expect(await sweepOrphanObjects(env, 0)).toBe(1);
    expect(await env.BUCKET.head(oldKey)).toBeNull();
  });
});
