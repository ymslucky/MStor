-- 0024：分享退出、转存进入（ADR-0011 / ADR-0012 / ADR-0013）
-- 破坏性：删除 shares / share_* 四张表及其数据（用户已确认，旧链接全部失效）。
-- 新增：transfer_links（转存链接）、import_jobs（跨实例转存作业）。

DROP TABLE IF EXISTS share_downloads;
DROP TABLE IF EXISTS share_sessions;
DROP TABLE IF EXISTS share_auth_attempts;
DROP TABLE IF EXISTS shares;

CREATE TABLE IF NOT EXISTS transfer_links (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  created_by TEXT REFERENCES users(id),
  imports INTEGER NOT NULL DEFAULT 0,
  last_import_at INTEGER,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_transfer_links_node ON transfer_links(node_id);
CREATE INDEX IF NOT EXISTS idx_transfer_links_active ON transfer_links(workspace_id, created_at DESC) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS import_jobs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  parent_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('local','remote')),
  source_origin TEXT,
  source_token TEXT,
  source_node_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','running','cancelled','done','failed')),
  total_items INTEGER NOT NULL DEFAULT 0,
  done_items INTEGER NOT NULL DEFAULT 0,
  failed_items INTEGER NOT NULL DEFAULT 0,
  manifest TEXT,
  mapping TEXT,
  cursor INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_import_jobs_status ON import_jobs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_import_jobs_workspace ON import_jobs(workspace_id, created_at DESC);
