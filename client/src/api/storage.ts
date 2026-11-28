import { api } from "./client";

/** 存储管理 API（STORAGE.md §7）。全部 skipActAs：挂载与迁移是全局操作，与当前空间无关。 */

export type StorageKind = "r2" | "s3" | "gdrive";

export interface StorageCapabilities {
  multipart: boolean;
  parallelParts: boolean;
  presignedParts: boolean;
  serverSideCopy: boolean;
}

export interface StorageBackend {
  id: string;
  kind: StorageKind;
  name: string;
  isActive: boolean;
  hasSecrets: boolean;
  config: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface StorageJob {
  id: string;
  source_backend_id: string;
  target_backend_id: string;
  status: "pending" | "running" | "paused" | "cancelled" | "done" | "failed";
  total_objects: number;
  moved_objects: number;
  moved_bytes: number;
  failed_objects: number;
  error: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

export interface StorageOverview {
  active: { id: string; kind: StorageKind; name: string; capabilities: StorageCapabilities };
  backends: StorageBackend[];
  distribution: { backendId: string; objects: number; bytes: number }[];
  jobs: StorageJob[];
  encryptionConfigured: boolean;
}

export interface BackendInput {
  kind: StorageKind;
  name: string;
  config: Record<string, unknown>;
  secrets?: Record<string, string>;
}

export const getStorageOverview = () =>
  api<StorageOverview>("/api/me/admin/storage", { skipActAs: true });

export const createStorageBackend = (body: BackendInput) =>
  api<StorageBackend>("/api/me/admin/storage/backends", { method: "POST", json: body, skipActAs: true });

export const patchStorageBackend = (id: string, body: Partial<BackendInput>) =>
  api<StorageBackend>(`/api/me/admin/storage/backends/${id}`, { method: "PATCH", json: body, skipActAs: true });

export const deleteStorageBackend = (id: string) =>
  api<{ ok: true }>(`/api/me/admin/storage/backends/${id}`, { method: "DELETE", skipActAs: true });

export const activateStorageBackend = (id: string) =>
  api<{ ok: true; active: string }>(`/api/me/admin/storage/backends/${id}/activate`, { method: "POST", skipActAs: true });

export const testStorageBackend = (id: string) =>
  api<{ ok: boolean; reachable: boolean; latencyMs?: number; error?: string }>(
    `/api/me/admin/storage/backends/${id}/test`,
    { method: "POST", skipActAs: true },
  );

export const createStorageJob = (targetBackendId: string) =>
  api<StorageJob>("/api/me/admin/storage/jobs", { method: "POST", json: { targetBackendId }, skipActAs: true });

export const runStorageJob = (id: string) =>
  api<{ job: StorageJob; processed: number; done: boolean }>(`/api/me/admin/storage/jobs/${id}/run`, {
    method: "POST",
    skipActAs: true,
  });

export const cancelStorageJob = (id: string) =>
  api<StorageJob>(`/api/me/admin/storage/jobs/${id}/cancel`, { method: "POST", skipActAs: true });
