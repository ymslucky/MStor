import { expect, test } from "vitest";
import { buildManifestItems, MAX_TRANSFER_ITEMS } from "../server/data/transfers";
import { parseTransferUrl } from "../server/data/imports";
import type { NodeRow } from "../server/types";

/** 纯函数：跨实例转存的 URL 解析（SSRF 第一层）与 manifest 构建 */
const TOKEN = "abcdefghijklmnop1234";

function node(over: Partial<NodeRow> & { id: string }): NodeRow {
  return {
    workspace_id: "w1",
    created_by: "u1",
    parent_id: "r1",
    path: "/r1/",
    name: over.id,
    is_dir: 0,
    r2_key: null,
    backend_id: null,
    size: null,
    mime: null,
    sha256: null,
    content_version: 1,
    thumb_key: null,
    thumb_backend_id: null,
    width: null,
    height: null,
    taken_at: null,
    created_at: 1,
    updated_at: 1,
    deleted_at: null,
    ...over,
  };
}

test("parseTransferUrl：接受 https 的 /t/<token>", () => {
  expect(parseTransferUrl(`https://example.com/t/${TOKEN}`)).toEqual({
    origin: "https://example.com",
    token: TOKEN,
  });
  expect(parseTransferUrl(`https://example.com/t/${TOKEN}/`).token).toBe(TOKEN);
});

test("parseTransferUrl：拒绝 http、IP 字面量、内网、异常端口与非法路径", () => {
  const bad = [
    `http://example.com/t/${TOKEN}`,
    `https://127.0.0.1/t/${TOKEN}`,
    `https://10.0.0.5/t/${TOKEN}`,
    `https://192.168.1.10/t/${TOKEN}`,
    `https://localhost/t/${TOKEN}`,
    `https://example.com:8443/t/${TOKEN}`,
    `https://example.com/s/${TOKEN}`,
    "https://example.com/t/short",
    "not a url",
  ];
  for (const url of bad) {
    expect(() => parseTransferUrl(url), url).toThrow();
  }
});

test("buildManifestItems：父先于子，path 用名字链，根 parent 为 null", () => {
  const root = node({ id: "root", name: "album", is_dir: 1, path: "/r1/" });
  const dir = node({ id: "d1", name: "sub", is_dir: 1, parent_id: "root", path: "/r1/root/" });
  const file = node({ id: "f1", name: "a.txt", parent_id: "d1", path: "/r1/root/d1/", size: 5 });
  const items = buildManifestItems(root, [root, dir, file]);
  expect(items.map((i) => [i.path, i.parent, i.isDir])).toEqual([
    ["", null, true],
    ["sub", "", true],
    ["sub/a.txt", "sub", false],
  ]);
  expect(items[2]!.size).toBe(5);
});

test("MAX_TRANSFER_ITEMS 是明确的实现上限", () => {
  expect(MAX_TRANSFER_ITEMS).toBe(2000);
});
