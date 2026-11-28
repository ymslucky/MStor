import type {
  ObjectBody,
  ObjectHead,
  PutBody,
  PutOptions,
  RangeSpec,
  StoredObject,
  StorageCapabilities,
  StorageProvider,
} from "./types";
import { providerError } from "./types";

/**
 * R2 binding provider：默认后端，零配置（ADR-0009）。
 *
 * 数据面走 binding（无出口流量、无签名开销）；分片上传无法用 binding 预签名，
 * 因此委派给 S3 provider（同一 bucket 的 S3 API + Worker secret 凭据），
 * 与改造前的行为等价，只是被收进 provider 内部。
 */
export class R2BindingProvider implements StorageProvider {
  readonly kind = "r2" as const;
  readonly capabilities: StorageCapabilities = {
    multipart: true,
    parallelParts: true,
    presignedParts: true,
    serverSideCopy: false,
  };
  readonly multipart;

  constructor(
    readonly id: string,
    private readonly bucket: R2Bucket,
    multipartBackend: StorageProvider,
  ) {
    this.multipart = multipartBackend.multipart;
  }

  async put(key: string, body: PutBody, opts?: PutOptions): Promise<StoredObject> {
    const obj = await this.bucket.put(key, body as Parameters<R2Bucket["put"]>[1], {
      httpMetadata: opts?.contentType ? { contentType: opts.contentType } : undefined,
    });
    if (!obj) throw providerError("STORAGE_PUT_FAILED", "R2 put 未返回对象");
    return { key, size: obj.size };
  }

  async get(ref: string, range?: RangeSpec): Promise<ObjectBody | null> {
    const obj = range
      ? await this.bucket.get(ref, range.length !== undefined
        ? { range: { offset: range.offset, length: range.length } }
        : { range: { offset: range.offset } })
      : await this.bucket.get(ref);
    if (!obj) return null;
    return {
      body: obj.body as ReadableStream<Uint8Array>,
      size: obj.size,
      contentType: obj.httpMetadata?.contentType,
      etag: obj.httpEtag,
    };
  }

  async head(ref: string): Promise<ObjectHead | null> {
    const obj = await this.bucket.head(ref);
    if (!obj) return null;
    return { size: obj.size, contentType: obj.httpMetadata?.contentType, etag: obj.httpEtag };
  }

  async remove(refs: string[]): Promise<void> {
    // R2 binding 支持批量删除（≤1000/次），调用方需自行分片
    if (refs.length) await this.bucket.delete(refs);
  }
}
