import Link from "next/link";

export const LIST_PAGE_SIZE = 24;

/** `?page=` as a page number from 1; anything else reads as the first page. */
export function listPageNumber(value: string | string[] | undefined) {
  const page = typeof value === "string" && /^[1-9]\d{0,4}$/.test(value) ? Number(value) : 1;
  return Number.isSafeInteger(page) ? page : 1;
}

function pageHref(basePath: string, page: number) {
  return page <= 1 ? basePath : `${basePath}?page=${page}`;
}

/**
 * Earlier and later pages of a list. Plain links, so every page has a stable URL
 * and works without JavaScript; nothing renders while everything fits on one page.
 */
export function ListPagination({ basePath, page, hasNext }: { basePath: string; page: number; hasNext: boolean }) {
  if (page <= 1 && !hasNext) return null;
  return (
    <nav className="list-pagination" aria-label="分页">
      {page > 1 ? (
        <Link href={pageHref(basePath, page - 1)} rel="prev">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M19 12H5M11 6l-6 6 6 6" />
          </svg>
          上一页
        </Link>
      ) : <span />}
      <span className="list-pagination-current" aria-current="page">第 {page} 页</span>
      {hasNext ? (
        <Link href={pageHref(basePath, page + 1)} rel="next">
          下一页
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </Link>
      ) : <span />}
    </nav>
  );
}
