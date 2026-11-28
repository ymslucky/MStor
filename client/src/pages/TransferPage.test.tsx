import { Route, Routes } from "react-router-dom";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { ApiError } from "../api/client";
import { renderWithProviders } from "../test/utils";
import TransferPage from "./TransferPage";

vi.mock("../api/transfers", () => ({
  getTransferInfo: vi.fn(),
  importTransfer: vi.fn(),
}));

import { getTransferInfo, importTransfer } from "../api/transfers";

function renderPage() {
  return {
    ...renderWithProviders(
      <Routes>
        <Route path="/t/:token" element={<TransferPage />} />
      </Routes>,
      { route: "/t/tok123" },
    ),
    user: userEvent.setup(),
  };
}

test("匿名访问只看到登录提示，不展示对象信息", async () => {
  vi.mocked(getTransferInfo).mockRejectedValue(new ApiError(401, "UNAUTHORIZED", "请先登录"));
  renderPage();
  expect(await screen.findByText("登录后才能转存")).toBeInTheDocument();
  expect(screen.queryByText("相册")).not.toBeInTheDocument();
});

test("登录后展示对象摘要并可一键转存", async () => {
  vi.mocked(getTransferInfo).mockResolvedValue({
    root: { id: "n1", name: "相册", is_dir: 1, size: null, mime: null },
    items: 12,
    bytes: 4096,
    mine: false,
    sameInstance: true,
  });
  vi.mocked(importTransfer).mockResolvedValue({ nodeId: "n9", name: "相册", imported: 12, bytes: 4096 });
  const { user } = renderPage();
  expect(await screen.findByText("相册")).toBeInTheDocument();
  expect(screen.getByText(/12 项/)).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "转存到我的空间" }));
  await waitFor(() => expect(importTransfer).toHaveBeenCalledWith("tok123"));
  expect(await screen.findByText(/共 12 项/)).toBeInTheDocument();
});

test("链接被撤销时给出不可用说明", async () => {
  vi.mocked(getTransferInfo).mockRejectedValue(new ApiError(404, "NOT_FOUND", "资源不存在"));
  renderPage();
  expect(await screen.findByText("链接不可用")).toBeInTheDocument();
  expect(screen.getByText(/可能已被撤销/)).toBeInTheDocument();
});
