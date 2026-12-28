import type { ComponentPropsWithoutRef } from "react";
import type { ExtraProps } from "react-markdown";
import { MarkdownTableFrame } from "./MarkdownTableFrame";

/** Consume react-markdown's syntax node before passing the rendered table across the client boundary. */
export function MarkdownTable({ node: _node, ...props }: ComponentPropsWithoutRef<"table"> & ExtraProps) {
  return <MarkdownTableFrame><table {...props} /></MarkdownTableFrame>;
}
