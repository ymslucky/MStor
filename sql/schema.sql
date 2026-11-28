-- ============================================================
-- MStor 当前 Schema（个人云盘 + Access 身份 + 物化路径）
-- 新环境一次性建库：npx wrangler d1 execute mstor --remote --file=sql/schema.sql
-- 既有环境必须使用 migrations/；迁移链与本文件保持等价。
-- 校验：npm run check:schema（node:sqlite 内存库执行全量 DDL + 不变量断言）

-- ============================================================

-- 身份：认证由 Cloudflare Access（GitHub IdP）在边缘承担，access_sub = JWT sub 为唯一锚点；
-- 不自建密码与会话。email 仅作展示（GitHub 私有邮箱时可为 NULL）。
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  access_sub TEXT NOT NULL UNIQUE,
  email TEXT,
  access_bound_at INTEGER,
  approved_at INTEGER,
  name TEXT NOT NULL,
  platform_admin INTEGER NOT NULL DEFAULT 0 CHECK (platform_admin IN (0,1)),
  disabled_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_pending ON users(approved_at) WHERE approved_at IS NULL;

-- 租户：workspaces.used_bytes 是配额真相（单条原子 UPDATE 校验），storage_stats 是解释性四分项
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT UNIQUE,
  quota_bytes INTEGER NOT NULL,
  used_bytes INTEGER NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  created_at INTEGER NOT NULL
);

-- 成员：platform_admin 与 workspace 角色正交；一个用户可属多个 workspace
CREATE TABLE IF NOT EXISTS memberships (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','member')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id);
CREATE INDEX IF NOT EXISTS idx_memberships_user_created ON memberships(user_id, created_at, workspace_id, role);
CREATE INDEX IF NOT EXISTS idx_memberships_workspace_created ON memberships(workspace_id, created_at);

-- 文件树：邻接表(parent_id) + 物化路径(path=祖先 id 链)，隔离维度 workspace_id 置于索引前缀。
-- 根哨兵行：每个 workspace 恰好一行（parent_id='' AND name=''），由部分唯一索引保证。
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  created_by TEXT REFERENCES users(id),        -- 根哨兵行无作者（NULL），真实节点必填
  parent_id TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '/',
  name TEXT NOT NULL,
  is_dir INTEGER NOT NULL CHECK (is_dir IN (0,1)),
  r2_key TEXT,                                 -- 对象在其所属后端内的引用（S3/R2 为 key，Drive 为 file id）
  backend_id TEXT,                             -- 对象级后端指针（ADR-0009）；NULL = 历史行，回退默认 R2 绑定
  thumb_backend_id TEXT,                       -- 缩略图所在后端；NULL 表示与默认后端一致
  size INTEGER,
  mime TEXT,
  sha256 TEXT,
  content_version INTEGER NOT NULL DEFAULT 1,
  thumb_key TEXT,
  width INTEGER,
  height INTEGER,
  taken_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_root ON nodes(workspace_id) WHERE parent_id = '' AND name = '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_name_active ON nodes(workspace_id, parent_id, name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_nodes_listing ON nodes(workspace_id, parent_id, is_dir DESC, name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(workspace_id, name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_nodes_path ON nodes(workspace_id, path);
CREATE INDEX IF NOT EXISTS idx_nodes_sha ON nodes(workspace_id, sha256);
CREATE INDEX IF NOT EXISTS idx_nodes_r2key ON nodes(r2_key);
CREATE INDEX IF NOT EXISTS idx_nodes_backend ON nodes(backend_id);
CREATE INDEX IF NOT EXISTS idx_nodes_trash ON nodes(workspace_id, deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_nodes_thumb ON nodes(workspace_id, thumb_key) WHERE thumb_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_nodes_dirs_tree ON nodes(workspace_id, path, name) WHERE is_dir = 1 AND deleted_at IS NULL AND name <> '';

-- 分享：token 外部可见；max_downloads 由原子 UPDATE 扣减；撤销即 revoked_at
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  expires_at INTEGER,
  max_downloads INTEGER,
  downloads INTEGER NOT NULL DEFAULT 0,
  last_download_at INTEGER,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_shares_node ON shares(node_id);
CREATE INDEX IF NOT EXISTS idx_shares_active ON shares(workspace_id, created_at DESC) WHERE revoked_at IS NULL;
-- 分享提取码失败尝试（按 token+IP 哈希，5 次/10 分钟，锁定 10 分钟）
CREATE TABLE IF NOT EXISTS share_auth_attempts (
  key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  window_start INTEGER NOT NULL,
  blocked_until INTEGER
);
CREATE INDEX IF NOT EXISTS idx_share_auth_window ON share_auth_attempts(window_start);
-- 密码分享短会话：匿名直链下载通过 HttpOnly cookie 授权，避免 fetch+blob 全量载入
CREATE TABLE IF NOT EXISTS share_sessions (
  id TEXT PRIMARY KEY,
  share_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_share_sessions_expires ON share_sessions(expires_at);

-- 分享下载明细：dedupe_key 防 Range/下载管理器重复计数
CREATE TABLE IF NOT EXISTS share_downloads (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  share_id TEXT NOT NULL,
  ip_hash TEXT,
  ua_hash TEXT,
  dedupe_key TEXT,
  success INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_share_downloads ON share_downloads(share_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_share_downloads_dedupe ON share_downloads(share_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

-- 分片上传会话：idempotency_key 防重复 init 产生第二个 R2 multipart
CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  owner_id TEXT NOT NULL REFERENCES users(id),
  parent_id TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT,
  r2_key TEXT NOT NULL,
  r2_upload_id TEXT NOT NULL,
  backend_id TEXT,                             -- 分片会话所在后端；complete 时写入节点指针
  idempotency_key TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completing','done','aborted')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_uploads_idem ON uploads(workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_uploads_open ON uploads(status, created_at) WHERE status IN ('pending','completing');

-- 版本：copy-on-write；不与当前节点原地覆盖
CREATE TABLE IF NOT EXISTS file_versions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  version_no INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT,
  mime TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_versions_no ON file_versions(node_id, version_no);
CREATE INDEX IF NOT EXISTS idx_versions_node ON file_versions(workspace_id, node_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_versions_key ON file_versions(workspace_id, r2_key);
CREATE INDEX IF NOT EXISTS idx_versions_expire ON file_versions(workspace_id, expires_at) WHERE expires_at IS NOT NULL;

-- 审计：与业务写同 batch 落库
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT,
  actor_id TEXT,
  action TEXT NOT NULL,
  target_id TEXT,
  meta TEXT,
  request_id TEXT,
  category TEXT NOT NULL DEFAULT 'security',
  result TEXT NOT NULL DEFAULT 'success',
  severity TEXT NOT NULL DEFAULT 'info',
  actor_ip_hash TEXT,
  actor_ua TEXT,
  resource_type TEXT,
  resource_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_ws_time ON audit_events(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor_time ON audit_events(actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_category_time ON audit_events(category, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_events(created_at DESC);

-- 存储四分项（解释性；配额真相在 workspaces.used_bytes）
CREATE TABLE IF NOT EXISTS storage_stats (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  active_bytes INTEGER NOT NULL DEFAULT 0,
  trash_bytes INTEGER NOT NULL DEFAULT 0,
  version_bytes INTEGER NOT NULL DEFAULT 0,
  thumb_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER
);

-- 可撤销操作（30 秒窗口）：移动/改名的逆操作载荷；删除的撤销走回收站还原
CREATE TABLE IF NOT EXISTS operations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('move','rename')),
  node_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  undone_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_operations_live ON operations(workspace_id, expires_at) WHERE undone_at IS NULL;

-- 收藏（每人每空间独立，节点删除后级联清理）
CREATE TABLE IF NOT EXISTS favorites (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, user_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_favorites_user ON favorites(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_favorites_workspace_user_time ON favorites(workspace_id, user_id, created_at DESC);

-- 最近访问（5 分钟节流：同一节点短时间重复打开不写库，避免写放大）
CREATE TABLE IF NOT EXISTS node_views (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  viewed_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, user_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_node_views_recent ON node_views(user_id, viewed_at DESC);
CREATE INDEX IF NOT EXISTS idx_node_views_workspace_user_time ON node_views(workspace_id, user_id, viewed_at DESC);

-- 标签（空间维度共享，名称在空间内唯一）与节点关联
CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tags_name ON tags(workspace_id, name);

CREATE TABLE IF NOT EXISTS node_tags (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tag_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_node_tags_node ON node_tags(node_id);

-- 站内通知（收件人维度；不做邮件投递）
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  link TEXT,
  read_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(user_id, created_at DESC) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);

-- 动态配置：scope = 'global' 或 workspace id
CREATE TABLE IF NOT EXISTS settings (
  scope TEXT NOT NULL DEFAULT 'global',
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (scope, key)
);

-- 孤儿 R2 对象登记表：彻底删除时登记候选 key，延迟复查引用后清扫（规避秒传 TOCTOU）
CREATE TABLE IF NOT EXISTS orphan_objects (
  r2_key TEXT PRIMARY KEY,
  workspace_id TEXT,
  backend_id TEXT,                             -- 所属后端；NULL 表示默认 R2 绑定
  queued_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orphan_queued ON orphan_objects(queued_at);
CREATE INDEX IF NOT EXISTS idx_orphan_backend ON orphan_objects(backend_id);

-- 存储挂载（ADR-0009）：任一时刻至多一行 is_active=1（部分唯一索引强制单实例挂载）
CREATE TABLE IF NOT EXISTS storage_backends (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('r2','s3','gdrive')),
  name TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  secrets TEXT,                                -- AES-256-GCM 密文（lib/secrets.ts），主密钥在 Worker secret
  is_active INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0,1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_storage_backends_active ON storage_backends(is_active) WHERE is_active = 1;

-- 存储迁移作业（ADR-0010）：游标式推进，不为每个对象物化一行
CREATE TABLE IF NOT EXISTS storage_jobs (
  id TEXT PRIMARY KEY,
  source_backend_id TEXT NOT NULL,
  target_backend_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','running','paused','cancelled','done','failed')),
  total_objects INTEGER NOT NULL DEFAULT 0,
  moved_objects INTEGER NOT NULL DEFAULT 0,
  moved_bytes INTEGER NOT NULL DEFAULT 0,
  failed_objects INTEGER NOT NULL DEFAULT 0,
  cursor_created_at INTEGER,
  cursor_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_storage_jobs_status ON storage_jobs(status, created_at);

CREATE TABLE IF NOT EXISTS storage_job_failures (
  job_id TEXT NOT NULL,
  backend_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  dead_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (job_id, object_key)
);

-- 文件名检索：FTS5 trigram 子串匹配；external content 让 rowid 直连 nodes，触发器 O(1) 同步。
-- 范围锁定为「仅文件名」（不做正文抽取）；目录名同样入索引（搜索文件夹是常态）。
CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(name, content = 'nodes', content_rowid = 'rowid', tokenize = 'trigram');
CREATE TRIGGER IF NOT EXISTS nodes_ai AFTER INSERT ON nodes
BEGIN
  INSERT INTO nodes_fts(rowid, name) VALUES (new.rowid, new.name);
END;
CREATE TRIGGER IF NOT EXISTS nodes_ad AFTER DELETE ON nodes
BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, name) VALUES ('delete', old.rowid, old.name);
END;
CREATE TRIGGER IF NOT EXISTS nodes_au AFTER UPDATE OF name ON nodes
BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, name) VALUES ('delete', old.rowid, old.name);
  INSERT INTO nodes_fts(rowid, name) VALUES (new.rowid, new.name);
END;
