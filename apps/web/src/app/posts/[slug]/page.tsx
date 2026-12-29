import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  cache,
  Fragment,
  Suspense,
} from "react";
import { renderArticleMarkdown } from "@/components/MarkdownContent";
import { markdownImageComponent } from "@/components/MarkdownImage";
import { MarkdownTable } from "@/components/MarkdownTable";
import { ArticleAnchors } from "@/components/ArticleAnchors";
import { ArticleReader, LanguageSwitcher, ReadingValue } from "@/components/ArticleReadingMode";
import { ArticleToc } from "@/components/ArticleToc";
import readingStyles from "@/components/ArticleReading.module.css";
import { BackLink } from "@/components/BackLink";
import { MarkdownPre } from "@/components/MarkdownPre";
import { PageBackground, PageChrome } from "@/components/PageChrome";
import { ArticleViews } from "@/components/AnalyticsTracker";
import { readingMinutes } from "@/lib/reading-time";
import { chineseDateParts, updateShowsYear } from "@/lib/article-date";
import { calendarDate } from "@/lib/calendar-date";
import {
  assetIdsFromMarkdown,
  assetUrl,
  getAssetDimensions,
  getPost,
  getPostNeighbours,
  getPostViewCount,
  shouldTrackPost,
  type Post,
} from "@/lib/directus";
import { ArticleSidenotes } from "@/components/ArticleSidenotes";
import { ArticleReadingAids } from "@/components/ArticleReadingAids";
import { siteConfig } from "@/lib/site-config";

type PostPageProps = {
  params: Promise<{
    slug: string;
  }>;
};

// Metadata and the reading page share one sanitized manuscript and one set of decisions.
const readArticle = cache(async (slug: string) => {
  const post = await getPost(slug);
  if (!post) return;
  const content = post.content || "";
  const dimensions = await getAssetDimensions(assetIdsFromMarkdown(content));
  const rendered = renderArticleMarkdown({
    children: content,
    components: { pre: MarkdownPre, img: markdownImageComponent(dimensions), table: MarkdownTable },
  }, false, dimensions, post.title);
  return { post, rendered };
});

export async function generateMetadata({ params }: PostPageProps) {
  const article = await readArticle((await params).slug);
  if (!article) return {};
  const { post, rendered } = article;
  const description = rendered.description || rendered.title;
  return {
    title: `${rendered.title} — ${siteConfig.title}`,
    description,
    openGraph: {
      title: rendered.title, description, type: "article" as const,
      images: post.cover_image ? [assetUrl(post.cover_image, "content-hero")!] : [],
    },
  };
}

export default async function PostPage({ params }: PostPageProps) {
  const article = await readArticle((await params).slug);
  if (!article) notFound();
  const { post, rendered } = article;
  const { body, items: tocItems, hasFootnotes, languageMinutes } = rendered;
  const minutes = readingMinutes(post.content);
  const coverImageUrl = assetUrl(post.cover_image, "content-hero");
  const bgImageUrl = assetUrl(post.backgroundimage, "site-background");
  const hasToc = tocItems.length > 0;
  const tocCollapsible = tocItems.length > 1;
  const header = (
    <header className="page-header article-header">
      <h1 data-vt="title"><ReadingValue all={rendered.translatedTitle?.text ?? rendered.title} values={rendered.translatedTitle?.texts} phrases /></h1>
      <ArticleMeta post={post} minutes={minutes} languageMinutes={languageMinutes} />
    </header>
  );
  const ending = <Suspense fallback={null}><ArticleNeighbours slug={post.slug} /></Suspense>;
  const sent = Promise.withResolvers<void>();

  return (
    <>
      {bgImageUrl ? <PageBackground url={bgImageUrl} /> : null}
      {/* The header keeps to the reading card, which grows on a wide display (see .post-reading.shell). */}
      <PageChrome css={`@media screen and (min-width: 1440px) { body .site-header.site-header { padding-inline: max(48px, calc((100% - ${hasToc ? 1480 : 1360}px) / 2)); } }`} />
      <ArticleReader key={post.id} articleKey={String(post.id)} languages={Object.keys(languageMinutes)} className={readingStyles.scope} sent={sent.promise}>
        {/* The header overlays the shell's stacking context. Keep fixed chapter ticks
            and the progress line outside that shell so they can receive pointer input. */}
        <div className={readingStyles.progress} aria-hidden="true" />
        <ArticleAnchors />
        <ArticleReadingAids articleId={post.id} items={tocItems} minutes={minutes} languageMinutes={languageMinutes} />
        <main className={`shell shell-with-back-link post-reading article-shell${hasToc ? " article-shell-with-toc" : ""}`}>
          <BackLink href="/posts" label="返回文章" />
          {hasToc ? (
            <div className="article-content-grid">
              {/* TOC: standalone frosted glass card, sticky beside the article */}
              <aside
                className="article-toc"
                aria-label="文章目录"
                data-collapsible={tocCollapsible}
              >
                {coverImageUrl ? (
                  <Image
                    className="article-toc-cover"
                    data-vt="cover"
                    src={coverImageUrl}
                    alt={`${post.title} 的封面`}
                    width={640}
                    height={360}
                    unoptimized
                    loading="eager"
                    fetchPriority="high"
                  />
                ) : null}
                <ArticleToc
                  label={siteConfig.articleTocLabel}
                  items={tocItems}
                  collapsible={tocCollapsible}
                />
              </aside>

              <div className="content-glass">
                {header}

                <article data-has-footnotes={hasFootnotes || undefined} className={`markdown-body ${readingStyles.body}`}>
                  {body}
                  {hasFootnotes && <ArticleSidenotes key={post.id} />}
                </article>
                {ending}
              </div>
            </div>
          ) : (
            <div className="content-glass">
              {header}

              {coverImageUrl ? (
                <Image
                  className="hero-media"
                  data-vt="cover"
                  src={coverImageUrl}
                  alt={`${post.title} 的封面`}
                  width={1600}
                  height={900}
                  unoptimized
                  loading="eager"
                  fetchPriority="high"
                />
              ) : null}

              <article data-has-footnotes={hasFootnotes || undefined} className={`markdown-body ${readingStyles.body}`}>
                {body}
                {hasFootnotes && <ArticleSidenotes key={post.id} />}
              </article>
              {ending}
            </div>
          )}
        </main>
        <ArticleEnd reached={sent.resolve} />
      </ArticleReader>
    </>
  );
}

/** Comes last, so the server gets here once it has sent the pieces of the article before it. */
function ArticleEnd({ reached }: { reached: () => void }) {
  // The pieces of a very long block follow right after, in rounds of their own.
  setTimeout(reached, 5);
  return null;
}

/** A long Chinese date; only its figures take the monospace face (globals.css). */
function ChineseDate({ date, includeYear = true }: { date: string; includeYear?: boolean }) {
  return (
    <time dateTime={date}>
      {chineseDateParts(date, includeYear).map(([figure, unit], index) => (
        <Fragment key={unit}>{index ? " " : null}<span>{figure}</span> {unit}</Fragment>
      ))}
    </time>
  );
}

/**
 * Under the title: reading time · published · updated (when it differs) · views, in
 * that order at every width. The category leads the chip row, marked apart from the tags.
 */
function ArticleMeta({ post, minutes, languageMinutes }: { post: Post; minutes: number; languageMinutes: Record<string, number> }) {
  const published = calendarDate(post.created_at);
  const updated = calendarDate(post.updated_at);
  const category = post.category?.trim() || null;
  const tags = [...new Set(post.tags ?? [])].filter(tag => tag && tag !== category);
  return (
    <div className="article-meta">
      <p className="meta-line">
        <span>预计阅读 <ReadingValue all={minutes} values={languageMinutes} /> 分钟</span>
        {published && <> · <ChineseDate date={published} /></>}
        {updated && updated !== published && (
          <> · <span><ChineseDate date={updated} includeYear={updateShowsYear(published, updated)} />更新</span></>
        )}
        <Suspense fallback={<span data-views-pending> · … 次阅读</span>}>
          <ViewCount post={post} />
        </Suspense> <LanguageSwitcher />
      </p>
      {category || tags.length ? (
        <ul className="article-tags" aria-label="分类与标签">
          {category ? (
            <li className="article-category"><span className="visually-hidden">分类：</span>{category}</li>
          ) : null}
          {tags.map(tag => <li key={tag}>{tag}</li>)}
        </ul>
      ) : null}
    </div>
  );
}

// Keep auxiliary CMS reads inside separate boundaries so neither delays the manuscript.
async function ViewCount({ post }: { post: Post }) {
  const views = await getPostViewCount(post.id);
  return <>
    <span data-views-separator> · </span>
    <span data-article-views><ArticleViews key={post.id} id={post.id} track={shouldTrackPost(post)} initialViews={views} /></span>
  </>;
}

/** Where to go after the last paragraph: the articles either side in the list's order. */
async function ArticleNeighbours({ slug }: { slug: string }) {
  const { previous, next } = await getPostNeighbours(slug);
  return (
    <nav className="article-neighbours" aria-label="继续阅读">
      {previous ? (
        <Link href={`/posts/${previous.slug}`} rel="prev">
          <span>上一篇</span>
          <strong>{previous.title}</strong>
        </Link>
      ) : null}
      {next ? (
        <Link href={`/posts/${next.slug}`} rel="next">
          <span>下一篇</span>
          <strong>{next.title}</strong>
        </Link>
      ) : null}
      <Link className="article-neighbours-index" href="/posts">
        <span>全部文章</span>
      </Link>
    </nav>
  );
}
