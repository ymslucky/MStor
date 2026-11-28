/**
 * 存储抽象契约（ADR-0009）。
 *
 * 业务代码只依赖本文件；后端差异（R2 binding / S3 兼容 / Google Drive）收敛在 provider 实现里。
 * 关键约束：
 * - `put` 返回 provider 内的对象引用（S3/R2 是路径，Drive 是 file id），调用方必须使用返回值；
 * - 分片签名接收 offset/length/totalSize，因为 Drive 的 resumable 会话需要绝对字节区间；
 * - 能力由 capabilities 声明，调用方按能力降级，不按 kind 分支。
 */

export type StorageKind = "r2" | "s3" | "gdrive";

export interface StorageCapabilities {
  /** 是否支持（或已模拟）分片上传 */
  multipart: boolean;
  /** 分片可否并发 */
  parallelParts: boolean;
  /** 分片是否由客户端直传预签名 URL */
  presignedParts: boolean;
  /** 是否支持服务端复制（否则读+写） */
  serverSideCopy: boolean;
}

export interface PutOptions {
  contentType?: string;
  /** 已知字节数时提供：S3/Drive 需要 content-length 才能流式直传（缺省则退化为缓冲） */
  contentLength?: number;
}

export interface RangeSpec {
  offset: number;
  /** 缺省表示直到末尾 */
  length?: number;
}

/** provider 内对象引用：S3/R2 为 key，Drive 为 file id */
export type ObjectRef = string;

export interface StoredObject {
  key: ObjectRef;
  size: number;
}

export interface ObjectHead {
  size: number;
  contentType?: string;
  etag?: string;
}

export interface ObjectBody {
  body: ReadableStream<Uint8Array>;
  /** 对象总大小（Range 请求也为总大小） */
  size: number;
  contentType?: string;
  etag?: string;
}

export interface PresignPartInput {
  key: ObjectRef;
  uploadId: string;
  partNumber: number;
  offset: number;
  length: number;
  totalSize: number;
}

export interface PresignedPart {
  url: string;
  /** 客户端 PUT 时必须携带的额外头（Drive 的 Content-Range） */
  headers?: Record<string, string>;
}

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

export interface MultipartApi {
  create(key: string, opts?: PutOptions): Promise<{ uploadId: string }>;
  presignPart(input: PresignPartInput): Promise<PresignedPart>;
  complete(key: ObjectRef, uploadId: string, parts?: CompletedPart[]): Promise<StoredObject>;
  abort(key: ObjectRef, uploadId: string): Promise<void>;
}

export type PutBody = ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array;

export interface StorageProvider {
  readonly kind: StorageKind;
  /** 后端 id（隐式默认后端为 "r2"） */
  readonly id: string;
  readonly capabilities: StorageCapabilities;
  put(key: string, body: PutBody, opts?: PutOptions): Promise<StoredObject>;
  get(ref: ObjectRef, range?: RangeSpec): Promise<ObjectBody | null>;
  head(ref: ObjectRef): Promise<ObjectHead | null>;
  /** 批量删除，幂等；不存在的对象不报错 */
  remove(refs: ObjectRef[]): Promise<void>;
  readonly multipart: MultipartApi;
}

/** 隐式默认后端 id：历史行 backend_id IS NULL 时回退到它（R2 binding，零配置） */
export const DEFAULT_BACKEND_ID = "r2";

export function providerError(code: string, message: string): Error {
  const e = new Error(message) as Error & { code: string; storageError: true };
  e.code = code;
  e.storageError = true;
  return e;
}
