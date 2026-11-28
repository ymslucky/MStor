import { api } from "./client";

/** 转存（ADR-0012 / ADR-0013）：链接是 capability，信息接口需登录；跨实例走后台作业。 */

export interface TransferLink {
  id: string;
  token: string;
  node_id: string;
  node_name: string;
  node_is_dir: number;
  node_size: number | null;
  imports: number;
  last_import_at: number | null;
  created_at: number;
  revoked_at: number | null;
}

export interface TransferInfo {
  root: { id: string; name: string; is_dir: number; size: number | null; mime: string | null };
  items: number;
  bytes: number;
  mine: boolean;
  sameInstance: boolean;
}

export interface ImportJob {
  id: string;
  parentId: string;
  sourceOrigin: string | null;
  status: "pending" | "running" | "cancelled" | "done" | "failed";
  totalItems: number;
  doneItems: number;
  failedItems: number;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export const transferUrl = (token: string) => `${window.location.origin}/t/${token}`;

export const createTransferLink = (nodeId: string) =>
  api<{ id: string; token: string; url: string }>("/api/transfers", { method: "POST", json: { nodeId } });

export const listTransferLinks = () => api<{ links: TransferLink[] }>("/api/transfers");

export const revokeTransferLink = (id: string) => api<{ ok: true }>(`/api/transfers/${id}`, { method: "DELETE" });

export const getTransferInfo = (token: string) =>
  api<TransferInfo>(`/api/t/${encodeURIComponent(token)}`);

export const importTransfer = (token: string, parentId = "") =>
  api<{ nodeId: string; name: string; imported: number; bytes: number }>(
    `/api/t/${encodeURIComponent(token)}/import`,
    { method: "POST", json: { parentId } },
  );

export const createImportJob = (url: string, parentId = "") =>
  api<ImportJob>("/api/imports", { method: "POST", json: { url, parentId } });

export const listImportJobs = () => api<{ jobs: ImportJob[] }>("/api/imports");

export const runImportJob = (id: string) =>
  api<{ job: ImportJob; processed: number; done: boolean }>(`/api/imports/${id}/run`, { method: "POST" });

export const cancelImportJob = (id: string) => api<ImportJob>(`/api/imports/${id}`, { method: "DELETE" });
