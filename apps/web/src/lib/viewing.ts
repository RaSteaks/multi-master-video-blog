export const READING_SPEED_SCALE = 0.35;

/** Sections painted over the liquid layer. Elsewhere it shows only in explicit liquid mode. */
const LIQUID_SECTIONS = new Set(["", "videos", "posts", "albums", "project", "write", "upload"]);

export function liquidRouteActive(pathname: string) {
  return LIQUID_SECTIONS.has(pathname.split("/")[1] ?? "");
}

export function liquidReadingScale(pathname: string) {
  return /^\/(posts|videos)\/[^/]+\/?$/.test(pathname) ? READING_SPEED_SCALE : 1;
}

/** A valid zero still selects HLS. Invalid or absent times leave the project default alone. */
export function playbackLinkTime(value: string | string[] | null | undefined) {
  if (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value)) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? seconds : undefined;
}
