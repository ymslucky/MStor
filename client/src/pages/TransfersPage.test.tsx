import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import { renderWithProviders } from "../test/utils";
import TransfersPage from "./TransfersPage";

vi.mock("../api/transfers", () => ({
  listTransferLinks: vi.fn(),
  listImportJobs: vi.fn(),
  revokeTransferLink: vi.fn(),
  createImportJob: vi.fn(),
  runImportJob: vi.fn(),
  cancelImportJob: vi.fn(),
  transferUrl: (token: string) => `https://example.com/t/${token}`,
}));

import { createImportJob, listImportJobs, listTransferLinks, revokeTransferLink } from "../api/transfers";

function renderPage() {
  return { ...renderWithProviders(<TransfersPage />), user: userEvent.setup() };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listTransferLinks).mockResolvedValue({
    links: [
      {
        id: "l1",
        token: "tok-1",
        node_id: "n1",
        node_name: "年度报告.pdf",
        node_is_dir: 0,
        node_size: 1024,
        imports: 2,
        last_import_at: null,
        created_at: 1,
        revoked_at: null,
      },
    ],
  });
  vi.mocked(listImportJobs).mockResolvedValue({ jobs: [] });
});

test("列出自己创建的链接并可撤销", async () => {
  vi.mocked(revokeTransferLink).mockResolvedValue({ ok: true });
  const { user } = renderPage();
  expect(await screen.findByText("年度报告.pdf")).toBeInTheDocument();
  expect(screen.getByText(/已转存 2 次/)).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /撤销 年度报告.pdf/ }));
  await user.click(screen.getByRole("button", { name: "确认撤销" }));
  await waitFor(() => expect(revokeTransferLink).toHaveBeenCalledWith("l1"));
});

test("从链接创建跨实例转存作业", async () => {
  vi.mocked(createImportJob).mockResolvedValue({
    id: "j1",
    parentId: "",
    sourceOrigin: "https://remote.test",
    status: "pending",
    totalItems: 3,
    doneItems: 0,
    failedItems: 0,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    finishedAt: null,
  });
  const { user } = renderPage();
  const input = await screen.findByLabelText("转存链接");
  await user.type(input, "https://remote.test/t/abcdefghijklmnop1234");
  await user.click(screen.getByRole("button", { name: "开始转存" }));
  await waitFor(() =>
    expect(createImportJob).toHaveBeenCalledWith("https://remote.test/t/abcdefghijklmnop1234"),
  );
});
