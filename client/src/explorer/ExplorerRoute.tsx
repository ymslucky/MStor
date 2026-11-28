import { useQuery } from "@tanstack/react-query";
import { ApiError, handleSessionExpired } from "../api/client";
import { getMe } from "../api/me";
import { renewSession } from "../lib/renew";
import { queryKeys } from "../lib/queryKeys";
import { UploadQueueProvider } from "../hooks/UploadQueueProvider";
import Explorer from "./Explorer";

/**
 * 文件浏览器的认证闸门：/api/me 成功才挂载 Explorer。
 * 待审核、停用与 Access 会话过期各自给出可行动提示，不自动循环刷新。
 */
export default function ExplorerRoute() {
  const me = useQuery({ queryKey: queryKeys.me, queryFn: getMe });

  if (me.isPending) {
    return (
      <div className="ms-root" style={{ alignItems: "center", justifyContent: "center" }}>
        <div className="ms-state" aria-busy="true">
          <h3>正在打开工作台…</h3>
          <p>校验身份与空间。</p>
        </div>
      </div>
    );
  }

  if (me.isError) {
    const err = me.error instanceof ApiError ? me.error : null;
    if (err?.status === 401 && handleSessionExpired()) {
      return (
        <div className="ms-root" style={{ alignItems: "center", justifyContent: "center" }}>
          <div className="ms-state">
            <h3>正在重新登录…</h3>
            <p>Access 会话已过期，正在回到登录页。</p>
          </div>
        </div>
      );
    }
    const pending = err?.status === 403 && err.code === "ACCOUNT_PENDING";
    return (
      <div className="ms-root" style={{ alignItems: "center", justifyContent: "center" }}>
        <div className="ms-state">
          <h3>{pending ? "账号待管理员审核" : "无法进入工作台"}</h3>
          <p>{pending ? "审核通过后刷新即可使用。" : err?.message ?? "请确认已通过 Access 登录。"}</p>
          <div className="ms-state-actions">
            <button className="ms-btn" data-variant="primary" onClick={() => renewSession()}>重新登录</button>
          </div>
        </div>
      </div>
    );
  }

  if (!me.data) return null;
  return (
    <UploadQueueProvider>
      <Explorer me={me.data} />
    </UploadQueueProvider>
  );
}
