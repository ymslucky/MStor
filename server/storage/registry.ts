import { decryptSecrets } from "../lib/secrets";
import { GoogleDriveProvider, type GDriveAuth, type GDriveConfig } from "./gdrive";
import { R2BindingProvider } from "./r2";
import { S3Provider, type S3Config } from "./s3";
import { DEFAULT_BACKEND_ID, providerError, type StorageKind, type StorageProvider } from "./types";

/**
 * 后端注册表（ADR-0009）：DB 行 → provider 实例，isolate 内按 id 短时缓存。
 *
 * 单实例挂载：任一时刻至多一行 is_active=1；没有这一行时回退隐式默认后端（R2 binding），
 * 因此历史数据、本地开发与既有测试都不需要任何配置即可工作。
 */

export interface StorageEnv {
  DB: D1Database;
  BUCKET: R2Bucket;
  R2_ENDPOINT: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  STORAGE_ENC_KEY?: string;
}

export interface BackendRow {
  id: string;
  kind: StorageKind;
  name: string;
  config: string;
  secrets: string | null;
  is_active: 0 | 1;
  created_at: number;
  updated_at: number;
}

export interface ResolvedBackend {
  id: string;
  kind: StorageKind;
  name: string;
  isActive: boolean;
  provider: StorageProvider;
}

const CACHE_TTL_MS = 60_000;

const providerCache = new Map<string, { at: number; resolved: ResolvedBackend }>();
let activeCache: { at: number; id: string | null } | null = null;

export function invalidateBackendCache(id?: string): void {
  if (id) providerCache.delete(id);
  else providerCache.clear();
  activeCache = null;
}

/** 隐式默认后端：R2 binding 承担数据面，S3 API 承担预签名分片（Workers 无法用 binding 预签名） */
export function defaultBackend(env: StorageEnv): ResolvedBackend {
  const s3 = new S3Provider("r2#s3", {
    endpoint: env.R2_ENDPOINT,
    bucket: "",
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    pathStyle: true,
  });
  return {
    id: DEFAULT_BACKEND_ID,
    kind: "r2",
    name: "Cloudflare R2",
    isActive: true,
    provider: new R2BindingProvider(DEFAULT_BACKEND_ID, env.BUCKET, s3),
  };
}

async function rowById(env: StorageEnv, id: string): Promise<BackendRow | null> {
  return env.DB.prepare("SELECT * FROM storage_backends WHERE id = ?1").bind(id).first<BackendRow>();
}

async function activeRowId(env: StorageEnv): Promise<string | null> {
  if (activeCache && Date.now() - activeCache.at < CACHE_TTL_MS) return activeCache.id;
  const row = await env.DB.prepare("SELECT id FROM storage_backends WHERE is_active = 1 LIMIT 1").first<{ id: string }>();
  activeCache = { at: Date.now(), id: row?.id ?? null };
  return activeCache.id;
}

function parseJson<T>(raw: string | null, what: string): T {
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw providerError("STORAGE_UNAVAILABLE", `${what} 配置不是合法 JSON`);
  }
}

export async function buildProvider(env: StorageEnv, row: BackendRow): Promise<StorageProvider> {
  if (row.kind === "r2") {
    const s3 = new S3Provider("r2#s3", {
      endpoint: env.R2_ENDPOINT,
      bucket: "",
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      pathStyle: true,
    });
    return new R2BindingProvider(row.id, env.BUCKET, s3);
  }

  const secretJson = row.secrets ? await decryptSecrets(row.secrets, env.STORAGE_ENC_KEY) : "";
  const secrets = parseJson<Record<string, string>>(secretJson, row.name);

  if (row.kind === "s3") {
    const cfg = parseJson<Partial<S3Config>>(row.config, row.name);
    if (!cfg.endpoint || !cfg.bucket || !secrets.accessKeyId || !secrets.secretAccessKey) {
      throw providerError("STORAGE_UNAVAILABLE", "S3 后端缺少 endpoint/bucket/凭据");
    }
    return new S3Provider(row.id, {
      endpoint: cfg.endpoint,
      bucket: cfg.bucket,
      region: cfg.region,
      pathStyle: cfg.pathStyle,
      accessKeyId: secrets.accessKeyId,
      secretAccessKey: secrets.secretAccessKey,
    });
  }

  if (row.kind === "gdrive") {
    const cfg = parseJson<Pick<GDriveConfig, "folderId" | "sharedDriveId"> & { authMode?: string }>(row.config, row.name);
    const authMode = cfg.authMode ?? (secrets.privateKey ? "service_account" : "refresh_token");
    const auth: GDriveAuth =
      authMode === "service_account"
        ? {
            mode: "service_account",
            clientEmail: secrets.clientEmail ?? "",
            privateKey: secrets.privateKey ?? "",
          }
        : {
            mode: "refresh_token",
            clientId: secrets.clientId ?? "",
            clientSecret: secrets.clientSecret ?? "",
            refreshToken: secrets.refreshToken ?? "",
          };
    if (auth.mode === "service_account" && (!auth.clientEmail || !auth.privateKey)) {
      throw providerError("STORAGE_UNAVAILABLE", "Google Drive service account 凭据不完整");
    }
    if (auth.mode === "refresh_token" && (!auth.clientId || !auth.clientSecret || !auth.refreshToken)) {
      throw providerError("STORAGE_UNAVAILABLE", "Google Drive refresh token 凭据不完整");
    }
    return new GoogleDriveProvider(row.id, {
      folderId: cfg.folderId,
      sharedDriveId: cfg.sharedDriveId,
      auth,
    });
  }

  throw providerError("STORAGE_UNAVAILABLE", `未知存储类型：${String(row.kind)}`);
}

/** 解析指定后端；id 为空或为隐式默认值时返回默认后端（不查库） */
export async function resolveBackend(env: StorageEnv, id: string | null | undefined): Promise<ResolvedBackend> {
  if (!id || id === DEFAULT_BACKEND_ID) return defaultBackend(env);
  const cached = providerCache.get(id);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.resolved;
  const row = await rowById(env, id);
  if (!row) throw providerError("STORAGE_UNAVAILABLE", "存储后端不存在");
  const resolved: ResolvedBackend = {
    id: row.id,
    kind: row.kind,
    name: row.name,
    isActive: row.is_active === 1,
    provider: await buildProvider(env, row),
  };
  providerCache.set(id, { at: Date.now(), resolved });
  return resolved;
}

/** 当前挂载的后端；未挂载时回退默认 R2 */
export async function activeBackend(env: StorageEnv): Promise<ResolvedBackend> {
  const id = await activeRowId(env);
  if (!id) return defaultBackend(env);
  return resolveBackend(env, id);
}

/** 节点所属后端；NULL 表示历史行 / 未迁移，回退默认 */
export async function backendForNode(env: StorageEnv, backendId: string | null | undefined): Promise<ResolvedBackend> {
  return resolveBackend(env, backendId ?? null);
}
