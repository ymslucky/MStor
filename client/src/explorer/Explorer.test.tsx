import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import type { Me, Node } from "../api/types";
import { renderWithProviders } from "../test/utils";
import Explorer from "./Explorer";

const uploads = vi.hoisted(() => ({
  state: { items: [] as { key: number; name: string; progress: number; status: "pending" | "uploading" | "error" | "done" | "cancelled" }[] },
  retry: vi.fn(),
  cancel: vi.fn(),
  add: vi.fn(),
}));

vi.mock("../hooks/UploadQueueProvider", () => ({
  useUploadQueueState: () => uploads.state,
  useUploadQueueActions: () => ({ add: uploads.add, retry: uploads.retry, cancel: uploads.cancel, purge: vi.fn(), restoreFiles: vi.fn() }),
}));

vi.mock("../api/nodes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/nodes")>()),
  listFiles: vi.fn(),
  listDirTree: vi.fn(),
  createDir: vi.fn(),
  renameNode: vi.fn(),
  deleteNode: vi.fn(),
  batchDeleteNodes: vi.fn(),
  batchMoveNodes: vi.fn(),
  moveNode: vi.fn(),
  contentUrl: (id: string, dl?: boolean) => `/api/files/${id}/content${dl ? "?dl=1" : ""}`,
}));
vi.mock("../api/search", () => ({ searchNodes: vi.fn() }));
vi.mock("../api/transfers", () => ({ createTransferLink: vi.fn() }));

import { createDir, deleteNode, listDirTree, listFiles, renameNode } from "../api/nodes";
import { searchNodes } from "../api/search";
import { createTransferLink } from "../api/transfers";

const ME: Me = {
  id: "u1",
  name: "Alice",
  role: "admin",
  quotaBytes: 1024 ** 3,
  usedBytes: 1024,
  trashRetentionDays: 30,
  self: { id: "u1", name: "Alice", role: "admin" },
};

function node(over: Partial<Node> & { id: string; name: string }): Node {
  return {
    parent_id: "",
    is_dir: 0,
    size: 10,
    mime: "text/plain",
    created_at: 1,
    updated_at: 1,
    deleted_at: null,
    ...over,
  };
}

const FILES: Node[] = [
  node({ id: "dir1", name: "docs", is_dir: 1, size: null, mime: null }),
  node({ id: "f2", name: "b.txt", size: 20 }),
  node({ id: "f1", name: "a.txt", size: 10 }),
];

function renderExplorer() {
  const utils = renderWithProviders(<Explorer me={ME} />);
  return { ...utils, user: userEvent.setup() };
}

const inTable = () => within(screen.getByRole("table"));
const getDialog = () => within(screen.getByRole("dialog"));
function rowNames(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-index]")].map((el) => el.textContent ?? "");
}

beforeEach(() => {
  localStorage.clear();
  // 浏览器历史/URL 在 jsdom 中跨用例共享：重置，避免上一个用例的 ?dir= 泄漏
  window.history.replaceState(null, "", "/");
  vi.clearAllMocks();
  uploads.state.items = [];
  vi.mocked(listFiles).mockResolvedValue({ nodes: FILES, breadcrumb: [], rootId: "root" });
  vi.mocked(listDirTree).mockResolvedValue({
    dirs: [
      { id: "dir1", parent_id: "root", name: "docs", path: "/root/" },
      { id: "dir2", parent_id: "dir1", name: "specs", path: "/root/dir1/" },
    ],
    truncated: false,
  });
});

test("按文件夹优先与名称排序，点击表头可切换大小排序", async () => {
  const { user } = renderExplorer();
  await screen.findByText("a.txt");
  expect(rowNames()[0]).toContain("docs");
  expect(rowNames()[1]).toContain("a.txt");
  expect(rowNames()[2]).toContain("b.txt");

  await user.click(inTable().getByRole("button", { name: /大小/ }));
  expect(rowNames()[1]).toContain("a.txt");
  await user.click(inTable().getByRole("button", { name: /大小/ }));
  expect(rowNames()[1]).toContain("b.txt");
});

test("双击目录进入下一级，面包屑可回到根目录", async () => {
  const { user } = renderExplorer();
  await screen.findByText("a.txt");
  vi.mocked(listFiles).mockResolvedValue({
    nodes: [node({ id: "f9", name: "inside.txt" })],
    breadcrumb: [node({ id: "dir1", name: "docs", is_dir: 1, size: null, mime: null })],
    rootId: "root",
  });
  await user.dblClick(inTable().getByText("docs"));
  expect(await screen.findByText("inside.txt")).toBeInTheDocument();
  expect(listFiles).toHaveBeenLastCalledWith("dir1");

  await user.click(within(screen.getByRole("navigation", { name: "路径" })).getByRole("button", { name: "全部文件" }));
  // 回到已访问过的目录走查询缓存，不重复请求；以 UI 内容为准
  expect(await screen.findByText("a.txt")).toBeInTheDocument();
  expect(screen.queryByText("inside.txt")).not.toBeInTheDocument();
});

test("类型筛选与名称筛选共同生效，且可一键清除", async () => {
  const { user } = renderExplorer();
  await screen.findByText("a.txt");
  await user.selectOptions(screen.getByLabelText("类型"), "dir");
  expect(screen.queryByText("a.txt")).not.toBeInTheDocument();
  expect(inTable().getByText("docs")).toBeInTheDocument();

  await user.selectOptions(screen.getByLabelText("类型"), "all");
  await user.type(screen.getByLabelText("筛选当前文件夹"), "b");
  expect(screen.getByText("b.txt")).toBeInTheDocument();
  expect(screen.queryByText("a.txt")).not.toBeInTheDocument();

  await user.click(screen.getAllByRole("button", { name: "清除筛选" })[0]!);
  expect(screen.getByText("a.txt")).toBeInTheDocument();
});

test("勾选进入批量状态，删除走确认对话框", async () => {
  vi.mocked(deleteNode).mockResolvedValue({ ok: true });
  const { user } = renderExplorer();
  await screen.findByText("a.txt");
  await user.click(screen.getByLabelText("选择 a.txt"));
  expect(screen.getByText((_, el) => el?.className === "ms-bulk-count")).toHaveTextContent("已选 1 项");
  await user.click(screen.getByRole("button", { name: /删除/ }));
  await user.click(getDialog().getByRole("button", { name: "删除" }));
  await waitFor(() => expect(deleteNode).toHaveBeenCalledWith("f1"));
});

test("键盘 F2 重命名选中行，回车提交", async () => {
  vi.mocked(renameNode).mockResolvedValue({ ok: true });
  const { user } = renderExplorer();
  await screen.findByText("a.txt");
  await user.click(inTable().getByText("a.txt"));
  await user.keyboard("{F2}");
  const input = await screen.findByDisplayValue("a.txt");
  await user.clear(input);
  await user.type(input, "renamed.txt{Enter}");
  await waitFor(() => expect(renameNode).toHaveBeenCalledWith("f1", "renamed.txt"));
});

test("新建文件夹提交到当前目录", async () => {  vi.mocked(createDir).mockResolvedValue(node({ id: "n1", name: "新目录", is_dir: 1 }));
  const { user } = renderExplorer();
  await screen.findByText("a.txt");
  await user.click(screen.getAllByRole("button", { name: "新建文件夹" })[0]!);
  await user.type(getDialog().getByRole("textbox"), "新目录{Enter}");
  await waitFor(() => expect(createDir).toHaveBeenCalledWith({ parentId: "", name: "新目录" }));
});

test("从详情栏创建转存链接并展示可复制地址", async () => {
  vi.mocked(createTransferLink).mockResolvedValue({ id: "l1", token: "tok", url: "https://stor.msxor.com/t/tok" });
  const { user } = renderExplorer();
  await screen.findByText("a.txt");
  await user.click(inTable().getByText("a.txt"));
  await user.click(screen.getByRole("button", { name: "转存" }));
  expect(await screen.findByLabelText("转存链接")).toHaveValue("https://stor.msxor.com/t/tok");
});

test("空目录给出上传与新建的下一步", async () => {
  vi.mocked(listFiles).mockResolvedValue({ nodes: [], breadcrumb: [], rootId: "root" });
  renderExplorer();
  expect(await screen.findByText("这个文件夹是空的")).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "上传文件" }).length).toBeGreaterThan(0);
});

test("筛选无结果时区分「没有匹配项」并提供清除入口", async () => {
  const { user } = renderExplorer();
  await screen.findByText("a.txt");
  await user.type(screen.getByLabelText("筛选当前文件夹"), "zzz");
  expect(await screen.findByText("没有符合筛选条件的项目")).toBeInTheDocument();
  await user.click(screen.getAllByRole("button", { name: /清除筛选/ })[0]!);
  expect(screen.getByText("a.txt")).toBeInTheDocument();
});

test("加载失败展示错误状态并可重试", async () => {
  vi.mocked(listFiles).mockRejectedValueOnce(new Error("网络异常"));
  const { user } = renderExplorer();
  expect(await screen.findByText("这个文件夹没能打开")).toBeInTheDocument();
  vi.mocked(listFiles).mockResolvedValue({ nodes: FILES, breadcrumb: [], rootId: "root" });
  await user.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByText("a.txt")).toBeInTheDocument();
});

test("网格视图切换后渲染卡片，并可切回表格", async () => {
  const { user } = renderExplorer();
  await screen.findByText("a.txt");
  await user.click(screen.getByRole("button", { name: "网格视图" }));
  expect(document.querySelectorAll(".ms-tile").length).toBe(3);
  await user.click(screen.getByRole("button", { name: "表格视图" }));
  expect(document.querySelectorAll("tbody tr[data-index]").length).toBe(3);
});

test("预览内可切换上一项/下一项并更新计数器", async () => {
  const { user } = renderExplorer();
  await screen.findByText("a.txt");
  await user.dblClick(inTable().getByText("a.txt"));
  const first = await screen.findByRole("dialog", { name: "预览 a.txt" });
  expect(within(first).getByText("1 / 2")).toBeInTheDocument();

  await user.keyboard("{ArrowRight}");
  const second = await screen.findByRole("dialog", { name: "预览 b.txt" });
  expect(within(second).getByText("2 / 2")).toBeInTheDocument();

  // 末尾再下一项回到开头（循环切换）
  await user.click(screen.getByRole("button", { name: "下一项" }));
  expect(await screen.findByRole("dialog", { name: "预览 a.txt" })).toBeInTheDocument();
  expect(within(screen.getByRole("dialog")).getByText("1 / 2")).toBeInTheDocument();
});

test("上传失败项提供重试入口", async () => {
  uploads.state.items = [{ key: 7, name: "big.bin", progress: 0, status: "error" }];
  const { user } = renderExplorer();
  await screen.findByText("a.txt");
  await user.click(screen.getByRole("button", { name: "重试 big.bin" }));
  expect(uploads.retry).toHaveBeenCalledWith(7);
});

test("上传托盘同时展示进行中与失败项，失败项可重试", async () => {
  uploads.state.items = [
    { key: 1, name: "家庭录像.mp4", progress: 48, status: "uploading" },
    { key: 2, name: "年度预算2027.xlsx", progress: 0, status: "error" },
  ];
  const { user } = renderExplorer();
  await screen.findByText("a.txt");
  const tray = screen.getByRole("status", { name: "上传队列" });
  expect(tray).toHaveTextContent("上传队列");
  expect(tray).toHaveTextContent("48%");
  expect(tray).toHaveTextContent("失败");
  await user.click(within(tray).getByRole("button", { name: "重试 年度预算2027.xlsx" }));
  expect(uploads.retry).toHaveBeenCalledWith(2);
});

test("命令面板用服务端搜索并展示路径", async () => {
  vi.mocked(searchNodes).mockResolvedValue({
    nodes: [node({ id: "f1", name: "a.txt" })],
    paths: { f1: "root/a.txt" },
    nextCursor: null,
  });
  const { user } = renderExplorer();
  await screen.findByText("a.txt");
  await user.keyboard("{Control>}k{/Control}");
  const input = await screen.findByLabelText("搜索文件名");
  await user.type(input, "a.t");
  expect(await screen.findByText(/root\/a.txt/)).toBeInTheDocument();
  await waitFor(() => expect(searchNodes).toHaveBeenCalledWith({ q: "a.t", limit: 30 }));
});
