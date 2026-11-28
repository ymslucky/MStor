import type {
  CompletedPart,
  MultipartApi,
  ObjectBody,
  ObjectHead,
  PresignPartInput,
  PresignedPart,
  PutBody,
  PutOptions,
  RangeSpec,
  StoredObject,
  StorageCapabilities,
  StorageProvider,
} from "./types";
import { providerError } from "./types";

/**
 * Google Drive provider（ADR-0009）。
 *
 * 与 S3 的差异（都已收进实现，调用方不感知）：
 * - 对象引用是 Drive file id，不是路径；
 * - 所有写入走 resumable upload（可流式、可断点续传）；
 * - 分片必须**串行**且每片携带 `Content-Range: bytes a-b/total`（capabilities.parallelParts=false）；
 * - 不支持批量删除，按 4 并发逐条删除。
 */

export type GDriveAuth =
  | {
      mode: "service_account";
      clientEmail: string;
      /** PEM PKCS#8 私钥 */
      privateKey: string;
    }
  | {
      mode: "refresh_token";
      clientId: string;
      clientSecret: string;
      refreshToken: string;
    };

export interface GDriveConfig {
  /** 目标文件夹 id；缺省落在「我的云端硬盘」根目录 */
  folderId?: string;
  /** 共享盘 id（团队盘） */
  sharedDriveId?: string;
  auth: GDriveAuth;
}

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/drive";

interface TokenCache {
  token: string;
  expiresAt: number;
}

export class GoogleDriveProvider implements StorageProvider {
  readonly kind = "gdrive" as const;
  readonly capabilities: StorageCapabilities = {
    multipart: true,
    parallelParts: false, // resumable 会话是顺序的
    presignedParts: true, // session URI 自带授权，客户端可直传
    serverSideCopy: true,
  };
  readonly multipart: MultipartApi;
  private cached: TokenCache | null = null;

  constructor(
    readonly id: string,
    private readonly cfg: GDriveConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.multipart = {
      create: (key, opts) => this.createMultipart(key, opts),
      presignPart: (input) => this.presignPart(input),
      complete: (key, uploadId) => this.completeMultipart(key, uploadId),
      abort: (key, uploadId) => this.abortMultipart(key, uploadId),
    };
  }

  // —— 认证 ——

  private async accessToken(): Promise<string> {
    if (this.cached && this.cached.expiresAt > Date.now() + 30_000) return this.cached.token;
    const token =
      this.cfg.auth.mode === "service_account"
        ? await this.serviceAccountToken(this.cfg.auth)
        : await this.refreshTokenGrant(this.cfg.auth);
    this.cached = { token: token.token, expiresAt: Date.now() + token.expiresIn * 1000 };
    return token.token;
  }

  private async serviceAccountToken(auth: Extract<GDriveAuth, { mode: "service_account" }>): Promise<{ token: string; expiresIn: number }> {
    const now = Math.floor(Date.now() / 1000);
    const claim = { iss: auth.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 };
    const assertion = await signJwt(claim, auth.privateKey);
    return this.exchangeToken({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    });
  }

  private async refreshTokenGrant(auth: Extract<GDriveAuth, { mode: "refresh_token" }>): Promise<{ token: string; expiresIn: number }> {
    return this.exchangeToken({
      grant_type: "refresh_token",
      client_id: auth.clientId,
      client_secret: auth.clientSecret,
      refresh_token: auth.refreshToken,
    });
  }

  private async exchangeToken(form: Record<string, string>): Promise<{ token: string; expiresIn: number }> {
    const res = await this.fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
    if (!res.ok) throw providerError("STORAGE_UNAVAILABLE", `Google 令牌交换失败：${res.status}`);
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) throw providerError("STORAGE_UNAVAILABLE", "Google 令牌响应缺少 access_token");
    return { token: data.access_token, expiresIn: data.expires_in ?? 3600 };
  }

  private async authHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    return { authorization: `Bearer ${await this.accessToken()}`, ...extra };
  }

  private driveQuery(extra: Record<string, string> = {}): string {
    const params = new URLSearchParams({ supportsAllDrives: "true", ...extra });
    return params.toString();
  }

  private fileMeta(key: string) {
    // Drive 名称里出现「/」可读性差，用下划线替换；原始 key 只作为 MStor 内部引用
    const name = key.replace(/\//g, "_");
    const parents = this.cfg.folderId ? [this.cfg.folderId] : undefined;
    return JSON.stringify({ name, parents });
  }

  // —— 数据面 ——

  async put(key: string, body: PutBody, opts?: PutOptions): Promise<StoredObject> {
    const session = await this.createResumableSession(key, opts);
    const buffered = body instanceof Uint8Array || body instanceof ArrayBuffer ? body : null;
    const known = opts?.contentLength ?? (buffered ? (buffered instanceof Uint8Array ? buffered.byteLength : buffered.byteLength) : undefined);
    // 有已知长度时直接流式直传（迁移大文件依赖这点）；否则退回缓冲，避免 Drive 拒绝无长度的单次上传
    const payload = (buffered ?? (known !== undefined ? (body as ReadableStream) : await new Response(body as ReadableStream).arrayBuffer())) as BodyInit;
    const size = known ?? (payload instanceof ArrayBuffer ? payload.byteLength : 0);
    const res = await this.fetchImpl(session, {
      method: "PUT",
      headers: {
        "content-length": String(size),
        ...(opts?.contentType ? { "content-type": opts.contentType } : {}),
      },
      body: payload,
    });
    if (!res.ok) throw providerError("STORAGE_PUT_FAILED", `Drive 上传失败：${res.status}`);
    const data = (await res.json()) as { id?: string; size?: string };
    const id = data.id;
    if (!id) throw providerError("STORAGE_PUT_FAILED", "Drive 上传响应缺少 id");
    // 大小以存储端为准：优先响应的 size 字段，缺失时回读元数据
    const actual = data.size !== undefined ? Number(data.size) : (await this.head(id))?.size;
    return { key: id, size: actual ?? size };
  }

  async get(ref: string, range?: RangeSpec): Promise<ObjectBody | null> {
    const headers = await this.authHeaders();
    if (range) {
      headers.range = range.length !== undefined
        ? `bytes=${range.offset}-${range.offset + range.length - 1}`
        : `bytes=${range.offset}-`;
    }
    const res = await this.fetchImpl(`${API}/files/${encodeURIComponent(ref)}?${this.driveQuery({ alt: "media" })}`, { headers });
    if (res.status === 404) return null;
    if (!res.ok) throw providerError("STORAGE_GET_FAILED", `Drive 读取失败：${res.status}`);
    return {
      body: res.body as ReadableStream<Uint8Array>,
      size: totalSizeFrom(res.headers.get("content-range"), res.headers.get("content-length")),
      contentType: res.headers.get("content-type") ?? undefined,
    };
  }

  async head(ref: string): Promise<ObjectHead | null> {
    const res = await this.fetchImpl(
      `${API}/files/${encodeURIComponent(ref)}?${this.driveQuery({ fields: "id,size,mimeType" })}`,
      { headers: await this.authHeaders() },
    );
    if (res.status === 404) return null;
    if (!res.ok) throw providerError("STORAGE_HEAD_FAILED", `Drive 元数据读取失败：${res.status}`);
    const data = (await res.json()) as { size?: string; mimeType?: string };
    return { size: Number(data.size ?? 0), contentType: data.mimeType };
  }

  async remove(refs: string[]): Promise<void> {
    // Drive 无批量删除；4 并发逐条删，404 视为成功
    const queue = [...refs];
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (;;) {
        const ref = queue.shift();
        if (!ref) return;
        const res = await this.fetchImpl(`${API}/files/${encodeURIComponent(ref)}?${this.driveQuery()}`, {
          method: "DELETE",
          headers: await this.authHeaders(),
        });
        if (!res.ok && res.status !== 404) throw providerError("STORAGE_DELETE_FAILED", `Drive 删除失败：${res.status}`);
      }
    });
    await Promise.all(workers);
  }

  // —— 分片 ——

  private async createResumableSession(key: string, opts?: PutOptions): Promise<string> {
    const res = await this.fetchImpl(`${UPLOAD}/files?${this.driveQuery({ uploadType: "resumable", fields: "id" })}`, {
      method: "POST",
      headers: await this.authHeaders({
        "content-type": "application/json; charset=UTF-8",
        "x-upload-content-type": opts?.contentType ?? "application/octet-stream",
        ...(opts?.contentLength !== undefined ? { "x-upload-content-length": String(opts.contentLength) } : {}),
      }),
      body: this.fileMeta(key),
    });
    if (!res.ok) throw providerError("STORAGE_MULTIPART_FAILED", `Drive 创建上传会话失败：${res.status}`);
    const location = res.headers.get("location");
    if (!location) throw providerError("STORAGE_MULTIPART_FAILED", "Drive 上传会话缺少 Location");
    return location;
  }

  private async createMultipart(key: string, opts?: PutOptions): Promise<{ uploadId: string }> {
    // 先建空文件，再把 resumable 会话绑到该 file id 上：完成时无需回读响应即可知道引用
    const meta = await this.fetchImpl(`${API}/files?${this.driveQuery({ fields: "id" })}`, {
      method: "POST",
      headers: await this.authHeaders({ "content-type": "application/json; charset=UTF-8" }),
      body: this.fileMeta(key),
    });
    if (!meta.ok) throw providerError("STORAGE_MULTIPART_FAILED", `Drive 预建文件失败：${meta.status}`);
    const { id } = (await meta.json()) as { id?: string };
    if (!id) throw providerError("STORAGE_MULTIPART_FAILED", "Drive 预建文件缺少 id");
    const session = await this.createResumableSessionFor(id, opts);
    return { uploadId: `${id}|${session}` };
  }

  private async createResumableSessionFor(fileId: string, opts?: PutOptions): Promise<string> {
    const res = await this.fetchImpl(`${UPLOAD}/files/${encodeURIComponent(fileId)}?${this.driveQuery({ uploadType: "resumable", fields: "id" })}`, {
      method: "POST",
      headers: await this.authHeaders({
        "content-type": "application/json; charset=UTF-8",
        ...(opts?.contentLength !== undefined ? { "x-upload-content-length": String(opts.contentLength) } : {}),
      }),
    });
    if (!res.ok) throw providerError("STORAGE_MULTIPART_FAILED", `Drive 创建分片会话失败：${res.status}`);
    const location = res.headers.get("location");
    if (!location) throw providerError("STORAGE_MULTIPART_FAILED", "Drive 分片会话缺少 Location");
    return location;
  }

  private async presignPart(input: PresignPartInput): Promise<PresignedPart> {
    // uploadId = `${fileId}|${sessionUrl}`；sessionUrl 自带 upload_id，客户端 PUT 不需要 Authorization
    const sep = input.uploadId.indexOf("|");
    if (sep < 0) throw providerError("STORAGE_MULTIPART_FAILED", "Drive 上传会话 id 非法");
    const session = input.uploadId.slice(sep + 1);
    const end = input.offset + input.length - 1;
    return {
      url: session,
      headers: { "content-range": `bytes ${input.offset}-${end}/${input.totalSize}` },
    };
  }

  private async completeMultipart(_key: string, uploadId: string): Promise<StoredObject> {
    const fileId = uploadId.split("|")[0];
    const head = await this.head(fileId);
    return { key: fileId, size: head?.size ?? 0 };
  }

  private async abortMultipart(_key: string, uploadId: string): Promise<void> {
    const [fileId, session] = uploadId.split("|");
    // 尽力而为：先取消会话，再删除预建的空文件
    if (session) {
      await this.fetchImpl(session, { method: "DELETE" }).catch(() => undefined);
    }
    if (fileId) {
      await this.fetchImpl(`${API}/files/${encodeURIComponent(fileId)}?${this.driveQuery()}`, {
        method: "DELETE",
        headers: await this.authHeaders(),
      }).catch(() => undefined);
    }
  }
}

// —— JWT 签名（service account）——

function pemToDer(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const raw = atob(body);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes.buffer;
}

function b64url(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signJwt(claims: Record<string, unknown>, privateKeyPem: string): Promise<string> {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify(claims));
  const data = new TextEncoder().encode(`${header}.${payload}`);
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, data));
  return `${header}.${payload}.${b64url(sig)}`;
}

function totalSizeFrom(contentRange: string | null, contentLength: string | null): number {
  if (contentRange) {
    const m = /\/(\d+)$/.exec(contentRange);
    if (m) return Number(m[1]);
  }
  return contentLength ? Number(contentLength) : 0;
}

export type { CompletedPart };
