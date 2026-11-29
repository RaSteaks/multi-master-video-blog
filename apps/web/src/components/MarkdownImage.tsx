import type { ComponentPropsWithoutRef } from "react";
import { previewAssetUrl, type AssetDimensions } from "@/lib/directus";
import { MarkdownAssetImage } from "./MarkdownAssetImage";

/**
 * Shared intrinsic sizing for article and About markdown. A Markdown title,
 * `![alt](src "title")`, becomes a visible caption; alt stays the description for
 * screen readers. Spans, not <figure>, because Markdown puts images inside <p>.
 */
export function markdownImageComponent(dimensions: Map<string, AssetDimensions>) {
  return function MarkdownImage({ src, alt, title, node: _node, ...props }:
    ComponentPropsWithoutRef<"img"> & { node?: unknown }) {
    // Preset crops must not inherit the original file's aspect ratio.
    const match = typeof src === "string"
      ? src.match(/^\/api\/assets\/([a-zA-Z0-9-]+)$/) : null;
    const size = match ? dimensions.get(match[1]) : undefined;
    // Explicit draft-site previews keep CMS credentials on the server, outside image URLs.
    // Only the loading presentation crosses the client boundary; CMS URL resolution stays here.
    const image = <MarkdownAssetImage {...props} src={typeof src === "string" ? previewAssetUrl(src) : src} alt={alt ?? ""}
      width={size?.width ?? props.width} height={size?.height ?? props.height}
      loading="lazy" decoding="async" />;
    const caption = title?.trim();
    if (!caption) return image;
    return (
      <span className="markdown-figure">
        {image}
        <span className="markdown-figure-caption">{caption}</span>
      </span>
    );
  };
}
