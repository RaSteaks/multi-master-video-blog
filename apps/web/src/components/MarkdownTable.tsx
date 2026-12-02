import type { ComponentPropsWithoutRef } from "react";

/**
 * A Markdown table inside its own horizontal scroll box (globals.css `.markdown-table`):
 * a table wider than the column scrolls there, never widening the page, and the table
 * itself stays a real table for assistive technology.
 */
export function MarkdownTable({ node: _node, ...props }: ComponentPropsWithoutRef<"table"> & { node?: unknown }) {
  return (
    <div className="markdown-table" role="region" aria-label="表格内容" tabIndex={0}>
      <table {...props} />
    </div>
  );
}
