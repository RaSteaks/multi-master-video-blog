import type { ReactNode } from "react";

/** The inside of a `.content-card`; the caller owns the link or button that carries the card. */
export function MediaCard({ media, meta, title, description, footer, morphTitle }: {
  media: ReactNode;
  meta?: ReactNode;
  title: string;
  description?: string | null;
  footer?: ReactNode;
  morphTitle?: boolean;
}) {
  return (
    <>
      <div className="content-card-media">{media}</div>
      <div className="content-card-copy">
        {meta ? <p className="meta-line">{meta}</p> : null}
        <h2 data-vt={morphTitle ? "title" : undefined}>{title}</h2>
        {description ? <p>{description}</p> : null}
        {footer}
      </div>
    </>
  );
}

/** "分类 · 2026-11-02" for a card's meta line, or nothing when neither is known. */
export function cardMeta(category: string | null | undefined, date: string | null | undefined) {
  if (!category && !date) return undefined;
  return (
    <>
      {category}
      {category && date ? " · " : null}
      {date ? <time dateTime={date}>{date}</time> : null}
    </>
  );
}
