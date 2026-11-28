import { useOutletContext } from "react-router-dom";
import type { Me } from "../api/types";
import Explorer from "./Explorer";

/**
 * 文件浏览页挂在外壳内部：顶栏、224px 导航、账号/通知与状态栏都由 AppShell 提供，
 * Explorer 只负责工具栏、目录树、文件区与详情栏。
 */
export default function ExplorerRoute() {
  const me = useOutletContext<Me>();
  return <Explorer me={me} />;
}
