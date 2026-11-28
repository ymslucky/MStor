# 决策记录

本文件采用轻量 ADR。每条决策必须包含背景、决策、后果和状态。被替代的决策保留并标记 `Superseded`。

## ADR-0001：产品收敛为个人云盘

状态：Accepted
日期：2026-10-23

### 背景

项目曾探索多成员 workspace、邀请和 SaaS 化。家庭场景对权限复杂度、运营成本和误配风险敏感。

### 决策

MStor 收敛为个人云盘：每个 approved 用户一个私有 workspace，只提供公开外链分享，不提供成员共享空间 UI。

### 后果

- schema 保留 workspace / membership 基础，但产品不暴露团队协作。
- 用户隔离成为第一安全不变量。
- 未来重启团队空间必须新增 ADR 并设计迁移。

## ADR-0002：Cloudflare-native 架构

状态：Accepted

### 决策

使用 Cloudflare Workers + D1 + R2 + Access，不自建服务器、数据库和对象存储。

### 后果

- 运维成本低，边缘访问近。
- 必须接受 Workers CPU、D1 容量 / rows read、R2 一致性与 Cloudflare 平台限制。
- 不拆微服务；保持模块化单体。

## ADR-0003：Cloudflare Access 作为认证边界

状态：Accepted

### 决策

不在应用内自建密码、session 或 OIDC；Access 负责登录，Worker 验签 JWT 并绑定 `access_sub`。

### 后果

- 认证面小，Access 策略是准入关键。
- `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` 配置漂移会导致登录失败。
- 公开分享必须通过显式 Bypass 应用，路径范围最小化。

## ADR-0004：文件树使用邻接表 + 物化路径

状态：Accepted

### 决策

`nodes` 使用 `parent_id` + `path`，不使用闭包表作为主存储。

### 后果

- 目录移动需要更新子树 path 前缀。
- 子树范围查询和批量删除可用索引区间扫描。
- 避免 closure table 写放大与 D1 容量压力。

## ADR-0005：配额真相在 `workspaces.used_bytes`

状态：Accepted

### 决策

配额判断以 `workspaces.used_bytes` 原子更新为准，`storage_stats` 仅作四分项解释统计，每日 cron 校准兜底。

### 后果

- 高频上传不需要全表 SUM。
- 业务写必须维护 used_bytes。
- 统计 bug 不能绕过配额真相。

## ADR-0006：R2 延迟物理删除

状态：Accepted

### 决策

彻底删除节点时先登记 `orphan_objects`，cron 延迟复查引用后物理删除 R2 key。

### 后果

- 降低秒传 / 并发引用造成对象误删的风险。
- 孤儿对象存在短期计费。
- 不允许绕过队列直接删除 R2。

## ADR-0007：分享下载使用会话直链与计数去重

状态：Accepted

### 决策

密码分享验证后签发短会话，允许浏览器原生直链下载；下载使用 dedupe key，Range / 预览不重复扣减次数。

### 后果

- 大文件避免 fetch + blob 全量载入。
- 需要保护会话 cookie、过期与撤销语义。
- 下载管理器多次 Range 请求不会耗尽次数。

## ADR-0008：只保留当前规范，历史文档不入仓库

状态：Accepted
日期：2026-10-25

### 背景

仓库曾积累大量日期式方案、过程报告和过期迁移说明，与当前实现冲突，导致事实来源不清。

### 决策

仓库只保留当前有效的 AGENTS / README / SPEC / ADR / DESIGN 与测试基线。历史计划与报告通过 Git 历史追溯，不再保留在工作树。

### 后果

- 文档维护成本降低，当前事实唯一。
- 历史上下文需要查 Git，不再在目录中直观可见。
- 新增过程性报告必须放入 issue / PR，不得提交仓库。

## ADR-0009：存储层抽象为可挂载 provider

状态：Accepted
日期：2026-11-28

### 背景

R2 绑定此前直接出现在 route、data、lib 三处（`env.BUCKET.get/put/delete`，以及 `lib/r2.ts` 的 S3 预签名）。家庭场景存在「数据想落在自己已有的云盘」的需求，而硬耦合使更换存储必须改业务代码，也无法在不停机的前提下搬迁既有对象。

### 决策

1. 所有对象读写统一经 `StorageProvider` 接口（`put/get/head/remove/multipart`），业务代码只能依赖接口，不得再直接引用 `env.BUCKET`。
2. **挂载粒度是应用实例，不是用户**：任一时刻只有一个 `active` backend，用户无感知、不可选择、不可见。
3. **对象级后端指针**：`nodes.backend_id` 记录该对象所在后端；迁移期间多后端并存，读路径按指针路由。指针为 `NULL` 时回退到默认 R2 绑定（历史行与本地环境零迁移）。
4. 默认后端是 R2 binding（`kind=r2`），零配置、测试与生产一致；外部存储通过 `storage_backends` 表挂载。
5. 凭据（access key、service account JSON、refresh token）以 AES-256-GCM 加密后入库，主密钥只存在 Worker secret `STORAGE_ENC_KEY`。
6. provider 显式声明能力：`capabilities.multipart` / `parallelParts` / `presignedParts` / `serverSideCopy`。调用方按能力降级，不按 kind 分支。

### 后果

- 读路径多一次后端解析，isolate 内按 id 缓存，成本可忽略。
- Google Drive 的分片必须**串行**且每片需带偏移与总长度，因此 `presignPart` 接收 `{ offset, length, totalSize }` 而不是只收 partNumber。
- 去重限定在同一后端内（跨后端按 hash 领取会引入跨 provider 的复制语义，明确不做）。
- 缩略图、版本对象同样携带后端指针；`orphan_objects` 增加 `backend_id`，清扫按后端分组执行。
- 新增任何 provider 只需实现接口 + 一个 kind 分支的配置解析，不改业务代码。

## ADR-0010：存储迁移采用对象级搬迁作业

状态：Accepted
日期：2026-11-28

### 背景

挂载外部存储后，既有对象需要从旧后端搬到新后端，且家庭网盘不能接受长时间停机；大文件搬迁失败必须可续跑、可回滚。

### 决策

1. 新建 `storage_jobs` 作业，记录 `source/target` 后端、游标、计数与状态（`running/paused/cancelled/done/failed`）。
2. 作业按 `(created_at, id)` 游标分批读取源后端对象，**按 `(backend_id, object_key)` 分组**后逐组搬迁，避免去重/复制产生的共享对象被重复搬运。
3. 每组流程：`source.get` → `target.put` → 校验 `size` 且（有 sha256 时）比对哈希 → **单个 D1 batch** 更新所有引用行的指针 → 旧 key 登记 `orphan_objects`（延迟 1 小时复查引用后物理删除）。
4. 迁移期间新写入直接落当前 active 后端（前向双写），读路径始终按对象指针路由，因此无需停机、无需读写双份。
5. 作业由 cron 每分钟推进一批（默认 8 组/次，远低于子请求预算），也可由管理员手动触发单批；失败项计入 `storage_job_failures` 并在后续批次重试，超过 3 次标记 `dead`。
6. 取消只停止推进，不回滚已完成的指针切换——指针已切换的对象读路径仍然正确；回滚 = 反向再建一个作业。

### 后果

- 迁移是**幂等**的：重复搬运同一组只会覆盖目标对象并重复切换同一指针。
- 旧对象在宽限期后由 cron 物理删除，期间双份计费（可接受，且可观测）。
- 搬迁吞吐受 provider 带宽与 Workers 子请求预算约束，大库需要多小时到数天；进度对管理员可见。
- 若目标后端容量不足，作业在 `put` 阶段失败并计入失败项，不会产生悬空指针。
