import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  Children,
  Fragment,
  isValidElement,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import type { Components, ExtraProps } from "react-markdown";
import { MarkdownContent } from "@/components/MarkdownContent";
import { markdownImageComponent } from "@/components/MarkdownImage";
import { MarkdownTable } from "@/components/MarkdownTable";
import { ArticleAnchors } from "@/components/ArticleAnchors";
import { ArticleToc } from "@/components/ArticleToc";
import readingStyles from "@/components/ArticleReading.module.css";
import { BackLink } from "@/components/BackLink";
import { TitlePhrases } from "@/components/TitlePhrases";
import { CodeBlock } from "@/components/CodeBlock";
import { ArticleViews } from "@/components/AnalyticsTracker";
import { GaussianSplatEmbed } from "@/components/GaussianSplatEmbed";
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
  type AssetDimensions,
  type Post,
} from "@/lib/directus";
import { parseGaussianSplatConfig } from "@/lib/gaussian-splat";
import { ATX_HEADING, cleanHeadingText, markdownHeadings } from "@/lib/markdown-headings";
import { siteConfig } from "@/lib/site-config";

type PostPageProps = {
  params: Promise<{
    slug: string;
  }>;
};

export async function generateMetadata({ params }: PostPageProps) {
  const { slug } = await params;
  const post = await getPost(slug);
  if (!post) return {};
  return {
    title: `${post.title} — ${siteConfig.title}`,
    description: post.content?.replace(/[#*`>_[\]]/g, "").slice(0, 160) || post.title,
    openGraph: {
      title: post.title,
      type: "article" as const,
      images: post.cover_image ? [assetUrl(post.cover_image, "content-hero")!] : [],
    },
  };
}

export default async function PostPage({ params }: PostPageProps) {
  const { slug } = await params;
  const post = await getPost(slug);

  if (!post) {
    notFound();
  }

  const content = post.content || "";
  const slugHeading = createSlugger();
  const tocItems = Array.from(markdownHeadings(content), heading => ({ ...heading, id: slugHeading(heading.text) }));
  const hasToc = tocItems.length > 0;
  // On phones any list of two or more sections folds behind "目录 · N 节", so the
  // first screen reaches the text; one section is short enough to show as is.
  const tocCollapsible = tocItems.length > 1;
  const coverImageUrl = assetUrl(post.cover_image, "content-hero");
  const bgImageUrl = assetUrl(post.backgroundimage, "site-background");
  // Inline markdown images get intrinsic width/height to prevent layout shift.
  const assetDimensions = await getAssetDimensions(
    assetIdsFromMarkdown(content),
  );
  const markdownComponents = createMarkdownComponents(assetDimensions, content);
  const [neighbours, views] = await Promise.all([getPostNeighbours(post.slug), getPostViewCount(post.id)]);
  const header = (
    <header className="page-header article-header">
      <h1 data-vt="title"><TitlePhrases title={post.title} /></h1>
      <ArticleMeta post={post} views={views} />
    </header>
  );
  const ending = <ArticleNeighbours {...neighbours} />;

  return (
    <>
      {bgImageUrl ? (
        <div
          className="site-bg"
          style={{ backgroundImage: `url(${bgImageUrl})`, "--site-bg-blur": "14px" } as React.CSSProperties}
          aria-hidden="true"
        />
      ) : null}
    <main className={`shell shell-with-back-link article-shell${hasToc ? " article-shell-with-toc" : ""} ${readingStyles.scope}`}>
      {/* A sibling of the glass surface keeps the fixed line outside its backdrop-filter containing block. */}
      <div className={readingStyles.progress} aria-hidden="true" />
      <ArticleAnchors />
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

            <article className={`markdown-body ${readingStyles.body}`}>
              <MarkdownContent components={markdownComponents}>
                {content}
              </MarkdownContent>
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

          <article className={`markdown-body ${readingStyles.body}`}>
            <MarkdownContent components={markdownComponents}>
              {content}
            </MarkdownContent>
          </article>
          {ending}
        </div>
      )}
    </main>
    </>
  );
}

function createMarkdownComponents(
  assetDimensions: Map<string, AssetDimensions>,
  content: string,
): Components {
  const slugHeading = createSlugger();

  return {
    h1: headingComponent("h1", 1, slugHeading, content),
    h2: headingComponent("h2", 2, slugHeading, content),
    h3: headingComponent("h3", 3, slugHeading, content),
    h4: headingComponent("h4", 4, slugHeading, content),
    h5: headingComponent("h5", 5, slugHeading, content),
    h6: headingComponent("h6", 6, slugHeading, content),
    pre: markdownPreComponent,
    img: markdownImageComponent(assetDimensions),
    table: MarkdownTable,
  };
}

function markdownPreComponent({
  children,
  node: _node,
  ...props
}: ComponentPropsWithoutRef<"pre"> & { node?: unknown }) {
  const childNodes = Children.toArray(children);
  const codeNode = childNodes.length === 1 ? childNodes[0] : null;

  if (
    isValidElement<{ className?: string; children?: ReactNode }>(codeNode) &&
    codeNode.props.className?.split(/\s+/).includes("language-3dgs")
  ) {
    const result = parseGaussianSplatConfig(
      textFromChildren(codeNode.props.children).trim(),
    );

    if (!result.ok) {
      return (
        <div className="gaussian-splat-config-error" role="note">
          <strong>这个 3DGS 交互场景无法显示。</strong>
          <small>配置有误：{result.error}</small>
        </div>
      );
    }

    return <GaussianSplatEmbed config={result.config} />;
  }

  const language = isValidElement<{ className?: string }>(codeNode)
    ? codeNode.props.className?.match(/(?:^|\s)language-([\w+#.-]+)/)?.[1]
    : undefined;
  return <CodeBlock language={language} {...props}>{children}</CodeBlock>;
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
function ArticleMeta({ post, views }: { post: Post; views: number }) {
  const minutes = readingMinutes(post.content);
  const published = calendarDate(post.created_at);
  const updated = calendarDate(post.updated_at);
  const category = post.category?.trim() || null;
  const tags = [...new Set(post.tags ?? [])].filter(tag => tag && tag !== category);
  return (
    <div className="article-meta">
      <p className="meta-line">
        <span>预计阅读 <data value={minutes}>{minutes}</data> 分钟</span>
        {published && <> · <ChineseDate date={published} /></>}
        {updated && updated !== published && (
          <> · <span><ChineseDate date={updated} includeYear={updateShowsYear(published, updated)} />更新</span></>
        )}
        {" · "}<span><ArticleViews key={post.id} id={post.id} track={shouldTrackPost(post)} initialViews={views} /></span>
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

/** Where to go after the last paragraph: the articles either side in the list's order. */
function ArticleNeighbours({ previous, next }: {
  previous: Pick<Post, "title" | "slug"> | null;
  next: Pick<Post, "title" | "slug"> | null;
}) {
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

function headingComponent(
  Tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6",
  level: number,
  slugHeading: (text: string) => string,
  content: string,
) {
  return function Heading({
    children,
    node,
    ...props
  }: ComponentPropsWithoutRef<typeof Tag> & ExtraProps) {
    // Match the TOC's source text even when KaTeX emits both visible HTML and MathML.
    const position = node?.position;
    const source = position && content.slice(position.start.offset, position.end.offset).match(ATX_HEADING);
    const text = source?.[2].includes("$") ? cleanHeadingText(source[2]) : textFromChildren(children);
    const id = slugHeading(text || `heading-${level}`);

    return (
      // Programmatic anchor focus remains available after the mobile TOC collapses.
      <Tag id={id} tabIndex={-1} {...props}>
        {children}
      </Tag>
    );
  };
}

function textFromChildren(children: ReactNode): string {
  if (typeof children === "string" || typeof children === "number") {
    return String(children);
  }

  if (Array.isArray(children)) {
    return children.map(textFromChildren).join("");
  }

  if (
    children &&
    typeof children === "object" &&
    "props" in children &&
    typeof children.props === "object" &&
    children.props &&
    "children" in children.props
  ) {
    return textFromChildren(children.props.children as ReactNode);
  }

  return "";
}

function createSlugger() {
  const seen = new Map<string, number>();

  return (text: string) => {
    const base =
      text
        .toLowerCase()
        .trim()
        .replace(/[^\p{Letter}\p{Number}\s-]/gu, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "") || "section";
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);

    return count === 0 ? base : `${base}-${count + 1}`;
  };
}
