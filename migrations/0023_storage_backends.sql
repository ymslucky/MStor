-- 0023：存储层抽象（ADR-0009）与迁移作业（ADR-0010）
-- 破坏性：无。全部为 additive：
--   * nodes.backend_id / thumb_backend_id：对象级后端指针，NULL = 历史行，回退默认 R2 绑定
--   * uploads.backend_id：分片会话所在后端（complete 时写入节点指针）
--   * orphan_objects.backend_id：清扫时按后端分组，避免删错 provider
--   * storage_backends / storage_jobs / storage_job_failures：挂载与搬迁

ALTER TABLE nodes ADD COLUMN backend_id TEXT;
ALTER TABLE nodes ADD COLUMN thumb_backend_id TEXT;
CREATE INDEX IF NOT EXISTS idx_nodes_backend ON nodes(backend_id);

ALTER TABLE uploads ADD COLUMN backend_id TEXT;

ALTER TABLE orphan_objects ADD COLUMN backend_id TEXT;
CREATE INDEX IF NOT EXISTS idx_orphan_backend ON orphan_objects(backend_id);

-- 挂载的后端：is_active 部分唯一索引保证「单实例挂载」
CREATE TABLE IF NOT EXISTS storage_backends (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('r2','s3','gdrive')),
  name TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  secrets TEXT,
  is_active INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0,1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_storage_backends_active ON storage_backends(is_active) WHERE is_active = 1;

-- 迁移作业：游标式推进，避免为每个对象物化一行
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

-- 失败项：超过重试上限标记 dead，不阻塞其余对象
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
