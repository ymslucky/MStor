import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { listDirTree, listFiles } from "../api/nodes";
import { queryKeys } from "../lib/queryKeys";
import { DEFAULT_SORT, type SortState, type TimeFilter, type TypeFilter } from "./model";

/** 新浏览器自己的状态钩子：查询、排序/过滤持久化、选择区间、目录历史。 */

const LS = {
  sort: "mstor.explorer.sort",
  type: "mstor.explorer.type",
  time: "mstor.explorer.time",
  view: "mstor.explorer.view",
} as const;

function readLS<T extends string>(key: string, fallback: T, allowed: readonly T[]): T {
  try {
    const raw = localStorage.getItem(key);
    return raw && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
  } catch {
    return fallback;
  }
}

function readSort(): SortState {
  try {
    const raw = localStorage.getItem(LS.sort);
    if (!raw) return DEFAULT_SORT;
    const parsed = JSON.parse(raw) as Partial<SortState>;
    if (parsed.key === "size" || parsed.key === "time" || parsed.key === "name") {
      return { key: parsed.key, dir: parsed.dir === "desc" ? "desc" : "asc" };
    }
  } catch {
    /* 忽略损坏的偏好 */
  }
  return DEFAULT_SORT;
}

export function useListing(dirId: string) {
  return useQuery({
    queryKey: [...queryKeys.files(dirId), "explorer"],
    queryFn: () => listFiles(dirId),
    staleTime: 15_000,
  });
}

export function useDirTree(enabled = true) {
  return useQuery({
    queryKey: [...queryKeys.filesAll, "dirs-tree"],
    queryFn: listDirTree,
    enabled,
    staleTime: 60_000,
  });
}

export interface ViewPrefs {
  sort: SortState;
  type: TypeFilter;
  time: TimeFilter;
  view: "table" | "grid";
  setSort: (s: SortState) => void;
  toggleSort: (key: SortState["key"]) => void;
  setType: (t: TypeFilter) => void;
  setTime: (t: TimeFilter) => void;
  setView: (v: "table" | "grid") => void;
}

export function useViewPrefs(): ViewPrefs {
  const [sort, setSortState] = useState<SortState>(readSort);
  const [type, setTypeState] = useState<TypeFilter>(() => readLS(LS.type, "all", ["all", "image", "video", "doc", "dir"]));
  const [time, setTimeState] = useState<TimeFilter>(() => readLS(LS.time, "all", ["all", "today", "7d", "30d"]));
  const [view, setViewState] = useState<"table" | "grid">(() => readLS(LS.view, "table", ["table", "grid"]));

  const setSort = useCallback((next: SortState) => {
    setSortState(next);
    localStorage.setItem(LS.sort, JSON.stringify(next));
  }, []);
  const toggleSort = useCallback((key: SortState["key"]) => {
    setSortState((prev) => {
      const next: SortState = prev.key === key ? { key, dir: prev.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" };
      localStorage.setItem(LS.sort, JSON.stringify(next));
      return next;
    });
  }, []);
  const setType = useCallback((next: TypeFilter) => {
    setTypeState(next);
    localStorage.setItem(LS.type, next);
  }, []);
  const setTime = useCallback((next: TimeFilter) => {
    setTimeState(next);
    localStorage.setItem(LS.time, next);
  }, []);
  const setView = useCallback((next: "table" | "grid") => {
    setViewState(next);
    localStorage.setItem(LS.view, next);
  }, []);

  return { sort, type, time, view, setSort, toggleSort, setType, setTime, setView };
}

/** 多选：普通点击单选，Ctrl/⌘ 切换，Shift 按可见顺序区间选；anchor 保持最后一次点击 */
export function useSelection(order: string[], resetKey: string) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const anchorRef = useRef<string | null>(null);
  const orderRef = useRef(order);
  orderRef.current = order;

  useEffect(() => {
    setSelected(new Set());
    anchorRef.current = null;
  }, [resetKey]);

  const click = useCallback((id: string, mods: { shift?: boolean; toggle?: boolean } = {}) => {
    const list = orderRef.current;
    setSelected((prev) => {
      if (mods.shift && anchorRef.current) {
        const a = list.indexOf(anchorRef.current);
        const b = list.indexOf(id);
        if (a >= 0 && b >= 0) {
          const [lo, hi] = a < b ? [a, b] : [b, a];
          return new Set(list.slice(lo, hi + 1));
        }
      }
      if (mods.toggle) {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        anchorRef.current = id;
        return next;
      }
      anchorRef.current = id;
      return new Set([id]);
    });
  }, []);

  const selectAll = useCallback(() => setSelected(new Set(orderRef.current)), []);
  const clear = useCallback(() => {
    setSelected(new Set());
    anchorRef.current = null;
  }, []);
  const setOne = useCallback((id: string | null) => {
    setSelected(id ? new Set([id]) : new Set());
    anchorRef.current = id;
  }, []);

  return { selected, click, selectAll, clear, setOne };
}
export function useDirHistory(initial: string) {
  const [state, setState] = useState<{ stack: string[]; index: number }>({ stack: [initial], index: 0 });
  const current = state.stack[state.index] ?? "";

  const go = useCallback((id: string) => {
    setState((s) => {
      if ((s.stack[s.index] ?? "") === id) return s;
      const stack = [...s.stack.slice(0, s.index + 1), id];
      return { stack, index: stack.length - 1 };
    });
  }, []);
  const back = useCallback(() => setState((s) => ({ ...s, index: Math.max(0, s.index - 1) })), []);
  const forward = useCallback(
    () => setState((s) => ({ ...s, index: Math.min(s.stack.length - 1, s.index + 1) })),
    [],
  );
  const jump = useCallback((id: string) => setState({ stack: [id], index: 0 }), []);

  return {
    current,
    go,
    back,
    forward,
    jump,
    canBack: state.index > 0,
    canForward: state.index < state.stack.length - 1,
  };
}

/** 把当前目录写进 URL（replace，避免污染浏览器历史） */
export function useDirParam(dir: string): void {
  useEffect(() => {
    const url = new URL(window.location.href);
    if (dir) url.searchParams.set("dir", dir);
    else url.searchParams.delete("dir");
    window.history.replaceState(null, "", url.toString());
  }, [dir]);
}
