import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

/**
 * 设计反模式的自动化护栏（Desktop 世界，DESIGN.md §Materials）：
 * 材质模糊只允许出现在 index.css 的结构类里（.sidebar-material / .toolbar / .titlebar），
 * 实现里不得随手加 `backdrop-blur`；hover 位移/缩放、spring、渐变工具类同样禁止。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BANNED: { pattern: RegExp; reason: string }[] = [
  { pattern: /hover:-?translate/, reason: "禁止 hover 位移" },
  { pattern: /group-hover:scale/, reason: "禁止 hover 缩放" },
  { pattern: /active:scale/, reason: "禁止 active 缩放" },
  { pattern: /backdrop-blur/, reason: "禁止随手加模糊：材质只在 index.css 的结构类中" },
  { pattern: /--ease-spring/, reason: "禁止 spring 曲线" },
  { pattern: /bg-gradient-to/, reason: "禁止渐变背景工具类（桌面底由 .desktop 定义）" },
];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) return walk(full);
    return /.(tsx?|css)$/.test(entry) ? [full] : [];
  });
}

test("UI 实现不包含 OpenDesign 反模式", () => {
  const files = walk(ROOT).filter(
    (f) => !f.includes(".test.") && !f.endsWith("pages/DesignPage.tsx"),
  );
  const violations: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const { pattern, reason } of BANNED) {
      if (pattern.test(text)) violations.push(`${path.relative(ROOT, file)}: ${reason}`);
    }
  }
  expect(violations).toEqual([]);
});

test("材质模糊集中在 index.css 的三个结构类里", () => {
  const css = readFileSync(path.join(ROOT, "index.css"), "utf8");
  const selectors = [".sidebar-material", ".toolbar", ".titlebar"];
  for (const selector of selectors) {
    const start = css.indexOf(selector);
    expect(start, `${selector} 缺失`).toBeGreaterThan(-1);
  }
  // 实现文件里不允许出现 backdrop-filter（只允许定义在 index.css）
  const offenders = walk(ROOT)
    .filter((f) => f.endsWith(".tsx") || f.endsWith(".ts"))
    .filter((f) => !f.includes(".test."))
    .filter((f) => readFileSync(f, "utf8").includes("backdrop-filter"));
  expect(offenders).toEqual([]);
});
