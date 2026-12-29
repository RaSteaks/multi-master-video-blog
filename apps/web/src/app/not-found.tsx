import type { Metadata } from "next";
import Link from "next/link";
import { PageChrome } from "@/components/PageChrome";
import { siteConfig } from "@/lib/site-config";

export const metadata: Metadata = {
  title: `没有找到这个页面 — ${siteConfig.title}`,
};

/** Unmatched URLs and notFound() from any detail page land here, inside the site chrome. */
export default function NotFound() {
  return (
    <main className="shell page-stack status-page" data-route-status="not-found">
      <header className="page-header">
        <h1>没有找到这个页面</h1>
        <p className="summary">
          链接可能已经失效，或者内容已经移动、下线。可以从下面的栏目重新找起。
        </p>
      </header>
      <nav className="status-page-links" aria-label="站内栏目">
        <Link href="/videos">视频</Link>
        <Link href="/posts">文章</Link>
        <Link href="/albums">相簿</Link>
        <Link href="/project">实验室</Link>
        <Link href="/">首页</Link>
      </nav>
      {/* Page tools act on an article, video or album; a status page has none of those. */}
      <PageChrome css=".create-menu { display: none; }" />
    </main>
  );
}
