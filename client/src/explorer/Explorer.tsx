import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft, ArrowRight, ArrowUp, ChevronDown, ChevronRight, Download, File as FileIcon,
  FileArchive, FileImage, FileText, FileVideo, Folder, FolderOpen, FolderPlus, Info, LayoutGrid, Link2,
  List, Menu as MenuIcon, MoreHorizontal, Move, PanelRight, Pencil, RefreshCw, Search, Trash2, Upload, X,
} from "lucide-react";
import {
  batchDeleteNodes, batchMoveNodes, contentUrl, createDir, deleteNode, moveNode, renameNode,
} from "../api/nodes";
import { searchNodes } from "../api/search";
import { createTransferLink } from "../api/transfers";
import type { Me, Node } from "../api/types";
import { formatBytes, formatDate } from "../lib/format";
import { useUploadQueueActions, useUploadQueueState } from "../hooks/UploadQueueProvider";
import { applyView, buildTree, kindOf, pathTo, visibleTreeRows, type TreeNode } from "./model";
import { useDirHistory, useDirParam, useDirTree, useListing, useSelection, useViewPrefs } from "./useExplorer";
import "./explorer.css";

/** 新文件浏览器：目录树 + 表格/网格 + 排序筛选 + 键盘/多选 + 详情栏 + 搜索面板 + 上传托盘。 */

type SortKey = "name" | "size" | "time";
type DialogState =
  | { kind: "new" }
  | { kind: "rename"; node: Node }
  | { kind: "move"; ids: string[]; label: string }
  | { kind: "delete"; ids: string[]; label: string }
  | { kind: "preview"; node: Node }
  | { kind: "link"; url: string; name: string }
  | null;

function useNotice() {
  const [notice, setNotice] = useState<{ text: string; tone: "info" | "error" } | null>(null);
  const timer = useRef<number | null>(null);
  const show = useCallback((text: string, tone: "info" | "error" = "info") => {
    setNotice({ text, tone });
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setNotice(null), 3200);
  }, []);
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);
  return { notice, show };
}

function iconFor(n: { is_dir: 0 | 1; mime: string | null }, size = 15) {
  if (n.is_dir) return <Folder size={size} strokeWidth={1.7} aria-hidden />;
  const kind = kindOf({ is_dir: 0, mime: n.mime } as Node);
  if (kind === "image") return <FileImage size={size} strokeWidth={1.7} aria-hidden />;
  if (kind === "video") return <FileVideo size={size} strokeWidth={1.7} aria-hidden />;
  if (kind === "doc") return <FileText size={size} strokeWidth={1.7} aria-hidden />;
  if ((n.mime ?? "").includes("zip") || (n.mime ?? "").includes("archive")) return <FileArchive size={size} strokeWidth={1.7} aria-hidden />;
  return <FileIcon size={size} strokeWidth={1.7} aria-hidden />;
}

export default function Explorer({ me }: { me: Me }) {
  const queryClient = useQueryClient();
  const { notice, show } = useNotice();
  const initialDir = useMemo(() => new URLSearchParams(window.location.search).get("dir") ?? "", []);
  const nav = useDirHistory(initialDir);
  useDirParam(nav.current);
  const listing = useListing(nav.current);
  const treeQuery = useDirTree();
  const prefs = useViewPrefs();
  const [nameQuery, setNameQuery] = useState("");
  const [focusIndex, setFocusIndex] = useState(0);
  const [menu, setMenu] = useState<{ x: number; y: number; node?: Node } | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [treeOpen, setTreeOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const uploadState = useUploadQueueState();
  const uploadActions = useUploadQueueActions();

  const nodes = useMemo(() => listing.data?.nodes ?? [], [listing.data]);
  const visible = useMemo(
    () => applyView(nodes, { sort: prefs.sort, type: prefs.type, time: prefs.time, name: nameQuery }),
    [nodes, prefs.sort, prefs.type, prefs.time, nameQuery],
  );
  const order = useMemo(() => visible.map((n) => n.id), [visible]);
  const selection = useSelection(order, nav.current);
  const selectedNodes = useMemo(() => nodes.filter((n) => selection.selected.has(n.id)), [nodes, selection.selected]);
  const inspected = selectedNodes.length === 1 ? selectedNodes[0] : null;
  const tree = useMemo(() => buildTree(treeQuery.data?.dirs ?? []), [treeQuery.data]);
  const treeRows = useMemo(() => visibleTreeRows(tree, expanded), [tree, expanded]);

  // 进入目录时自动展开祖先链，保证树能定位当前目录
  const currentDir = nav.current;
  useEffect(() => {
    if (!currentDir || !tree.length) return;
    const chain = pathTo(tree, currentDir);
    if (!chain) return;
    setExpanded((prev) => {
      const next = new Set(prev);
      for (const step of chain) next.add(step.id);
      return next;
    });
  }, [currentDir, tree]);

  const invalidateFiles = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["files"] });
  }, [queryClient]);

  const openDir = useCallback(
    (id: string) => {
      nav.go(id);
      setFocusIndex(0);
      setTreeOpen(false);
      setMenu(null);
    },
    [nav],
  );

  const openNode = useCallback(
    (node: Node) => {
      setMenu(null);
      if (node.is_dir) openDir(node.id);
      else setDialog({ kind: "preview", node });
    },
    [openDir],
  );

  const idsForAction = useCallback((): string[] => {
    if (selection.selected.size) return [...selection.selected];
    const focused = visible[focusIndex];
    return focused ? [focused.id] : [];
  }, [focusIndex, selection.selected, visible]);

  const download = useCallback((node: Node) => {
    if (node.is_dir) return;
    const a = document.createElement("a");
    a.href = contentUrl(node.id, true);
    a.download = node.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, []);

  const createLink = useCallback(
    async (node: Node) => {
      try {
        const res = await createTransferLink(node.id);
        setDialog({ kind: "link", url: res.url, name: node.name });
      } catch (e) {
        show(e instanceof Error ? e.message : "创建转存链接失败", "error");
      }
    },
    [show],
  );

  const refresh = useCallback(() => {
    void listing.refetch();
    void treeQuery.refetch();
  }, [listing, treeQuery]);

  /* —— 排序 —— */
  const sortBy = (key: SortKey) => prefs.toggleSort(key);
  const sortMark = (key: SortKey) => (prefs.sort.key === key ? (prefs.sort.dir === "asc" ? "↑" : "↓") : "");

  /* —— 键盘 —— */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen(true);
        return;
      }
      if (typing) {
        if (e.key === "Escape") (target as HTMLInputElement).blur();
        return;
      }
      if (paletteOpen || dialog) {
        if (e.key === "Escape") setPaletteOpen(false);
        return;
      }
      const count = visible.length;
      if (e.key === "ArrowDown" || e.key === "j") {
        e.preventDefault();
        setFocusIndex((i) => (count ? Math.min(count - 1, i + 1) : 0));
      } else if (e.key === "ArrowUp" || e.key === "k") {
        e.preventDefault();
        setFocusIndex((i) => Math.max(0, i - 1));
      } else if (e.key === "ArrowRight" && prefs.view === "grid") {
        setFocusIndex((i) => Math.min(count - 1, i + 1));
      } else if (e.key === "ArrowLeft" && prefs.view === "grid") {
        setFocusIndex((i) => Math.max(0, i - 1));
      } else if (e.key === "Enter") {
        const node = visible[focusIndex];
        if (node) openNode(node);
      } else if (e.key === " ") {
        e.preventDefault();
        const node = visible[focusIndex];
        if (node && !node.is_dir) setDialog({ kind: "preview", node });
      } else if (e.key === "F2") {
        e.preventDefault();
        const node = visible[focusIndex];
        if (node) setDialog({ kind: "rename", node });
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        const ids = selection.selected.size ? [...selection.selected] : visible[focusIndex] ? [visible[focusIndex]!.id] : [];
        if (ids.length) setDialog({ kind: "delete", ids, label: ids.length === 1 ? visible.find((n) => n.id === ids[0])?.name ?? "该对象" : `${ids.length} 个对象` });
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        selection.selectAll();
      } else if (e.key === "Escape") {
        selection.clear();
        setMenu(null);
      } else if (e.altKey && e.key === "ArrowLeft") {
        nav.back();
      } else if (e.altKey && e.key === "ArrowRight") {
        nav.forward();
      } else if (e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dialog, focusIndex, nav, openNode, paletteOpen, prefs.view, selection, visible]);

  // 焦点行滚动可见
  useEffect(() => {
    const row = rootRef.current?.querySelector<HTMLElement>(`[data-index="${focusIndex}"]`);
    row?.scrollIntoView?.({ block: "nearest" });
  }, [focusIndex, prefs.view]);

  /* —— 拖拽移动 —— */
  const dragIds = (e: React.DragEvent): string[] => {
    try {
      const raw = e.dataTransfer.getData("application/x-mstor-ids");
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      return [];
    }
  };
  const onDropTo = (e: React.DragEvent, targetId: string) => {
    e.preventDefault();
    setDropTarget(null);
    const ids = dragIds(e);
    if (!ids.length) return;
    const all = nodes.filter((n) => ids.includes(n.id));
    if (all.some((n) => n.id === targetId)) return;
    void batchMoveNodes(ids, targetId)
      .then(() => {
        invalidateFiles();
        selection.clear();
        show(`已移动 ${ids.length} 项`);
      })
      .catch((err) => show(err instanceof Error ? err.message : "移动失败", "error"));
  };

  const onFileDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDropTarget(null);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length) uploadActions.add(files, nav.current);
  };

  const crumbs = listing.data?.breadcrumb ?? [];
  const activeUploads = uploadState.items.filter((i) => i.status === "pending" || i.status === "uploading" || i.status === "error");
  const displayNodes = visible.length > 400 ? visible.slice(Math.max(0, Math.floor(scrollTop / 28) - 10), Math.floor(scrollTop / 28) + 40) : visible;
  const offset = displayNodes.length === visible.length ? 0 : Math.max(0, Math.floor(scrollTop / 28) - 10);

  return (
    <div className="ms-root" ref={rootRef}>
      {/* 顶栏 */}
      <div className="ms-topbar">
        <div className="ms-brand"><span className="ms-brand-dot" aria-hidden />MStor</div>
        <button className="ms-icon-btn" aria-label="返回" disabled={!nav.canBack} onClick={nav.back}><ArrowLeft size={15} aria-hidden /></button>
        <button className="ms-icon-btn" aria-label="前进" disabled={!nav.canForward} onClick={nav.forward}><ArrowRight size={15} aria-hidden /></button>
        <button className="ms-icon-btn" aria-label="上一级" onClick={() => nav.go(crumbs.length > 1 ? crumbs[crumbs.length - 2]!.id : "")}><ArrowUp size={15} aria-hidden /></button>
        <nav className="ms-crumb" aria-label="路径">
          <button onClick={() => nav.go("")} aria-current={crumbs.length === 0 ? "page" : undefined}>全部文件</button>
          {crumbs.map((c, i) => (
            <span key={c.id} style={{ display: "contents" }}>
              <span className="ms-crumb-sep" aria-hidden>›</span>
              <button
                onClick={() => nav.go(c.id)}
                aria-current={i === crumbs.length - 1 ? "page" : undefined}
                title={c.name}
              >
                {c.name}
              </button>
            </span>
          ))}
        </nav>
        <div className="ms-toolbar">
          <label className="ms-search" title="搜索文件（Ctrl/⌘ + K）">
            <Search size={14} aria-hidden />
            <input
              ref={searchRef}
              value={nameQuery}
              onChange={(e) => { setNameQuery(e.target.value); setFocusIndex(0); }}
              placeholder="筛选当前文件夹"
              aria-label="筛选当前文件夹"
            />
            {nameQuery && <button className="ms-icon-btn" style={{ width: 18, height: 18 }} aria-label="清除筛选" onClick={() => setNameQuery("")}><X size={12} aria-hidden /></button>}
          </label>
          <button className="ms-icon-btn ms-hide-mobile" aria-label="全局搜索" onClick={() => setPaletteOpen(true)}><Search size={15} aria-hidden /></button>
          <span className="ms-sep ms-hide-mobile" aria-hidden />
          <button className="ms-icon-btn ms-hide-mobile" aria-label="目录树" aria-pressed={treeOpen} onClick={() => setTreeOpen((v) => !v)}><MenuIcon size={15} aria-hidden /></button>
          <button className="ms-icon-btn ms-hide-mobile" aria-label="详情栏" aria-pressed={inspectorOpen} onClick={() => setInspectorOpen((v) => !v)}><PanelRight size={15} aria-hidden /></button>
          <button className="ms-icon-btn" aria-label="刷新" onClick={refresh}><RefreshCw size={14} aria-hidden /></button>
        </div>
      </div>

      <div className="ms-body">
        {/* 目录树 */}
        <aside className="ms-sidebar" data-open={treeOpen} aria-label="目录树">
          <div className="ms-side-head">
            <FolderOpen size={13} aria-hidden />目录
            <span style={{ marginLeft: "auto" }}>{treeRows.length}</span>
          </div>
          <div className="ms-tree">
            <button className="ms-tree-row" aria-current={nav.current === ""} onClick={() => openDir("")}>
              <span className="ms-tree-caret" aria-hidden />
              <Folder size={13} aria-hidden />
              <span className="ms-tree-name">全部文件</span>
            </button>
            {treeRows.map((row) => (
              <TreeRow
                key={row.id}
                row={row}
                active={nav.current === row.id}
                expanded={expanded.has(row.id)}
                drop={dropTarget === row.id}
                onToggle={() => setExpanded((prev) => {
                  const next = new Set(prev);
                  if (next.has(row.id)) next.delete(row.id); else next.add(row.id);
                  return next;
                })}
                onOpen={() => openDir(row.id)}
                onDragOver={(e) => { if (e.dataTransfer.types.includes("application/x-mstor-ids")) { e.preventDefault(); setDropTarget(row.id); } }}
                onDragLeave={() => setDropTarget((cur) => (cur === row.id ? null : cur))}
                onDrop={(e) => onDropTo(e, row.id)}
              />
            ))}
            {!treeQuery.data?.dirs.length && <div style={{ padding: "8px 10px", color: "var(--ms-ink-3)" }}>{treeQuery.isPending ? "加载目录…" : "还没有子目录"}</div>}
          </div>
        </aside>

        {/* 主区 */}
        <main
          className="ms-main"
          onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
          onDrop={onFileDrop}
          onClick={() => setMenu(null)}
        >
          <div className="ms-filters">
            <button className="ms-icon-btn" aria-label="新建文件夹" title="新建文件夹（Ctrl/⌘ + Shift + N）" onClick={() => setDialog({ kind: "new" })}><FolderPlus size={15} aria-hidden /></button>
            <button className="ms-icon-btn" aria-label="上传文件" onClick={() => fileInput.current?.click()}><Upload size={15} aria-hidden /></button>
            <button className="ms-icon-btn" aria-label="上传文件夹" onClick={() => folderInput.current?.click()}><FolderOpen size={15} aria-hidden /></button>
            <span className="ms-sep" aria-hidden />
            <select className="ms-select" aria-label="类型" value={prefs.type} onChange={(e) => prefs.setType(e.target.value as typeof prefs.type)}>
              <option value="all">全部类型</option>
              <option value="dir">文件夹</option>
              <option value="image">图片</option>
              <option value="video">视频</option>
              <option value="doc">文档</option>
            </select>
            <select className="ms-select" aria-label="修改时间" value={prefs.time} onChange={(e) => prefs.setTime(e.target.value as typeof prefs.time)}>
              <option value="all">全部时间</option>
              <option value="today">今天</option>
              <option value="7d">近 7 天</option>
              <option value="30d">近 30 天</option>
            </select>
            {(nameQuery || prefs.type !== "all" || prefs.time !== "all") && (
              <button className="ms-btn" data-variant="ghost" onClick={() => { setNameQuery(""); prefs.setType("all"); prefs.setTime("all"); }}>清除筛选</button>
            )}
            <span className="ms-count">{visible.length} 项{visible.length !== nodes.length ? ` / ${nodes.length}` : ""}</span>
            <div className="ms-toolbar">
              <button className="ms-icon-btn" aria-label="表格视图" aria-pressed={prefs.view === "table"} onClick={() => prefs.setView("table")}><List size={15} aria-hidden /></button>
              <button className="ms-icon-btn" aria-label="网格视图" aria-pressed={prefs.view === "grid"} onClick={() => prefs.setView("grid")}><LayoutGrid size={15} aria-hidden /></button>
            </div>
          </div>

          {listing.isPending && (
            <div aria-busy="true" style={{ padding: "4px 0" }}>
              {Array.from({ length: 10 }).map((_, i) => (
                <div className="ms-skeleton-row" key={i}>
                  <span className="ms-skeleton" style={{ width: 14, height: 14 }} />
                  <span className="ms-skeleton" style={{ width: `${180 + ((i * 53) % 220)}px` }} />
                  <span className="ms-skeleton" style={{ width: 60, marginLeft: "auto" }} />
                </div>
              ))}
            </div>
          )}

          {listing.isError && (
            <div className="ms-state">
              <Info size={22} aria-hidden />
              <h3>这个文件夹没能打开</h3>
              <p>{listing.error instanceof Error ? listing.error.message : "请检查网络后重试"}</p>
              <div className="ms-state-actions"><button className="ms-btn" onClick={refresh}>重试</button></div>
            </div>
          )}

          {listing.isSuccess && visible.length === 0 && (
            <div className="ms-state">
              <FolderOpen size={24} aria-hidden />
              <h3>{nodes.length ? "没有符合筛选条件的项目" : "这个文件夹是空的"}</h3>
              <p>{nodes.length ? "清除筛选可以看到全部内容。" : "把文件拖到这里，或从上传按钮开始。"}</p>
              <div className="ms-state-actions">
                {nodes.length ? (
                  <button className="ms-btn" onClick={() => { setNameQuery(""); prefs.setType("all"); prefs.setTime("all"); }}>清除筛选</button>
                ) : (
                  <>
                    <button className="ms-btn" data-variant="primary" onClick={() => fileInput.current?.click()}>上传文件</button>
                    <button className="ms-btn" onClick={() => setDialog({ kind: "new" })}>新建文件夹</button>
                  </>
                )}
              </div>
            </div>
          )}

          {listing.isSuccess && visible.length > 0 && prefs.view === "table" && (
            <div className="ms-table-wrap" onScroll={(e) => setScrollTop((e.target as HTMLElement).scrollTop)}>
              <table className="ms-table">
                <colgroup>
                  <col style={{ width: 28 }} /><col style={{ width: 24 }} /><col /><col style={{ width: 104 }} /><col style={{ width: 132 }} /><col style={{ width: 76 }} />
                </colgroup>
                <thead>
                  <tr>
                    <th className="ms-cell-check">
                      <input
                        type="checkbox"
                        aria-label="全选"
                        checked={visible.length > 0 && selectedNodes.length === visible.length}
                        onChange={() => (selectedNodes.length === visible.length ? selection.clear() : selection.selectAll())}
                      />
                    </th>
                    <th aria-label="图标" />
                    <th><button className="ms-th-sort" data-active={prefs.sort.key === "name"} onClick={() => sortBy("name")}>名称<span aria-hidden>{sortMark("name")}</span></button></th>
                    <th style={{ textAlign: "right" }}><button className="ms-th-sort" data-active={prefs.sort.key === "size"} onClick={() => sortBy("size")}>大小<span aria-hidden>{sortMark("size")}</span></button></th>
                    <th><button className="ms-th-sort" data-active={prefs.sort.key === "time"} onClick={() => sortBy("time")}>修改时间<span aria-hidden>{sortMark("time")}</span></button></th>
                    <th aria-label="操作" />
                  </tr>
                </thead>
                <tbody>
                  {offset > 0 && <tr aria-hidden style={{ height: offset * 28 }}><td colSpan={6} /></tr>}
                  {displayNodes.map((node, i) => {
                    const index = offset + i;
                    const selected = selection.selected.has(node.id);
                    return (
                      <tr
                        key={node.id}
                        data-index={index}
                        data-selected={selected}
                        data-focus={index === focusIndex}
                        data-drop={dropTarget === node.id}
                        draggable
                        onDragStart={(e) => {
                          const ids = selected && selection.selected.size > 1 ? [...selection.selected] : [node.id];
                          e.dataTransfer.setData("application/x-mstor-ids", JSON.stringify(ids));
                          e.dataTransfer.effectAllowed = "move";
                        }}
                        onDragOver={(e) => { if (node.is_dir && e.dataTransfer.types.includes("application/x-mstor-ids")) { e.preventDefault(); setDropTarget(node.id); } }}
                        onDragLeave={() => setDropTarget((cur) => (cur === node.id ? null : cur))}
                        onDrop={(e) => { if (node.is_dir) onDropTo(e, node.id); }}
                        onClick={(e) => {
                          setFocusIndex(index);
                          if (node.is_dir && e.detail === 2) return;
                          selection.click(node.id, { shift: e.shiftKey, toggle: e.metaKey || e.ctrlKey });
                        }}
                        onDoubleClick={() => openNode(node)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setFocusIndex(index);
                          if (!selection.selected.has(node.id)) selection.setOne(node.id);
                          setMenu({ x: e.clientX, y: e.clientY, node });
                        }}
                      >
                        <td className="ms-cell-check">
                          <input
                            type="checkbox"
                            aria-label={`选择 ${node.name}`}
                            checked={selected}
                            onChange={() => selection.click(node.id, { toggle: true })}
                            onClick={(e) => e.stopPropagation()}
                          />
                        </td>
                        <td className="ms-cell-icon">{iconFor(node)}</td>
                        <td><span className="ms-cell-name"><span className="ms-name-text" title={node.name}>{node.name}</span></span></td>
                        <td className="ms-cell-size">{node.is_dir ? "—" : formatBytes(node.size)}</td>
                        <td className="ms-cell-time">{formatDate(node.updated_at)}</td>
                        <td className="ms-cell-actions">
                          <span className="ms-row-actions">
                            <button className="ms-icon-btn" aria-label={`更多 ${node.name}`} style={{ width: 22, height: 22 }} onClick={(e) => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom + 4, node }); }}>
                              <MoreHorizontal size={14} aria-hidden />
                            </button>
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {listing.isSuccess && visible.length > 0 && prefs.view === "grid" && (
            <div className="ms-grid" role="list">
              {visible.map((node, index) => {
                const selected = selection.selected.has(node.id);
                return (
                  <button
                    key={node.id}
                    type="button"
                    role="listitem"
                    className="ms-tile"
                    data-index={index}
                    data-selected={selected}
                    data-focus={index === focusIndex}
                    data-drop={dropTarget === node.id}
                    draggable
                    onDragStart={(e) => e.dataTransfer.setData("application/x-mstor-ids", JSON.stringify([node.id]))}
                    onDragOver={(e) => { if (node.is_dir && e.dataTransfer.types.includes("application/x-mstor-ids")) { e.preventDefault(); setDropTarget(node.id); } }}
                    onDragLeave={() => setDropTarget((cur) => (cur === node.id ? null : cur))}
                    onDrop={(e) => { if (node.is_dir) onDropTo(e, node.id); }}
                    onClick={(e) => { setFocusIndex(index); selection.click(node.id, { shift: e.shiftKey, toggle: e.metaKey || e.ctrlKey }); }}
                    onDoubleClick={() => openNode(node)}
                    onContextMenu={(e) => { e.preventDefault(); setFocusIndex(index); if (!selected) selection.setOne(node.id); setMenu({ x: e.clientX, y: e.clientY, node }); }}
                    style={{ textAlign: "left" }}
                  >
                    <span className="ms-tile-thumb">
                      {!node.is_dir && (node.thumb_key || kindOf(node) === "image") ? (
                        <img src={`/api/files/${node.id}/thumb`} alt="" loading="lazy" onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }} />
                      ) : iconFor(node, 22)}
                    </span>
                    <span className="ms-tile-name" title={node.name}>{node.name}</span>
                    <span className="ms-tile-meta">{node.is_dir ? "文件夹" : formatBytes(node.size)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </main>

        {/* 详情栏 */}
        {inspectorOpen && inspected && (
          <aside className="ms-inspector" data-open={inspectorOpen} aria-label="详情">
            <div className="ms-inspect-head">详情<button className="ms-icon-btn ms-inspect-close" aria-label="关闭详情" onClick={() => setInspectorOpen(false)}><X size={13} aria-hidden /></button></div>
            <div className="ms-inspect-body">
              <div className="ms-inspect-name">{inspected.name}</div>
              {!inspected.is_dir && (
                <div className="ms-inspect-preview">
                  {kindOf(inspected) === "image" ? <img src={contentUrl(inspected.id)} alt="" /> : kindOf(inspected) === "video" ? <video src={contentUrl(inspected.id)} controls preload="metadata" /> : <FileIcon size={30} aria-hidden />}
                </div>
              )}
              <dl className="ms-meta">
                <dt>类型</dt><dd>{inspected.is_dir ? "文件夹" : inspected.mime ?? "未知"}</dd>
                <dt>大小</dt><dd>{inspected.is_dir ? "—" : formatBytes(inspected.size)}</dd>
                <dt>修改</dt><dd>{new Date(inspected.updated_at).toLocaleString("zh-CN")}</dd>
                <dt>创建</dt><dd>{new Date(inspected.created_at).toLocaleString("zh-CN")}</dd>
              </dl>
              <div className="ms-inspect-actions">
                {!inspected.is_dir && <button className="ms-btn" onClick={() => download(inspected)}><Download size={13} aria-hidden />下载</button>}
                <button className="ms-btn" onClick={() => setDialog({ kind: "rename", node: inspected })}><Pencil size={13} aria-hidden />重命名</button>
                <button className="ms-btn" onClick={() => setDialog({ kind: "move", ids: [inspected.id], label: inspected.name })}><Move size={13} aria-hidden />移动</button>
                <button className="ms-btn" onClick={() => void createLink(inspected)}><Link2 size={13} aria-hidden />转存</button>
              </div>
            </div>
          </aside>
        )}
      </div>

      {/* 状态栏 */}
      <div className="ms-statusbar">
        <span className="ms-num">{nodes.filter((n) => n.is_dir).length} 个文件夹</span>
        <span aria-hidden>·</span>
        <span className="ms-num">{nodes.filter((n) => !n.is_dir).length} 个文件</span>
        {selection.selected.size > 0 && (<><span aria-hidden>·</span><span>已选 <span className="ms-num">{selection.selected.size}</span> 项</span></>)}
        {activeUploads.length > 0 && (<><span aria-hidden>·</span><span>上传中 <span className="ms-num">{activeUploads.length}</span></span></>)}
        <span className="ms-status-spacer" />
        <span>{me.workspace?.name ?? "我的空间"}</span>
        <span aria-hidden>·</span>
        <span className="ms-num">{formatBytes(me.usedBytes)} / {formatBytes(me.quotaBytes)}</span>
        <span aria-hidden>·</span>
        <span className="ms-num">{listing.data ? formatBytes(visible.reduce((sum, n) => sum + (n.size ?? 0), 0)) : "—"}</span>
      </div>

      {/* 批量条 */}
      {selection.selected.size > 0 && (
        <div className="ms-bulk" role="toolbar" aria-label="批量操作">
          <span className="ms-bulk-count">已选 {selection.selected.size} 项</span>
          <button className="ms-btn" onClick={() => selection.clear()}>取消</button>
          <button className="ms-btn" onClick={() => idsForAction().forEach((id) => download(nodes.find((n) => n.id === id)!))}>下载</button>
          <button className="ms-btn" onClick={() => setDialog({ kind: "move", ids: [...selection.selected], label: `${selection.selected.size} 个对象` })}><Move size={13} aria-hidden />移动</button>
          <button className="ms-btn" data-variant="danger" onClick={() => setDialog({ kind: "delete", ids: [...selection.selected], label: `${selection.selected.size} 个对象` })}><Trash2 size={13} aria-hidden />删除</button>
        </div>
      )}

      {/* 上传托盘 */}
      {activeUploads.length > 0 && (
        <div className="ms-upload">
          <div className="ms-upload-head"><Upload size={13} aria-hidden />上传队列<span style={{ marginLeft: "auto" }} className="ms-num">{activeUploads.length}</span></div>
          <div className="ms-upload-list">
            {activeUploads.slice(0, 5).map((item) => (
              <div className="ms-upload-item" key={item.key}>
                <span className="ms-upload-name" title={item.name}>{item.name}</span>
                <span className="ms-upload-pct">{item.status === "error" ? "失败" : `${Math.round(item.progress)}%`}</span>
                <button className="ms-icon-btn" style={{ width: 20, height: 20 }} aria-label={`取消 ${item.name}`} onClick={() => uploadActions.cancel(item.key)}><X size={12} aria-hidden /></button>
                <span className="ms-upload-bar"><i style={{ width: `${item.status === "error" ? 100 : item.progress}%`, background: item.status === "error" ? "var(--ms-danger)" : undefined }} /></span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 右键菜单 */}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          node={menu.node}
          selectedCount={selection.selected.size}
          onOpen={() => menu.node && openNode(menu.node)}
          onPreview={() => menu.node && !menu.node.is_dir && setDialog({ kind: "preview", node: menu.node })}
          onDownload={() => menu.node && download(menu.node)}
          onRename={() => menu.node && setDialog({ kind: "rename", node: menu.node })}
          onMove={() => setDialog({ kind: "move", ids: idsForAction(), label: selection.selected.size > 1 ? `${selection.selected.size} 个对象` : menu.node?.name ?? "对象" })}
          onLink={() => menu.node && void createLink(menu.node)}
          onDelete={() => setDialog({ kind: "delete", ids: idsForAction(), label: selection.selected.size > 1 ? `${selection.selected.size} 个对象` : menu.node?.name ?? "对象" })}
          onClose={() => setMenu(null)}
        />
      )}

      {notice && (
        <div className="ms-menu" style={{ left: 16, bottom: 40, top: "auto", minWidth: 0, maxWidth: 420 }}>
          <span style={{ color: notice.tone === "error" ? "var(--ms-danger)" : "var(--ms-ink)", padding: "2px 6px" }}>{notice.text}</span>
        </div>
      )}

      {/* 对话框 */}
      {dialog?.kind === "new" && (
        <PromptDialog title="新建文件夹" label="名称" initial="" confirmText="创建" onCancel={() => setDialog(null)} onConfirm={async (name) => {
          try { await createDir({ parentId: nav.current, name }); invalidateFiles(); show(`已创建「${name}」`); setDialog(null); }
          catch (e) { show(e instanceof Error ? e.message : "创建失败", "error"); }
        }} />
      )}
      {dialog?.kind === "rename" && (
        <PromptDialog title={`重命名「${dialog.node.name}」`} label="新名称" initial={dialog.node.name} confirmText="保存" onCancel={() => setDialog(null)} onConfirm={async (name) => {
          try { await renameNode(dialog.node.id, name); invalidateFiles(); show("已重命名"); setDialog(null); }
          catch (e) { show(e instanceof Error ? e.message : "重命名失败", "error"); }
        }} />
      )}
      {dialog?.kind === "move" && (
        <MoveDialog
          tree={tree}
          title={`移动「${dialog.label}」`}
          current={nav.current}
          onCancel={() => setDialog(null)}
          onConfirm={async (target) => {
            try {
              if (dialog.ids.length === 1) await moveNode(dialog.ids[0]!, target);
              else await batchMoveNodes(dialog.ids, target);
              invalidateFiles(); selection.clear(); show(`已移动 ${dialog.ids.length} 项`); setDialog(null);
            } catch (e) { show(e instanceof Error ? e.message : "移动失败", "error"); }
          }}
        />
      )}
      {dialog?.kind === "delete" && (
        <ConfirmDialog
          title={`删除「${dialog.label}」`}
          description="删除后进入回收站，可在回收站恢复；彻底删除受保留天数约束。"
          confirmText="删除"
          danger
          onCancel={() => setDialog(null)}
          onConfirm={async () => {
            try {
              if (dialog.ids.length === 1) await deleteNode(dialog.ids[0]!); else await batchDeleteNodes(dialog.ids);
              invalidateFiles(); selection.clear(); show("已移入回收站"); setDialog(null);
            } catch (e) { show(e instanceof Error ? e.message : "删除失败", "error"); }
          }}
        />
      )}
      {dialog?.kind === "preview" && <PreviewOverlay node={dialog.node} onClose={() => setDialog(null)} onDownload={download} />}
      {dialog?.kind === "link" && (
        <Modal onClose={() => setDialog(null)}>
          <h2>「{dialog.name}」的转存链接</h2>
          <p>任何拿到链接的人登录后都能复制一份到自己的空间。可随时在「转存」里撤销。</p>
          <div style={{ display: "flex", gap: 6 }}>
            <input className="ms-dialog-input" style={{ flex: 1 }} readOnly value={dialog.url} onFocus={(e) => e.target.select()} aria-label="转存链接" />
            <button className="ms-btn" onClick={() => { void navigator.clipboard.writeText(dialog.url).then(() => show("链接已复制")); }}>复制</button>
          </div>
          <div className="ms-dialog-actions">
            <button className="ms-btn" data-variant="primary" onClick={() => setDialog(null)}>完成</button>
          </div>
        </Modal>
      )}
      {paletteOpen && <SearchPalette currentDir={nav.current} onClose={() => setPaletteOpen(false)} onOpenDir={(id) => { setPaletteOpen(false); openDir(id); }} onPreview={(node) => { setPaletteOpen(false); setDialog({ kind: "preview", node }); }} />}

      <input ref={fileInput} type="file" multiple hidden onChange={(e) => { const files = Array.from(e.target.files ?? []); if (files.length) uploadActions.add(files, nav.current); e.target.value = ""; }} />
      <input ref={folderInput} type="file" multiple hidden {...({ webkitdirectory: "", directory: "" } as Record<string, string>)} onChange={(e) => {
        const files = Array.from(e.target.files ?? []);
        if (files.length) uploadActions.add(files.map((file) => ({ file, path: file.webkitRelativePath || file.name })), nav.current);
        e.target.value = "";
      }} />
    </div>
  );
}

/* —— 目录树行 —— */
function TreeRow({ row, active, expanded, drop, onToggle, onOpen, onDragOver, onDragLeave, onDrop }: {
  row: TreeNode; active: boolean; expanded: boolean; drop: boolean;
  onToggle: () => void; onOpen: () => void;
  onDragOver: (e: React.DragEvent) => void; onDragLeave: () => void; onDrop: (e: React.DragEvent) => void;
}) {
  return (
    <div
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      data-drop={drop}
      style={{ display: "flex", alignItems: "center" }}
    >
      <button
        className="ms-tree-caret"
        aria-label={expanded ? "折叠" : "展开"}
        aria-expanded={expanded}
        onClick={(e) => { e.stopPropagation(); onToggle(); }}
        style={{ marginLeft: row.depth * 12, width: 16, height: 24 }}
      >
        {row.children.length ? (expanded ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />) : null}
      </button>
      <button className="ms-tree-row" aria-current={active} onClick={onOpen} style={{ paddingLeft: 2 }} title={row.name}>
        <Folder size={13} aria-hidden />
        <span className="ms-tree-name" style={{ marginLeft: 4 }}>{row.name}</span>
      </button>
    </div>
  );
}

/* —— 右键菜单 —— */
function ContextMenu({ x, y, node, selectedCount, onOpen, onPreview, onDownload, onRename, onMove, onLink, onDelete, onClose }: {
  x: number; y: number; node?: Node; selectedCount: number;
  onOpen: () => void; onPreview: () => void; onDownload: () => void; onRename: () => void;
  onMove: () => void; onLink: () => void; onDelete: () => void; onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  useEffect(() => {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect) return;
    setPos({ x: Math.min(x, window.innerWidth - rect.width - 8), y: Math.min(y, window.innerHeight - rect.height - 8) });
  }, [x, y]);
  useEffect(() => {
    const onDoc = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as globalThis.Node)) onClose(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [onClose]);
  const item = (label: string, icon: React.ReactNode, action: () => void, danger = false) => (
    <button data-danger={danger} onClick={() => { onClose(); action(); }}>{icon}{label}</button>
  );
  return (
    <div className="ms-menu" ref={ref} style={{ left: pos.x, top: pos.y }} role="menu">
      {node && selectedCount <= 1 && item("打开", <FolderOpen size={14} aria-hidden />, onOpen)}
      {node && !node.is_dir && selectedCount <= 1 && item("预览", <Info size={14} aria-hidden />, onPreview)}
      {node && !node.is_dir && selectedCount <= 1 && item("下载", <Download size={14} aria-hidden />, onDownload)}
      {node && selectedCount <= 1 && <div className="ms-menu-sep" />}
      {node && selectedCount <= 1 && item("重命名", <Pencil size={14} aria-hidden />, onRename)}
      {item("移动到…", <Move size={14} aria-hidden />, onMove)}
      {node && selectedCount <= 1 && item("创建转存链接", <Link2 size={14} aria-hidden />, onLink)}
      <div className="ms-menu-sep" />
      {item("删除", <Trash2 size={14} aria-hidden />, onDelete, true)}
    </div>
  );
}

/* —— 对话框与浮层 —— */
function Modal({ children, onClose, width }: { children: React.ReactNode; onClose: () => void; width?: number }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="ms-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="ms-dialog" role="dialog" aria-modal="true" style={width ? { width } : undefined}>{children}</div>
    </div>
  );
}

function PromptDialog({ title, label, initial, confirmText, onCancel, onConfirm }: {
  title: string; label: string; initial: string; confirmText: string;
  onCancel: () => void; onConfirm: (value: string) => void | Promise<void>;
}) {
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  const submit = async () => {
    const next = value.trim();
    if (!next) return;
    setBusy(true);
    try { await onConfirm(next); } finally { setBusy(false); }
  };
  return (
    <Modal onClose={onCancel}>
      <h2>{title}</h2>
      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={{ color: "var(--ms-ink-3)", fontSize: 11 }}>{label}</span>
        <input ref={ref} className="ms-dialog-input" value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void submit(); }} />
      </label>
      <div className="ms-dialog-actions">
        <button className="ms-btn" onClick={onCancel}>取消</button>
        <button className="ms-btn" data-variant="primary" disabled={busy || !value.trim()} onClick={() => void submit()}>{confirmText}</button>
      </div>
    </Modal>
  );
}

function ConfirmDialog({ title, description, confirmText, danger, onCancel, onConfirm }: {
  title: string; description: string; confirmText: string; danger?: boolean;
  onCancel: () => void; onConfirm: () => void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal onClose={onCancel}>
      <h2>{title}</h2>
      <p>{description}</p>
      <div className="ms-dialog-actions">
        <button className="ms-btn" onClick={onCancel}>取消</button>
        <button className="ms-btn" data-variant={danger ? "danger" : "primary"} disabled={busy} onClick={async () => { setBusy(true); try { await onConfirm(); } finally { setBusy(false); } }}>{confirmText}</button>
      </div>
    </Modal>
  );
}

function flattenForPicker(tree: TreeNode[], depth = 0): { id: string; name: string; depth: number }[] {
  return tree.flatMap((n) => [{ id: n.id, name: n.name, depth }, ...flattenForPicker(n.children, depth + 1)]);
}

function MoveDialog({ tree, title, current, onCancel, onConfirm }: {
  tree: TreeNode[]; title: string; current: string;
  onCancel: () => void; onConfirm: (target: string) => void | Promise<void>;
}) {
  const [target, setTarget] = useState("");
  const rows = flattenForPicker(tree);
  const [busy, setBusy] = useState(false);
  return (
    <Modal onClose={onCancel}>
      <h2>{title}</h2>
      <div className="ms-dialog-list" role="listbox" aria-label="目标文件夹">
        <button role="option" aria-selected={target === ""} onClick={() => setTarget("")} data-active={target === ""}>
          <Folder size={13} aria-hidden />全部文件（根目录）
        </button>
        {rows.map((r) => (
          <button key={r.id} role="option" aria-selected={target === r.id} onClick={() => setTarget(r.id)} style={{ paddingLeft: 6 + r.depth * 12 }} disabled={r.id === current}>
            <Folder size={13} aria-hidden />{r.name}
          </button>
        ))}
      </div>
      <div className="ms-dialog-actions">
        <button className="ms-btn" onClick={onCancel}>取消</button>
        <button className="ms-btn" data-variant="primary" disabled={busy} onClick={async () => { setBusy(true); try { await onConfirm(target); } finally { setBusy(false); } }}>移动</button>
      </div>
    </Modal>
  );
}

function PreviewOverlay({ node, onClose, onDownload }: { node: Node; onClose: () => void; onDownload: (n: Node) => void }) {
  const kind = kindOf(node);
  return (
    <div className="ms-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="ms-preview">
        <div className="ms-preview-head">
          {iconFor(node, 14)}
          <span className="ms-preview-name">{node.name}</span>
          <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
            <button className="ms-btn" data-variant="ghost" onClick={() => onDownload(node)}><Download size={13} aria-hidden />下载</button>
            <button className="ms-icon-btn" aria-label="关闭预览" onClick={onClose}><X size={15} aria-hidden /></button>
          </span>
        </div>
        <div className="ms-preview-body">
          {kind === "image" ? <img src={contentUrl(node.id)} alt={node.name} />
            : kind === "video" ? <video src={contentUrl(node.id)} controls autoPlay />
              : <iframe src={contentUrl(node.id)} title={node.name} />}
        </div>
      </div>
    </div>
  );
}

function SearchPalette({ currentDir, onClose, onOpenDir, onPreview }: {
  currentDir: string; onClose: () => void;
  onOpenDir: (id: string) => void; onPreview: (node: Node) => void;
}) {
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(q.trim()), 220);
    return () => window.clearTimeout(t);
  }, [q]);
  const result = useQuery({
    queryKey: ["explorer-search", debounced, currentDir],
    queryFn: () => searchNodes({ q: debounced, limit: 30 }),
    enabled: debounced.length > 0,
    staleTime: 10_000,
  });
  const items = result.data?.nodes ?? [];
  useEffect(() => { setActive(0); }, [debounced]);
  const pick = (node: Node) => (node.is_dir ? onOpenDir(node.id) : onPreview(node));
  return (
    <div className="ms-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="ms-palette" role="dialog" aria-label="搜索">
        <div className="ms-palette-input">
          <Search size={16} aria-hidden />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索文件名…（回车打开）"
            aria-label="搜索文件名"
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => Math.min(items.length - 1, i + 1)); }
              if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
              if (e.key === "Enter" && items[active]) pick(items[active]!);
            }}
          />
          <span className="ms-kbd">Esc</span>
        </div>
        <div className="ms-palette-results">
          {debounced.length === 0 && <div className="ms-palette-empty">输入文件名开始搜索（支持子串与中文）</div>}
          {debounced.length > 0 && result.isPending && <div className="ms-palette-empty">搜索中…</div>}
          {debounced.length > 0 && result.isSuccess && items.length === 0 && <div className="ms-palette-empty">没有找到「{debounced}」</div>}
          {items.map((node, i) => (
            <button key={node.id} className="ms-palette-item" data-active={i === active} onClick={() => pick(node)} onMouseEnter={() => setActive(i)}>
              {iconFor(node)}
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{node.name}</span>
              <span className="ms-palette-path">{result.data?.paths?.[node.id] ?? ""}</span>
            </button>
          ))}
          {items.length > 0 && <div style={{ padding: "6px 8px", color: "var(--ms-ink-3)", fontSize: 11 }}>共 {items.length} 条；结果来自服务端文件名索引</div>}
        </div>
      </div>
    </div>
  );
}
