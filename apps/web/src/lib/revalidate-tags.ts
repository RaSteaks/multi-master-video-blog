import collectionTags from "../../../../shared/revalidate-collections.json";

/**
 * Cache-tag mapping for POST /internal/revalidate (Directus webhooks).
 *
 * Only tags that are actually attached to fetches in lib/directus.ts are
 * emitted — invalidating unused tags is a no-op that hides wiring mistakes:
 *
 *   posts:list / posts:slug:<slug>      getPosts / getPost
 *   videos:list / videos:slug:<slug>    getVideoProjects / getVideoProject
 *   albums:list / albums:slug:<slug>    getAlbums / getAlbum
 *   projects:list                      getContactSheet
 *   site-settings                       getSiteSettings
 *
 * Detail fetches also carry their collection list tag. Partial updates,
 * deletes, slug changes and album photo changes invalidate all details in
 * that collection. Slug tags are additional hints, not required for correctness.
 */

export type RevalidateItem = {
  id?: string | number;
  slug?: string;
  albumId?: string | number;
};

export type RevalidateRequest = {
  collection?: unknown;
  event?: unknown;
  items?: unknown;
  payload?: unknown;
  key?: unknown;
};

// The Flow installer reads this same collection list. "videos" remains a
// webhook alias, not a Directus collection to install a Flow against.
export const REVALIDATE_COLLECTIONS = Object.keys(collectionTags);

/** Normalize the accepted webhook shapes into known tags. Untrusted input is
 *  never interpolated into a tag — unknown collections yield no tags. */
export function collectRevalidateTags(body: RevalidateRequest): string[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const collection = body.collection === "videos" ? "video_projects" : body.collection;
  if (typeof collection !== "string" || !Object.hasOwn(collectionTags, collection)) return [];
  const listTag = collectionTags[collection as keyof typeof collectionTags];
  // Child rows have no detail slug of their own. Expire their parent reads.
  if (!["posts", "video_projects", "albums"].includes(collection)) return [listTag];
  const prefix = listTag.split(":")[0];
  const tags = new Set([listTag]);
  const items = normalizeItems(body);

  for (const item of items) {
    if (typeof item.slug === "string" && item.slug) {
      // Slugs become tag suffixes; keep the tag shape conservative so a
      // hostile webhook body cannot mint arbitrary-looking tags that might
      // collide with future tag namespaces.
      tags.add(`${prefix}:slug:${sanitizeTagToken(item.slug)}`);
    }
  }

  return [...tags];
}

function normalizeItems(body: RevalidateRequest): RevalidateItem[] {
  const items: RevalidateItem[] = [];

  if (Array.isArray(body.items)) {
    for (const entry of body.items) {
      if (entry && typeof entry === "object") {
        items.push(entry as RevalidateItem);
      }
    }
  }

  // Directus item webhooks send `payload` (full item when enabled) and/or
  // `key` (primary key or array of keys).
  if (body.payload && typeof body.payload === "object") {
    items.push(body.payload as RevalidateItem);
  }

  if (body.key != null) {
    const keys = Array.isArray(body.key) ? body.key : [body.key];
    for (const key of keys) {
      if (key != null) items.push({ id: key as string | number });
    }
  }

  return items;
}

function sanitizeTagToken(value: string): string {
  return value.slice(0, 128).replace(/[^\w.-]/g, "");
}
