# 存储规范

状态：Accepted
事实来源：`server/storage/**`、`migrations/0023_storage_backends.sql`、本文件
相关决策：ADR-0009（抽象）、ADR-0010（迁移作业）

## 1. 第一原则

1. 业务代码只依赖 `StorageProvider` 接口，不得直接引用 `env.BUCKET` 或拼 S3 请求。
2. 挂载粒度是**应用实例**：任一时刻只有一个 `active` backend。
3. 用户对后端**无感知**：API 响应不暴露 backend id、provider kind、凭据或存储路径。
4. 每个对象都有归属后端：`nodes.backend_id`。`NULL` 表示历史行 / 未迁移，回退默认 R2 绑定。

## 2. 接口契约

```ts
interface StorageProvider {
  readonly kind: "r2" | "s3" | "gdrive";
  readonly capabilities: {
    multipart: boolean;       // 是否支持（或已模拟）分片上传
    parallelParts: boolean;   // 分片可否并发
    presignedParts: boolean;  // 分片 URL 是否由客户端直传
    serverSideCopy: boolean;  // 是否支持服务端复制（无则读+写）
  };
  put(key, body, opts): Promise<{ key, size }>;
  get(ref, range?): Promise<{ body, size, contentType? } | null>;
  head(ref): Promise<{ size, contentType?, id? } | null>;
  remove(refs: string[]): Promise<void>;
  multipart: {
    create(key, opts): Promise<{ uploadId }>;
    presignPart(input): Promise<{ url, headers? }>;
    complete(ref, uploadId, parts?): Promise<{ key, size }>;
    abort(ref, uploadId): Promise<void>;
  };
}
```

约束：

- `put` 返回的 `key` 是该 provider 内的**对象引用**。S3/R2 形如 `{workspaceId}/{uuid}`；Google Drive 返回 file id。调用方必须使用返回值而不是自己拼的 key。
- `presignPart` 接收 `{ key, uploadId, partNumber, offset, length, totalSize }`：S3 只需 partNumber，Drive 需要偏移与总长。
- `get` 的 `range` 语义与 RFC 9110 一致，越界由调用方判定 416（见 `lib/serve.ts`）。
- `remove` 幂等；Drive 不支持批量删除时按 4 并发逐条删除，404 视为成功。

## 3. 后端能力矩阵

| 能力 | r2（binding） | s3（含 R2 S3 / MinIO） | gdrive |
|---|---|---|---|
| 小文件 put/get/head | ✅ | ✅ | ✅ |
| Range 读取 | ✅ | ✅ | ✅ |
| 分片上传 | ✅（走 S3 API） | ✅ | ✅（resumable session） |
| 分片并发 | ✅ | ✅ | ❌ 必须串行 |
| 分片 URL 客户端直传 | ✅ | ✅ | ✅（session URI 自带授权） |
| 服务端复制 | ❌ | ✅（CopyObject） | ✅（files.copy） |
| 凭据 | 无（绑定） | accessKey/secretKey | service account 或 refresh token |

调用方必须读 `capabilities` 降级，**禁止按 kind 写 if 分支**（kind 只用于配置解析）。

## 4. 配置与凭据

`storage_backends`：

| 列 | 含义 |
|---|---|
| `id` | 后端 id（uuid），内部使用，不出现在面向用户的响应里 |
| `kind` | `r2` / `s3` / `gdrive` |
| `name` | 管理员可读名称 |
| `config` | 非敏感配置 JSON：endpoint、bucket、region、folderId、authMode 等 |
| `secrets` | 加密后的敏感配置：`v1.<iv>.<ciphertext>`（AES-256-GCM，密钥来自 secret `STORAGE_ENC_KEY`） |
| `is_active` | 1 表示当前挂载；部分唯一索引保证至多一行 |

规则：

- 未配置 `STORAGE_ENC_KEY` 时，**拒绝**写入任何 secrets（返回 500 `STORAGE_KEY_MISSING`），不允许明文落库。
- 读取 secret 失败（密钥轮换、密文损坏）视为后端不可用，返回 503 `STORAGE_UNAVAILABLE`，不泄露细节。
- 列表接口只返回 `id/kind/name/is_active/created_at` 与 `config` 的白名单字段；`secrets` 永不返回。

## 5. 对象引用与去重

- 去重键 = `(workspace_id, backend_id, sha256, size)`，**不跨后端**。
- 复制（`data/copy.ts`）沿用同后端内共享对象引用，不复制字节。
- 缩略图 key = `{workspaceId}/{nodeId}.thumb`，与文件对象同属 active 后端，记录在 `nodes.thumb_backend_id`。

## 6. 迁移作业

状态机：`pending → running → (done | cancelled | failed)`，`running` 可 `paused`。

单组原子性：

```text
source.get → target.put → 校验 size（有 sha256 时比对）
   → D1 batch: 更新该 (backend,key) 所有引用行的 backend_id/key
   → orphan_objects 登记旧 key（延迟 1h 后复查引用再删）
```

- 游标：`(last_created_at, last_id)`，按 `nodes.created_at, id` 升序；组内去重后搬迁。
- 批次：默认 8 组/次；cron 每分钟推进；手动端点一次一批，便于观测。
- 失败：`storage_job_failures(job_id, backend_id, object_key, attempts, last_error, dead_at)`，后续批次重试，超过 3 次标记 dead，不阻塞其余对象。
- 取消：只停推进；已切换指针不回滚（读路径仍正确），回滚 = 反向新建作业。
- 新写入在迁移期间直接落 active 后端，因此不存在"双份新数据"。

## 7. 管理端点

全部挂在 `requireAdmin` 之后，`/api/me/admin/storage/*`：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/me/admin/storage` | 当前挂载 + 后端列表 + 对象分布 |
| POST | `/api/me/admin/storage/backends` | 新建后端（校验 + 加密 secrets） |
| PATCH | `/api/me/admin/storage/backends/:id` | 更新配置/凭据 |
| DELETE | `/api/me/admin/storage/backends/:id` | 删除（active 或仍有对象时 409） |
| POST | `/api/me/admin/storage/backends/:id/activate` | 切换挂载（不搬数据） |
| POST | `/api/me/admin/storage/backends/:id/test` | 连通性测试 |
| POST | `/api/me/admin/storage/jobs` | 创建迁移作业 |
| GET | `/api/me/admin/storage/jobs` | 作业列表 |
| POST | `/api/me/admin/storage/jobs/:id/run` | 推进一批 |
| POST | `/api/me/admin/storage/jobs/:id/cancel` | 取消 |

所有写操作记录审计：`admin.storage_backend_create|update|delete|activate`、`admin.storage_migrate_start|cancel`，severity 按 `warn`/`critical`。

## 8. 失败语义

| 场景 | 状态码 | code |
|---|---|---|
| 未配置加密密钥 | 500 | `STORAGE_KEY_MISSING` |
| 后端不可达 / 凭据失效 | 503 | `STORAGE_UNAVAILABLE` |
| 删除 active 后端 | 409 | `STORAGE_BACKEND_ACTIVE` |
| 删除仍有对象的后端 | 409 | `STORAGE_BACKEND_IN_USE` |
| 目标后端容量不足 | 507 | `STORAGE_FULL` |
| 迁移作业不存在 | 404 | `NOT_FOUND` |

## 9. 测试要求

1. 默认 R2 绑定在无 `storage_backends` 行时可用（历史行 `backend_id IS NULL`）。
2. 每个 provider adapter 对同一组契约用例（put/get/head/range/remove/分片）通过可注入的 fetch 桩验证。
3. 迁移作业：成功搬迁、哈希不匹配计入失败、重复执行幂等、取消后不再推进、旧 key 进入 `orphan_objects`。
4. 凭据永不进入响应体与日志（断言序列化结果不含 `secrets`）。
