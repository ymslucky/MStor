import { Hono } from "hono";
import type { AppEnv, Env } from "./env";
import { errorHandler } from "./lib/errors";
import { accessMiddleware } from "./middleware/access";
import { publicShares, shares } from "./routes/shares";
import { library } from "./routes/library";
import { notifications } from "./routes/notifications";
import { me } from "./routes/me";
import { files } from "./routes/files";
import { dirs } from "./routes/dirs";
import { uploads } from "./routes/uploads";
import { trash } from "./routes/trash";
import { purgeExpiredTrash, sweepOrphanObjects } from "./data/trash";
import { abortStaleUploads } from "./routes/uploads";
import { search } from "./routes/search";
import { storage } from "./routes/storage";
import { advanceRunningJobs } from "./storage/migrate";

const app = new Hono<AppEnv>();

app.onError(errorHandler);
app.notFound((c) => c.json({ error: { code: "NOT_FOUND", message: "资源不存在" } }, 404));

// health 与公开分享在认证中间件之前注册，保持免登录（登录入口由 Cloudflare Access 在边缘接管）
app.get("/api/health", (c) => c.json({ ok: true }));
// 公开分享：不参与搜索引擎索引，避免分享 token/文件名被外部收录
app.use("/api/s/*", async (c, next) => {
  c.header("referrer-policy", "no-referrer");
  c.header("x-robots-tag", "noindex, nofollow");
  await next();
});
app.route("/api/s", publicShares);

app.use("/api/*", accessMiddleware);
app.route("/api/me", me);
app.route("/api/files", files);
app.route("/api/dirs", dirs);
app.route("/api/uploads", uploads);
app.route("/api/trash", trash);
app.route("/api/search", search);
app.route("/api/shares", shares);
app.route("/api/library", library);
app.route("/api/notifications", notifications);
// 存储管理（挂载与迁移作业）：仅平台管理员，见 STORAGE.md §7
app.route("/api/me/admin/storage", storage);

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    // 每日全量校准 used_bytes 兜底（防止极端并发下冗余列漂移）；一天一次全表 SUM 成本可忽略
    ctx.waitUntil(Promise.all([
      purgeExpiredTrash(env),
      sweepOrphanObjects(env),
      abortStaleUploads(env),
      // 存储迁移作业：每分钟推进至多 3 个作业各一批（ADR-0010）
      advanceRunningJobs(env),
      // v2 schema 的配额真相在 workspaces.used_bytes；旧 users.owner_id 查询已废弃
      env.DB.prepare("DELETE FROM share_auth_attempts WHERE window_start < ?1").bind(Date.now() - 86_400_000).run(),
      env.DB.prepare("DELETE FROM share_sessions WHERE expires_at < ?1").bind(Date.now()).run(),
      // 两张只增不减的流水表：operations 只需 30 秒窗口，分享下载明细保留 30 天
      env.DB.prepare("DELETE FROM operations WHERE expires_at < ?1").bind(Date.now() - 86_400_000).run(),
      env.DB.prepare("DELETE FROM share_downloads WHERE created_at < ?1").bind(Date.now() - 30 * 86_400_000).run(),
      env.DB.prepare(`UPDATE workspaces SET used_bytes = (
        SELECT COALESCE(SUM(size), 0) FROM nodes
        WHERE workspace_id = workspaces.id AND is_dir = 0 AND deleted_at IS NULL
      )`).run(),
    ]));
  },
} satisfies ExportedHandler<Env>;
