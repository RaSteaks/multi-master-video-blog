type RouteLoadingVariant = "grid" | "grid-wide" | "article" | "player" | "form";

export function RouteLoading({ variant }: { variant: RouteLoadingVariant }) {
  // The video page sizes its column by the window. The skeleton stands in the same column,
  // so the picture stays where it is when the page arrives.
  const column = variant === "player" ? "shell shell-with-back-link video-detail" : "shell";
  return (
    <main
      className={`${column} page-stack route-loading route-loading-${variant}`}
      aria-busy="true"
      aria-label="正在加载页面内容"
      data-route-loading=""
    >
      {/* Same order as the real heads: title first, then its lead or meta line. */}
      <header className="page-header route-loading-header">
        <span className="skeleton skeleton-title" />
        <span className="skeleton skeleton-line skeleton-line-short" />
        {variant === "article" || variant === "form" ? (
          <span className="skeleton skeleton-line skeleton-line-wide" />
        ) : null}
      </header>

      {variant === "grid" ? <GridSkeleton /> : null}
      {variant === "grid-wide" ? <GridSkeleton wide /> : null}
      {variant === "article" ? <ArticleSkeleton /> : null}
      {variant === "player" ? <PlayerSkeleton /> : null}
      {variant === "form" ? <FormSkeleton /> : null}
    </main>
  );
}

function GridSkeleton({ wide }: { wide?: boolean }) {
  return (
    <div className={wide ? "content-grid content-grid--wide" : "content-grid"} aria-hidden="true">
      {Array.from({ length: 6 }, (_, index) => (
        <div className="content-card route-loading-card" key={index}>
          <span className="skeleton skeleton-media" />
          <div className="content-card-copy">
            <span className="skeleton skeleton-line skeleton-line-short" />
            <span className="skeleton skeleton-line skeleton-line-medium" />
          </div>
        </div>
      ))}
    </div>
  );
}

function ArticleSkeleton() {
  return (
    <div className="content-glass route-loading-copy" aria-hidden="true">
      <span className="skeleton skeleton-media skeleton-hero" />
      {Array.from({ length: 5 }, (_, index) => (
        <span
          className={`skeleton skeleton-line ${index === 4 ? "skeleton-line-medium" : "skeleton-line-wide"}`}
          key={index}
        />
      ))}
    </div>
  );
}

function PlayerSkeleton() {
  return <span className="skeleton skeleton-player" aria-hidden="true" />;
}

function FormSkeleton() {
  return (
    <div className="content-glass route-loading-form" aria-hidden="true">
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index}>
          <span className="skeleton skeleton-line skeleton-line-short" />
          <span className="skeleton skeleton-field" />
        </div>
      ))}
    </div>
  );
}
