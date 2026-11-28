import { AwsClient } from "aws4fetch";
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
 * S3 兼容 provider：R2 的 S3 API、AWS S3、MinIO 等。
 * 既承载「外部 S3 挂载」，也承载 R2 绑定后端的分片上传（Workers 无法用 binding 预签名）。
 */

export interface S3Config {
  /** 形如 https://<account>.r2.cloudflarestorage.com 或 https://s3.us-east-1.amazonaws.com；
   *  若 bucket 为空，则 endpoint 自身已含桶路径（兼容现有的 R2_ENDPOINT 约定） */
  endpoint: string;
  bucket: string;
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** true = endpoint/bucket/key；false = bucket.endpoint/key（虚拟主机风格） */
  pathStyle?: boolean;
}

function baseUrl(cfg: S3Config): string {
  const endpoint = cfg.endpoint.replace(/\/+$/, "");
  if (!cfg.bucket) return endpoint;
  if (cfg.pathStyle === false) {
    const url = new URL(endpoint);
    return `${url.protocol}//${cfg.bucket}.${url.host}`;
  }
  return `${endpoint}/${cfg.bucket}`;
}

function objectUrl(cfg: S3Config, key: string): string {
  return `${baseUrl(cfg)}/${key}`;
}

function encodeKey(key: string): string {
  return key
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function client(cfg: S3Config): AwsClient {
  return new AwsClient({
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    service: "s3",
    region: cfg.region ?? "auto",
  });
}

function toStream(body: unknown): ReadableStream<Uint8Array> {
  return body as ReadableStream<Uint8Array>;
}

export class S3Provider implements StorageProvider {
  readonly kind = "s3" as const;
  readonly capabilities: StorageCapabilities = {
    multipart: true,
    parallelParts: true,
    presignedParts: true,
    serverSideCopy: true,
  };
  readonly multipart: MultipartApi;

  constructor(
    readonly id: string,
    private readonly cfg: S3Config,
  ) {
    this.multipart = {
      create: (key, opts) => this.createMultipart(key, opts),
      presignPart: (input) => this.presignPart(input),
      complete: (key, uploadId, parts) => this.completeMultipart(key, uploadId, parts ?? []),
      abort: (key, uploadId) => this.abortMultipart(key, uploadId),
    };
  }

  async put(key: string, body: PutBody, opts?: PutOptions): Promise<StoredObject> {
    const headers: Record<string, string> = {};
    if (opts?.contentType) headers["content-type"] = opts.contentType;
    if (opts?.contentLength !== undefined) headers["content-length"] = String(opts.contentLength);
    const res = await client(this.cfg).fetch(objectUrl(this.cfg, encodeKey(key)), {
      method: "PUT",
      headers,
      body: body as BodyInit,
    });
    if (!res.ok) throw providerError("STORAGE_PUT_FAILED", `S3 put 失败：${res.status}`);
    // 大小以存储端为准：content-length 可能来自客户端声明，不能作为配额依据
    const head = await this.head(key);
    const size = head?.size ?? opts?.contentLength ?? 0;
    return { key, size };
  }

  async get(ref: string, range?: RangeSpec): Promise<ObjectBody | null> {
    const headers: Record<string, string> = {};
    if (range) {
      headers.range = range.length !== undefined
        ? `bytes=${range.offset}-${range.offset + range.length - 1}`
        : `bytes=${range.offset}-`;
    }
    const res = await client(this.cfg).fetch(objectUrl(this.cfg, encodeKey(ref)), { headers });
    if (res.status === 404) return null;
    if (!res.ok) throw providerError("STORAGE_GET_FAILED", `S3 get 失败：${res.status}`);
    const total = totalSizeFrom(res.headers.get("content-range"), res.headers.get("content-length"));
    return {
      body: toStream(res.body),
      size: total,
      contentType: res.headers.get("content-type") ?? undefined,
      etag: res.headers.get("etag") ?? undefined,
    };
  }

  async head(ref: string): Promise<ObjectHead | null> {
    const res = await client(this.cfg).fetch(objectUrl(this.cfg, encodeKey(ref)), { method: "HEAD" });
    if (res.status === 404) return null;
    if (!res.ok) throw providerError("STORAGE_HEAD_FAILED", `S3 head 失败：${res.status}`);
    const len = res.headers.get("content-length");
    return {
      size: len ? Number(len) : 0,
      contentType: res.headers.get("content-type") ?? undefined,
      etag: res.headers.get("etag") ?? undefined,
    };
  }

  async remove(refs: string[]): Promise<void> {
    for (const ref of refs) {
      const res = await client(this.cfg).fetch(objectUrl(this.cfg, encodeKey(ref)), { method: "DELETE" });
      // 404 视为已删除；其余错误向上抛，由调用方决定是否中止
      if (!res.ok && res.status !== 404) throw providerError("STORAGE_DELETE_FAILED", `S3 delete 失败：${res.status}`);
    }
  }

  private async createMultipart(key: string, _opts?: PutOptions): Promise<{ uploadId: string }> {
    const res = await client(this.cfg).fetch(`${objectUrl(this.cfg, encodeKey(key))}?uploads`, { method: "POST" });
    if (!res.ok) throw providerError("STORAGE_MULTIPART_FAILED", `创建分片会话失败：${res.status}`);
    const xml = await res.text();
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(xml)?.[1];
    if (!uploadId) throw providerError("STORAGE_MULTIPART_FAILED", "分片会话响应缺少 UploadId");
    return { uploadId };
  }

  private async presignPart(input: PresignPartInput): Promise<PresignedPart> {
    const url = `${objectUrl(this.cfg, encodeKey(input.key))}?partNumber=${input.partNumber}&uploadId=${encodeURIComponent(input.uploadId)}&X-Amz-Expires=3600`;
    const signed = await client(this.cfg).sign(new Request(url, { method: "PUT" }), { aws: { signQuery: true } });
    return { url: signed.url };
  }

  private async completeMultipart(key: string, uploadId: string, parts: CompletedPart[]): Promise<StoredObject> {
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const body = `<CompleteMultipartUpload>${sorted
      .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`)
      .join("")}</CompleteMultipartUpload>`;
    const res = await client(this.cfg).fetch(
      `${objectUrl(this.cfg, encodeKey(key))}?uploadId=${encodeURIComponent(uploadId)}`,
      { method: "POST", body, headers: { "content-type": "application/xml" } },
    );
    if (!res.ok) throw providerError("STORAGE_MULTIPART_FAILED", `完成分片失败：${res.status}`);
    // 实际大小由调用方（complete 路由）用 head 校验，这里不额外发一次 HEAD
    return { key, size: 0 };
  }

  private async abortMultipart(key: string, uploadId: string): Promise<void> {
    // 尽力而为：不检查响应状态（网络抖动时也不阻塞客户端清理流程）
    await client(this.cfg).fetch(
      `${objectUrl(this.cfg, encodeKey(key))}?uploadId=${encodeURIComponent(uploadId)}`,
      { method: "DELETE" },
    );
  }
}

function totalSizeFrom(contentRange: string | null, contentLength: string | null): number {
  if (contentRange) {
    const m = /\/(\d+)$/.exec(contentRange);
    if (m) return Number(m[1]);
  }
  return contentLength ? Number(contentLength) : 0;
}
