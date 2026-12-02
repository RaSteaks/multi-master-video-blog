import { parseMarkdownImages } from "../../../../shared/markdown-images.mjs";

// Source-only editing has no preview tree. Compute the tray's membership off the
// UI thread; exact source positions are only needed for an explicit jump or save.
self.onmessage = (event: MessageEvent<string>) => {
  self.postMessage([...parseMarkdownImages(event.data).byKey.keys()]);
};
