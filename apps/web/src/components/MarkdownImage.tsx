import type { ComponentPropsWithoutRef } from "react";
import type { ExtraProps } from "react-markdown";
import { previewAssetUrl, type AssetDimensions } from "@/lib/directus";
import { articleImageSize } from "@/lib/article-media";
import { MarkdownAssetImage } from "./MarkdownAssetImage";

/**
 * Shared intrinsic sizing for article and About markdown. A Markdown title,
 * `![alt](src "title")`, becomes a visible caption; alt stays the description for
 * screen readers. Spans, not <figure>, because Markdown puts images inside <p>.
 */
export function markdownImageComponent(dimensions: Map<string, AssetDimensions>) {
  return function MarkdownImage({ src, alt, title, node, ...props }:
    ComponentPropsWithoutRef<"img"> & ExtraProps) {
    const size = articleImageSize(src, props.width, props.height, dimensions);
    const imageProps = { ...props, src: typeof src === "string" ? previewAssetUrl(src) : src, alt: alt ?? "",
      width: size?.width ?? props.width, height: size?.height ?? props.height };
    if (node?.data?.inPicture) {
      // eslint-disable-next-line @next/next/no-img-element -- Native picture selection requires a direct img child.
      return <img {...imageProps} title={title} loading="lazy" decoding="async" />;
    }
    // Explicit draft-site previews keep CMS credentials on the server, outside image URLs.
    // Only the loading presentation crosses the client boundary; CMS URL resolution stays here.
    const image = <MarkdownAssetImage {...imageProps} loading="lazy" decoding="async" />;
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
