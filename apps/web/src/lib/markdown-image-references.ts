import { applyMarkdownEdits, parseMarkdownImages, type MarkdownEdit } from "../../../../shared/markdown-images.mjs";
import { imageLabel } from "./markdown-import";

/** Keep one parse in flight and only the latest waiting draft, even if the user
 * types faster than a long document can be parsed. */
export function createSourceImageIndexer(onFailure: () => void) {
  type Job = { content: string; receive: (keys: string[]) => void };
  // The bundler's classic worker bootstrap loads its compiled chunks with importScripts.
  const worker = new Worker(new URL("./article-image-index.worker.ts", import.meta.url));
  let active: Job | null = null;
  let next: Job | null = null;
  function send(job: Job) {
    active = job;
    worker.postMessage(job.content);
  }
  worker.onmessage = (event: MessageEvent<string[]>) => {
    const finished = active;
    active = null;
    if (next) {
      const latest = next;
      next = null;
      send(latest);
    } else {
      finished?.receive(event.data);
    }
  };
  worker.onerror = onFailure;
  return {
    request(content: string, receive: Job["receive"]) {
      const job = { content, receive };
      if (active) next = job;
      else send(job);
    },
    close() { worker.terminate(); },
  };
}

/** Rename or remove actual image nodes; preserve the source spelling of their destinations. */
export function editArticleImage(content: string, key: string, alt?: string) {
  const images = parseMarkdownImages(content).byKey.get(key);
  if (!images) return content;
  const edits = new Map<number, MarkdownEdit>();
  for (const image of images) {
    if (alt === undefined) {
      edits.set(image.start, { start: image.start, end: image.end, text: "" });
      if (image.imageOnlyDefinition) {
        edits.set(image.imageOnlyDefinition.start, { ...image.imageOnlyDefinition, text: "" });
      }
    } else if (image.html) {
      const attr = image.html.alt;
      const at = attr?.start ?? image.start + 4; // Immediately after <img if alt is new.
      const value = alt.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      edits.set(at, { start: at, end: attr?.end ?? at, text: (attr ? "" : " ") + `alt="${value}"` });
    } else if (image.referenceType === "collapsed" || image.referenceType === "shortcut") {
      // Changing the alt on ![label][] would otherwise select a different definition.
      const label = content.slice(image.start + 2, image.altEnd);
      edits.set(image.start, { start: image.start, end: image.end, text: `![${imageLabel(alt)}][${label}]` });
    } else {
      edits.set(image.start + 2, { start: image.start + 2, end: image.altEnd, text: imageLabel(alt) });
    }
  }
  return applyMarkdownEdits(content, edits.values());
}
