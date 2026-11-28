import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link2, TriangleAlert } from "lucide-react";
import { renderSVG } from "uqr";
import { createTransferLink } from "../api/transfers";
import type { Node } from "../api/types";
import { toast } from "../components/Toaster";
import { queryKeys } from "../lib/queryKeys";
import { Button, Dialog, Input } from "./ui";

interface Props {
  node: Node;
  onClose: () => void;
}

/** 创建转存链接：一次点击生成，链接只用于「登录后复制到自己空间」。 */
export default function TransferDialog({ node, onClose }: Props) {
  const queryClient = useQueryClient();
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    try {
      const res = await createTransferLink(node.id);
      setUrl(res.url);
      void queryClient.invalidateQueries({ queryKey: queryKeys.transfers });
    } catch (e) {
      toast(e instanceof Error ? e.message : "创建转存链接失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      skin="white"
      title={`转存「${node.name}」`}
      footer={
        url ? (
          <Button onClick={onClose}>完成</Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>关闭</Button>
            <Button disabled={busy} onClick={() => void submit()}>创建链接</Button>
          </>
        )
      }
    >
      {url ? (
        <>
          <div
            className="mx-auto w-24 [&>svg]:h-full [&>svg]:w-full"
            aria-label="转存链接二维码"
            dangerouslySetInnerHTML={{ __html: renderSVG(url, { pixelSize: 4 }) }}
          />
          <Input readOnly value={url} onFocus={(e) => e.target.select()} />
          <Button className="mt-2 w-full" onClick={() => void navigator.clipboard.writeText(url)}>
            <Link2 size={16} aria-hidden />
            复制链接
          </Button>
          <p className="mt-2 text-2xs leading-relaxed text-ink-3">
            接收方需要用 MStor 账号登录后才能转存；链接本身不提供匿名浏览或下载。
          </p>
        </>
      ) : (
        <>
          <div role="note" className="mb-3 flex gap-2 rounded-btn border border-warn-soft bg-warn-soft px-2.5 py-2 text-xs leading-relaxed text-warn-text">
            <TriangleAlert size={14} aria-hidden className="mt-0.5 shrink-0" />
            <span>
              任何拿到链接的人都能在登录后把它复制进自己的空间（{node.is_dir ? "整棵目录" : "该文件"}）。
              链接可随时在「转存」页撤销。
            </span>
          </div>
          <p className="text-xs text-ink-2">
            创建后得到一条 <code className="rounded bg-bg-sub px-1">/t/…</code> 链接，可用于同一实例内的账号，
            也可以让另一个 MStor 实例的用户通过「从链接转存」拉取。
          </p>
        </>
      )}
    </Dialog>
  );
}
