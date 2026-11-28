import { Hono } from "hono";
import type { AppEnv, Env } from "./env";
import { errorHandler } from "./lib/errors";
import { accessMiddleware } from "./middleware/access";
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
import { transfers, transferAuthed, transferProtocol } from "./routes/transfers";
import { imports } from "./routes/imports";
import { advanceImportJobs } from "./data/imports";

const app = new Hono<AppEnv>();

app.onError(errorHandler);
app.notFound((c) => c.json({ error: { code: "NOT_FOUND", message: "资源不存在" } }, 404));

// health / 实例元信息 / 跨实例转存协议在认证中间件之前注册：
// 前两者匿名只读且不含用户数据；协议端点只认 token（ADR-0013 §2）。
app.get("/api/health", (c) => c.json({ ok: true }));
app.get("/api/meta", (c) =>
  c.json({ app: "mstor", protocol: 1, instance: new URL(c.env.PUBLIC_URL).host, name: "MStor" }),
);
// 转存协议：不参与搜索引擎索引，避免 token 被外部收录
app.use("/api/t/*", async (c, next) => {
  c.header("referrer-policy", "no-referrer");
  c.header("x-robots-tag", "noindex, nofollow");
  await next();
});
app.route("/api/t", transferProtocol);

app.use("/api/*", accessMiddleware);
app.route("/api/me", me);
app.route("/api/files", files);
app.route("/api/dirs", dirs);
app.route("/api/uploads", uploads);
app.route("/api/trash", trash);
app.route("/api/search", search);
app.route("/api/transfers", transfers);
// 登录后的链接信息与同实例转存（匿名请求由 accessMiddleware 直接 401）
app.route("/api/t", transferAuthed);
app.route("/api/imports", imports);
app.route("/api/library", library);
app.route("/api/notifications", notifications);
// 存储管理（挂载与迁移作业）：仅平台管理员，见 STORAGE.md §7
app.route("/api/me/admin/storage", storage);

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(Promise.all([
      purgeExpiredTrash(env),
      sweepOrphanObjects(env),
      abortStaleUploads(env),
      // 存储迁移作业：每分钟推进至多 3 个作业各一批（ADR-0010）
      advanceRunningJobs(env),
      // 跨实例转存作业：每分钟推进至多 3 个作业各一批（ADR-0013）
      advanceImportJobs(env),
      // operations 只需 30 秒窗口；历史迁移与撤销记录保留 1 天
      env.DB.prepare("DELETE FROM operations WHERE expires_at < ?1").bind(Date.now() - 86_400_000).run(),
      // 转存：已结束的作业保留 30 天，已撤销链接保留 90 天（链接本身随节点级联删除）
      env.DB.prepare(
        "DELETE FROM import_jobs WHERE status IN ('done','cancelled','failed') AND updated_at < ?1",
      ).bind(Date.now() - 30 * 86_400_000).run(),
      env.DB.prepare("DELETE FROM transfer_links WHERE revoked_at IS NOT NULL AND revoked_at < ?1").bind(
        Date.now() - 90 * 86_400_000,
      ).run(),
      // 每日全量校准 used_bytes 兜底（防止极端并发下冗余列漂移）
      env.DB.prepare(`UPDATE workspaces SET used_bytes = (
        SELECT COALESCE(SUM(size), 0) FROM nodes
        WHERE workspace_id = workspaces.id AND is_dir = 0 AND deleted_at IS NULL
      )`).run(),
    ]));
  },
} satisfies ExportedHandler<Env>;
