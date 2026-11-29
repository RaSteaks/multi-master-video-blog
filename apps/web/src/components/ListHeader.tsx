import type { ReactNode } from "react";

/**
 * One page head for every list section, so the title and content start hold still
 * across a route wipe. The title speaks first; the lead is one short line after it,
 * kept to a single line at phone width so every list starts its content at one height.
 */
export function ListHeader({ title, lead, children }: { title: string; lead: string; children?: ReactNode }) {
  return (
    <header className="page-header list-page-header">
      <div>
        <h1>{title}</h1>
        <p className="list-page-lead">{lead}</p>
      </div>
      {children}
    </header>
  );
}
