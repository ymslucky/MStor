import type { Node } from "../api/types";
import type { DirTreeRow } from "../api/nodes";

/** 新浏览器自己的数据模型：排序、过滤、目录树展开、选择区间。不依赖旧组件的任何实现。 */

export type SortKey = "name" | "size" | "time";
export type SortDir = "asc" | "desc";
export interface SortState {
  key: SortKey;
  dir: SortDir;
}
export type TypeFilter = "all" | "image" | "video" | "doc" | "dir";
export type TimeFilter = "all" | "today" | "7d" | "30d";

export const DEFAULT_SORT: SortState = { key: "name", dir: "asc" };

export function compareNodes(a: Node, b: Node, sort: SortState): number {
  // 文件夹永远优先：混合排序会让人找不到目录
  if (a.is_dir !== b.is_dir) return b.is_dir - a.is_dir;
  const sign = sort.dir === "asc" ? 1 : -1;
  if (sort.key === "size") {
    const d = (a.size ?? 0) - (b.size ?? 0);
    if (d !== 0) return d * sign;
  } else if (sort.key === "time") {
    const d = a.updated_at - b.updated_at;
    if (d !== 0) return d * sign;
  }
  return a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true, sensitivity: "base" }) * sign;
}

export function kindOf(n: Node): "dir" | "image" | "video" | "doc" | "other" {
  if (n.is_dir) return "dir";
  const m = (n.mime ?? "").toLowerCase();
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("video/")) return "video";
  if (
    m.startsWith("text/") ||
    m.startsWith("application/pdf") ||
    m.startsWith("application/json") ||
    m.startsWith("application/msword") ||
    m.includes("officedocument") ||
    m.includes("spreadsheet") ||
    m.includes("presentation")
  ) {
    return "doc";
  }
  return "other";
}

export function matchesType(n: Node, filter: TypeFilter): boolean {
  if (filter === "all") return true;
  if (filter === "dir") return n.is_dir === 1;
  return kindOf(n) === filter;
}

export function matchesTime(n: Node, filter: TimeFilter, now = Date.now()): boolean {
  if (filter === "all") return true;
  const span = filter === "today" ? 86_400_000 : filter === "7d" ? 7 * 86_400_000 : 30 * 86_400_000;
  return now - n.updated_at <= span;
}

export function matchesName(n: Node, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || n.name.toLowerCase().includes(q);
}

export function applyView(nodes: Node[], opts: { sort: SortState; type: TypeFilter; time: TimeFilter; name: string }): Node[] {
  return nodes
    .filter((n) => matchesType(n, opts.type) && matchesTime(n, opts.time) && matchesName(n, opts.name))
    .sort((a, b) => compareNodes(a, b, opts.sort));
}

/* —— 目录树 —— */

export interface TreeNode {
  id: string;
  name: string;
  depth: number;
  children: TreeNode[];
  truncated?: boolean;
}

/**
 * 服务端返回的是平铺目录（id/parent_id/path）。
 * 顶层判定：parent_id 不在目录集合里（根哨兵行不在返回结果中）。
 */
export function buildTree(rows: DirTreeRow[]): TreeNode[] {
  const ids = new Set(rows.map((r) => r.id));
  const byParent = new Map<string, DirTreeRow[]>();
  const roots: DirTreeRow[] = [];
  for (const row of rows) {
    if (ids.has(row.parent_id)) {
      const list = byParent.get(row.parent_id) ?? [];
      list.push(row);
      byParent.set(row.parent_id, list);
    } else {
      roots.push(row);
    }
  }
  const sortRows = (list: DirTreeRow[]) => list.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true }));
  const build = (row: DirTreeRow, depth: number): TreeNode => ({
    id: row.id,
    name: row.name,
    depth,
    children: sortRows(byParent.get(row.id) ?? []).map((c) => build(c, depth + 1)),
  });
  return sortRows(roots).map((r) => build(r, 0));
}

/** 找从根到目标目录的祖先链（用于自动展开与面包屑兜底） */
export function pathTo(tree: TreeNode[], id: string): TreeNode[] | null {
  for (const node of tree) {
    if (node.id === id) return [node];
    const child = pathTo(node.children, id);
    if (child) return [node, ...child];
  }
  return null;
}

/** 把树按展开集合压平成可见行 */
export function visibleTreeRows(tree: TreeNode[], expanded: ReadonlySet<string>): TreeNode[] {
  const out: TreeNode[] = [];
  const walk = (list: TreeNode[]) => {
    for (const node of list) {
      out.push(node);
      if (node.children.length && expanded.has(node.id)) walk(node.children);
    }
  };
  walk(tree);
  return out;
}
