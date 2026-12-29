"use client";

import Link from "next/link";
import { useEffect } from "react";
import { PageChrome } from "@/components/PageChrome";
import { useKeepSiteHeader } from "@/components/SiteHeader";

/**
 * A page that failed to render, usually because the CMS was unreachable or slow.
 * The site chrome stays; retry re-fetches this segment only.
 */
export default function RouteError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  // A failed home page keeps the header the home layout otherwise hides.
  useKeepSiteHeader();
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <main className="shell page-stack status-page" data-route-status="error">
      <header className="page-header">
        <h1>这一页暂时没能打开</h1>
        <p className="summary">
          内容服务可能正在重启，或者暂时连不上。稍后重试通常就能恢复；也可以先去别的栏目看看。
        </p>
      </header>
      <div className="status-page-links">
        <button type="button" className="status-page-primary" onClick={() => retry()}>
          重试
        </button>
        <Link href="/">回到首页</Link>
      </div>
      {/* The digest matches the server log entry; it is for the author, not the visitor. */}
      {error.digest ? (
        <p className="status-page-code">
          错误编号 <code>{error.digest}</code>
        </p>
      ) : null}
      {/* Page tools act on an article, video or album; a status page has none of those. */}
      <PageChrome css=".create-menu { display: none; }" />
    </main>
  );
}
