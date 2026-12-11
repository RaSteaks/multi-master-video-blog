import type { Root } from "mdast";
import type { Plugin } from "unified";

type SourceRange = { start: number; end: number };
export type MarkdownEdit = SourceRange & { text: string };
export type ImageReference = SourceRange & {
  url: string;
  alt: string;
  title?: string | null;
  referenceType?: "full" | "collapsed" | "shortcut";
  imageOnlyDefinition?: SourceRange;
  sharedDestination?: SourceRange;
} & ({ html: { src: SourceRange; unquotedSrc: boolean; alt?: SourceRange } } | { html?: undefined; altEnd: number });
type ImageTarget = SourceRange & { key: string };
export type MarkdownImageIndex = {
  images: ImageReference[];
  byKey: Map<string, ImageReference[]>;
  targets: ImageTarget[];
  literals: SourceRange[];
  misplacedLink: boolean;
};
export const remarkImagePositions: Plugin<[], Root>;
export function collectMarkdownImages(tree: Root, source: string): MarkdownImageIndex;
export function parseMarkdownImages(content: string): MarkdownImageIndex;
export function hasMisplacedImageTarget(content: string, index: MarkdownImageIndex): boolean;
export function applyMarkdownEdits(content: string, edits: Iterable<MarkdownEdit>): string;
export function replaceArticleImageUrls(content: string, targets: ImageTarget[], urls: ReadonlyMap<string, string>): string;
