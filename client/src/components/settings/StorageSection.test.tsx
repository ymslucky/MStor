import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import type { StorageOverview } from "../../api/storage";
import { renderWithProviders } from "../../test/utils";
import { StorageSection } from "./StorageSection";

vi.mock("../../api/storage", () => ({
  getStorageOverview: vi.fn(),
  createStorageBackend: vi.fn(),
  activateStorageBackend: vi.fn(),
  testStorageBackend: vi.fn(),
  deleteStorageBackend: vi.fn(),
  createStorageJob: vi.fn(),
  runStorageJob: vi.fn(),
  cancelStorageJob: vi.fn(),
}));

import {
  activateStorageBackend,
  createStorageBackend,
  createStorageJob,
  getStorageOverview,
} from "../../api/storage";

const OVERVIEW: StorageOverview = {
  active: {
    id: "r2",
    kind: "r2",
    name: "Cloudflare R2",
    capabilities: { multipart: true, parallelParts: true, presignedParts: true, serverSideCopy: false },
  },
  backends: [
    {
      id: "b1",
      kind: "s3",
      name: "归档 S3",
      isActive: false,
      hasSecrets: true,
      config: { endpoint: "https://s3.test", bucket: "out" },
      createdAt: 1,
      updatedAt: 1,
    },
  ],
  distribution: [{ backendId: "b1", objects: 12, bytes: 4096 }],
  jobs: [],
  encryptionConfigured: true,
};

function renderSection() {
  return { ...renderWithProviders(<StorageSection />), user: userEvent.setup() };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getStorageOverview).mockResolvedValue(OVERVIEW);
});

test("shows the mounted backend and per-backend object distribution", async () => {
  renderSection();
  expect(await screen.findByText("Cloudflare R2")).toBeInTheDocument();
  const row = screen.getByText("归档 S3").closest("div");
  expect(row?.textContent).toContain("12 个对象");
  // 未挂载的后端提供「挂载」动作；已挂载状态由当前挂载区展示
  expect(screen.getByRole("button", { name: "挂载" })).toBeInTheDocument();
});

test("creates an S3 backend with config and credentials", async () => {
  vi.mocked(createStorageBackend).mockResolvedValue({ ...OVERVIEW.backends[0]! });
  const { user } = renderSection();
  await screen.findByText("已配置的后端");
  await user.type(screen.getByLabelText("名称"), "家庭归档");
  await user.type(screen.getByLabelText("Endpoint"), "https://s3.example.com");
  await user.type(screen.getByLabelText("Bucket"), "family");
  await user.type(screen.getByLabelText("Access Key ID"), "AKIA");
  await user.type(screen.getByLabelText("Secret Access Key"), "secret");
  await user.click(screen.getByRole("button", { name: "保存后端" }));
  await waitFor(() =>
    expect(createStorageBackend).toHaveBeenCalledWith({
      kind: "s3",
      name: "家庭归档",
      config: { endpoint: "https://s3.example.com", bucket: "family" },
      secrets: { accessKeyId: "AKIA", secretAccessKey: "secret" },
    }),
  );
});

test("activates a backend from the list", async () => {
  vi.mocked(activateStorageBackend).mockResolvedValue({ ok: true, active: "b1" });
  const { user } = renderSection();
  await screen.findByText("归档 S3");
  await user.click(screen.getByRole("button", { name: "挂载" }));
  await waitFor(() => expect(activateStorageBackend).toHaveBeenCalledWith("b1"));
});

test("starts a migration to the selected target backend", async () => {
  vi.mocked(createStorageJob).mockResolvedValue({
    id: "j1",
    source_backend_id: "r2",
    target_backend_id: "b1",
    status: "pending",
    total_objects: 12,
    moved_objects: 0,
    moved_bytes: 0,
    failed_objects: 0,
    error: null,
    created_at: 1,
    updated_at: 1,
    finished_at: null,
  });
  const { user } = renderSection();
  await screen.findByText("迁移数据");
  const select = screen.getByLabelText("迁移目标后端");
  await screen.findByRole("option", { name: /归档 S3/ });
  await user.selectOptions(select, "b1");
  await user.click(screen.getByRole("button", { name: "开始迁移" }));
  await waitFor(() => expect(createStorageJob).toHaveBeenCalledWith("b1"));
});

test("surfaces a missing encryption key instead of pretending credentials can be stored", async () => {
  vi.mocked(getStorageOverview).mockResolvedValue({ ...OVERVIEW, encryptionConfigured: false });
  renderSection();
  expect(await screen.findByText(/未配置 STORAGE_ENC_KEY/)).toBeInTheDocument();
  // 凭据不可保存：按钮仍可见但未填写时禁用
  const create = screen.getByRole("button", { name: "保存后端" });
  expect(create).toBeDisabled();
  within(create).queryByText("保存");
});
