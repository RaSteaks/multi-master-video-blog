import { connection } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { cache } from "react";
import { countsArticleView, viewTotal } from "./article-views";
import { contactFrames, type ContactWork } from "./contact-sheet";
import { isWebsiteUrl, readWebsiteProject } from "./external-projects";
import { HOME_LIMITS, homeSelection, readHomeCuration, type HomeRule } from "../../../../shared/home-curation.cjs";
import { readProjectLayout } from "../../../../shared/project-layouts.cjs";
import {
  assetUrl as publicAssetUrl,
  type AssetPreset,
  type DirectusFileId,
  type ImageDimensions,
} from "./asset-url";
import { embeddedVideo, readVideoVersions } from "../../../../shared/video-versions.cjs";
import { sanitizeSourceFormat, type SourceFormat } from "../../../../shared/video-source-format.cjs";

// Re-exported so existing importers keep one entry point for asset helpers.
export {
  albumThumbSrcSet,
  type AssetPreset,
  type DirectusFileId,
  type ImageDimensions,
} from "./asset-url";

// Explicit site-preview mode already renders draft records. Keep its image access
// scoped to referenced content through a separate server route, never a client credential.
export function previewAssetUrl(src: string) {
  return process.env.DIRECTUS_SHOW_DRAFTS === "true" && /^\/api\/assets\/[a-zA-Z0-9-]+(?:\?key=[a-zA-Z0-9-]+)?$/.test(src)
    ? src.replace("/api/assets/", "/internal/preview/assets/") : src;
}

export function assetUrl(fileId: DirectusFileId, preset?: AssetPreset) {
  const src = publicAssetUrl(fileId, preset);
  return src ? previewAssetUrl(src) : null;
}

export async function getExternalProjects(projectId?: number) {
  // Publication edits should be visible immediately after the create dialog closes.
  await connection();
  try {
    const params = new URLSearchParams({
      fields: "id,title,description,group_name,url,preview_url,preview_enabled,open_mode,cover_image,published,sort_order,card_columns,card_rows",
      "filter[published][_eq]": "true", sort: "sort_order,-id", limit: "25",
    });
    const rows = await fetchWebsiteProjects(params);
    const projects = rows.slice(0, 24);
    if (projectId !== undefined && !projects.some(project => project.id === projectId)) {
      // A contact-strip link can address a later page. Fetch just that public row;
      // keep the ordinary page offset so Load more neither skips nor duplicates it.
      params.set("filter[id][_eq]", String(projectId));
      params.set("limit", "1");
      projects.unshift(...await fetchWebsiteProjects(params));
    }
    return { projects, hasMore: rows.length > 24, unavailable: false,
      missingProject: projectId !== undefined && !projects.some(project => project.id === projectId) };
  } catch {
    return { projects: [], hasMore: false, unavailable: true };
  }
}

async function fetchWebsiteProjects(params: URLSearchParams) {
  let response = await fetchDirectusPreview(`/items/external_projects?${params}`);
  // Keep public cards available while the additive fields are being installed: drop
  // the card sizes first, then the group.
  for (const field of [",card_columns,card_rows", ",group_name"]) {
    if (response.status !== 403 || !params.get("fields")?.includes(field)) continue;
    params.set("fields", params.get("fields")!.replace(field, ""));
    response = await fetchDirectusPreview(`/items/external_projects?${params}`);
  }
  if (!response.ok) throw new Error(`CMS project request failed: ${response.status}`);
  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || !("data" in result) || !Array.isArray(result.data)) throw new Error("Invalid CMS project list");
  return result.data.map(readWebsiteProject);
}

export async function getProjectLayout() {
  await connection();
  try {
    // Read without caching, like the project list: saving applies on the next visit/refresh.
    const response = await fetchDirectusPreview("/items/site_settings?fields=project_layout");
    if (!response.ok) throw new Error("Layout settings unavailable");
    const result: unknown = await response.json();
    if (!result || typeof result !== "object" || !("data" in result)) throw new Error("Invalid layout settings");
    const data = result.data;
    if (data !== null && (typeof data !== "object" || Array.isArray(data))) throw new Error("Invalid layout settings");
    return { layout: readProjectLayout(data && "project_layout" in data ? data.project_layout : null), unavailable: false };
  } catch {
    return { layout: readProjectLayout(null), unavailable: true };
  }
}

export type Post = {
  id: number;
  title: string;
  slug: string;
  content: string | null;
  cover_image: DirectusFileId;
  backgroundimage: DirectusFileId;
  tags: string[] | null;
  category: string | null;
  published: boolean | number;
  created_at: string | null;
  updated_at: string | null;
};

// Public playback projection; raw probe/verification documents stay in the CMS.
export type VideoMaster = {
  source_format?: SourceFormat | null;
  id: number;
  project_id: number;
  label: string;
  type: "sdr" | "hdr10" | "hlg" | "dolby_vision" | "custom";
  hls_url: string | null;
  file_url: string | null;
  codec: string | null;
  resolution_width: number | null;
  resolution_height: number | null;
  color_space: string | null;
  transfer_function: string | null;
  bit_depth: number | null;
  bitrate_mbps: number | null;
  dolby_profile: string | null;
  dolby_level: string | null;
  dolby_compatibility_id: string | null;
  dolby_rpu_present: boolean | number | null;
  dolby_el_present: boolean | number | null;
  dolby_bl_present: boolean | number | null;
  is_default: boolean | number;
  sort_order: number | null;
  status: string | null;
  processing_mode: "copy" | "transcode" | string | null;
  is_derivative: boolean | number | null;
  derived_from_master_id: number | null;
  display_gamut: "bt709" | "bt2020" | "p3_d65" | "dci_p3" | "custom" | string | null;
  color_primaries: string | null;
  color_transfer: string | null;
  matrix_coefficients: string | null;
  color_range: string | null;
  pixel_format: string | null;
  chroma_location: string | null;
  hls_video_range: "SDR" | "PQ" | "HLG" | string | null;
  verification_status: "ready" | "rejected" | "quarantine" | string | null;
  verified_at: string | null;
  conversion_intent: string | null;
  uploaded_at: string | null;
};

export type VideoProject = {
  id: number;
  title: string;
  slug: string;
  description: string | null;
  cover_image: DirectusFileId;
  category: string | null;
  tags: string[] | null;
  published: boolean | number;
  sort_order: number | null;
  created_at: string | null;
  updated_at: string | null;
  masters?: VideoMaster[];
};

export type AlbumPhoto = {
  id: number;
  album_id: number | { id: number };
  sdr_image: DirectusFileId;
  hdr_image: DirectusFileId;
  caption: string | null;
  alt_text: string | null;
  hdr_transfer: "pq" | "hlg" | null;
  hdr_primaries: string | null;
  hdr_bit_depth: number | null;
  film_scan_frame_id: number | { id: number } | null;
  film_stock: string | null;
  film_process: string | null;
  film_scanner: string | null;
  film_frame_format: string | null;
  renditions?: Array<{
    id: number;
    kind: "sdr" | "pq" | "hlg" | "custom";
    version_name?: string | null;
    tags?: string[] | null;
    file: DirectusFileId;
    transfer: string | null;
    primaries: string | null;
    bit_depth: number | null;
    is_default: boolean | number;
  }>;
  published: boolean | number;
  sort_order: number | null;
  created_at: string | null;
  updated_at: string | null;
  /** Pixel size of the SDR file, merged in by getAlbum so tiles can reserve space before loading. */
  sdr_dimensions?: ImageDimensions | null;
};

export type Album = {
  photo_count?: number;
  hdr_photo_count?: number;
  id: number;
  title: string;
  slug: string;
  description: string | null;
  cover_image: DirectusFileId;
  published: boolean | number;
  created_at: string | null;
  updated_at: string | null;
  photos?: AlbumPhoto[];
};

type DirectusListResponse<T> = {
  data: T[];
};

type DirectusAggregateResponse = {
  data: Array<{
    count?: number | string | Record<string, number | string>;
  }>;
};

/* ---- Field sets: list views omit heavy/unused fields ---- */
const POST_LIST_FIELDS =
  "id,title,slug,cover_image,category,published,created_at";
const POST_DETAIL_FIELDS =
  "id,title,slug,content,cover_image,backgroundimage,tags,category,published,created_at,updated_at";

const VIDEO_LIST_FIELDS = "id,title,slug,description,cover_image,category,tags,published,sort_order,created_at";
const VIDEO_LIST_MASTER_FIELDS =
  "id,project_id,label,type,hls_url,hls_video_range,processing_mode,status,file_url," +
  "dolby_profile,dolby_rpu_present,verification_status,is_default,sort_order";
// Explicit fields also bound the props serialized across the server/client boundary.
const VIDEO_MASTER_FIELDS = [
  "id", "project_id", "label", "type", "hls_url", "file_url", "codec",
  "resolution_width", "resolution_height", "color_space", "transfer_function",
  "bit_depth", "bitrate_mbps", "dolby_profile", "dolby_level", "dolby_compatibility_id",
  "dolby_rpu_present", "dolby_el_present", "dolby_bl_present", "is_default", "sort_order",
  "status", "processing_mode", "is_derivative", "derived_from_master_id", "display_gamut",
  "color_primaries", "color_transfer", "matrix_coefficients", "color_range", "pixel_format",
  "chroma_location", "hls_video_range", "verification_status", "verified_at",
  "conversion_intent", "uploaded_at", "source_format",
] as const satisfies readonly (keyof VideoMaster)[];
const VIDEO_DETAIL_FIELDS = VIDEO_LIST_FIELDS + ",updated_at";
const ALBUM_LIST_FIELDS =
  "id,title,slug,description,cover_image,published,created_at,updated_at," +
  "photos.id,photos.sdr_image,photos.hdr_image,photos.published,photos.sort_order";
const ALBUM_DETAIL_FIELDS =
  "id,title,slug,description,cover_image,published,created_at,updated_at," +
  "photos.id,photos.album_id,photos.sdr_image,photos.hdr_image,photos.caption," +
  "photos.alt_text,photos.hdr_transfer,photos.hdr_primaries,photos.hdr_bit_depth," +
  "photos.film_scan_frame_id,photos.film_stock,photos.film_process,photos.film_scanner," +
  "photos.film_frame_format,photos.renditions.id,photos.renditions.kind," +
  "photos.renditions.file,photos.renditions.version_name,photos.renditions.tags,photos.renditions.transfer,photos.renditions.primaries," +
  "photos.renditions.bit_depth,photos.renditions.is_default," +
  "photos.published,photos.sort_order,photos.created_at,photos.updated_at";

/* ---- Config ---- */
let cachedToken: string | null = null;
let pendingToken: Promise<string | null> | null = null;

const directusUrl = stripTrailingSlash(
  process.env.DIRECTUS_URL ||
    process.env.NEXT_PUBLIC_DIRECTUS_URL ||
    "http://127.0.0.1:8055"
);

const showDrafts = process.env.DIRECTUS_SHOW_DRAFTS === "true";

const configuredRevalidate = Number(process.env.DIRECTUS_REVALIDATE);
// Bounds one home render on a low-memory host, per collection.
const CONTACT_SHEET_LIMIT = 200;
// The strip keeps the most recently added works, whatever order a list page shows them in.
const CONTACT_SHEET_SORT = "-created_at,-id";
const REVALIDATE_SECONDS = Number.isFinite(configuredRevalidate)
  ? Math.max(0, configuredRevalidate)
  : process.env.NODE_ENV === "production"
    ? 30
    : 0;

function stripTrailingSlash(value: string) {
  return value.replace(/\/$/, "");
}

function boolValue(value: boolean | number | null | undefined) {
  return value === true || value === 1;
}

function addPublishedFilter(params: URLSearchParams) {
  if (!showDrafts) {
    params.set("filter[published][_eq]", "true");
  }
}

async function login() {
  const email = process.env.DIRECTUS_EMAIL;
  const password = process.env.DIRECTUS_PASSWORD;
  if (!email || !password) return null;

  const response = await fetch(`${directusUrl}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
    cache: "no-store",
    // Bound the shared login promise so a stalled CMS cannot block all page requests.
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });

  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Directus login failed: ${response.status}`);
  }

  const json = (await response.json()) as { data: { access_token: string } };
  cachedToken = json.data.access_token;
  return cachedToken;
}

async function getToken() {
  if (cachedToken) return cachedToken;

  if (!pendingToken) {
    pendingToken = login().finally(() => {
      pendingToken = null;
    });
  }

  return pendingToken;
}

/** No Data Cache here: preview authorization and bytes must observe the current CMS state. */
export async function fetchDirectusPreview(pathname: string, retried = false): Promise<Response> {
  const token = await getToken();
  const response = await fetch(`${directusUrl}${pathname}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 401 && token && !retried) {
    await response.body?.cancel();
    if (cachedToken === token) cachedToken = null;
    return fetchDirectusPreview(pathname, true);
  }
  return response;
}

async function directusResponse(
  pathname: string,
  tags: string[],
  signal?: AbortSignal,
  retried = false,
): Promise<Response> {
  const token = await getToken();
  // Settings may already have timed out while another caller's shared login was pending.
  signal?.throwIfAborted();
  const cacheOptions =
    REVALIDATE_SECONDS > 0
      ? { next: { revalidate: REVALIDATE_SECONDS, tags } }
      : { cache: "no-store" as const };
  const response = await fetch(`${directusUrl}${pathname}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    ...cacheOptions,
    // Apply a page-sized deadline independently of CMS/cache revalidation timing.
    signal: signal ?? AbortSignal.timeout(10_000),
    redirect: "error",
  });

  if (response.status === 401 && token && !retried) {
    // Release the failed response before reauthenticating so pooled connections remain reusable.
    await response.body?.cancel().catch(() => {});
    if (cachedToken === token) {
      cachedToken = null;
    }
    return directusResponse(pathname, tags, signal, true);
  }

  return response;
}

// Directus reports missing fields and unrelated permission failures with the
// same status. Only retry a legacy query when the field itself was rejected.
async function fieldRejected(response: Response, field: "accent_color" | "sort_order") {
  if (response.status !== 400 && response.status !== 403) return false;
  const body: unknown = await response.json();
  const pattern = new RegExp(`\\bfield(?:\\(s\\))?\\s+["'\`]?${field}\\b|\\b${field}\\b["'\`]?\\s+does not exist`, "i");
  return Boolean(body && typeof body === "object" && "errors" in body && Array.isArray(body.errors)
    && body.errors.some(error => typeof error?.message === "string" && pattern.test(error.message)));
}

class SortFieldUnavailable extends Error {}

async function directusFetch<T>(pathname: string, tags: string[] = []): Promise<T> {
  // Container builds must never freeze CMS-offline fallback data into public pages.
  // connection() defers rendering while explicit fetch revalidation remains enabled.
  if (process.env.CMS_RUNTIME_ONLY === "true") await connection();
  const response = await directusResponse(pathname, tags);
  if (!response.ok) {
    if (pathname.includes("sort=sort_order") && await fieldRejected(response, "sort_order")) {
      throw new SortFieldUnavailable("CMS does not support sort_order");
    }
    if (!response.bodyUsed) await response.body?.cancel();
    throw new Error(`Directus request failed: ${pathname} ${response.status}`);
  }

  return (await response.json()) as T;
}

export function albumPictureSources(
  photo: Pick<AlbumPhoto, "sdr_image" | "hdr_image" | "renditions">,
) {
  const hlg = photo.renditions?.find((rendition) => rendition.kind === "hlg");
  return {
    thumbnail: assetUrl(photo.sdr_image, "album-thumb"),
    sdr: assetUrl(photo.sdr_image),
    hdr: assetUrl(photo.hdr_image),
    hlg: assetUrl(hlg?.file ?? null),
  };
}

async function attachSdrDimensions(albums: Album[]) {
  const ids = [
    ...new Set(
      albums.flatMap((album) =>
        (album.photos ?? []).map((photo) => photo.sdr_image),
      ),
    ),
  ].filter((id): id is string => Boolean(id));
  if (!ids.length) return albums;

  const byId = new Map<string, ImageDimensions>();
  // Fifty UUIDs keep each query around 2 KB and below typical proxy/header limits.
  const batchSize = 50;
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    const batch = ids.slice(offset, offset + batchSize);
    const params = new URLSearchParams({
      "filter[id][_in]": batch.join(","),
      fields: "id,width,height",
      limit: String(batch.length),
    });
    try {
      const { data } = await directusFetch<{
        data: Array<{ id: string; width: number | null; height: number | null }>;
      }>(`/files?${params.toString()}`, ["albums:list"]);
      for (const file of data) {
        if (file.width && file.width > 0 && file.height && file.height > 0) {
          byId.set(file.id, { width: file.width, height: file.height });
        }
      }
    } catch (cause) {
      // Keep successful batches and the gallery usable, while making lost dimensions observable.
      console.warn(
        `[albums] SDR dimensions batch ${offset / batchSize + 1} failed`,
        cause,
      );
    }
  }
  return albums.map((album) => ({
    ...album,
    photos: (album.photos ?? []).map((photo) => ({
      ...photo,
      sdr_dimensions: (photo.sdr_image && byId.get(photo.sdr_image)) || null,
    })),
  }));
}

export function mediaUrl(pathname: string | null | undefined) {
  if (!pathname) return "";
  return pathname;
}

export function masterResolution(master: VideoMaster) {
  if (!master.resolution_width || !master.resolution_height) return null;
  return `${master.resolution_width}x${master.resolution_height}`;
}

export function isPublished(item: { published: boolean | number }) {
  return boolValue(item.published);
}

// Schema upgrades are a separate deployment step. Until posts and albums have
// sort_order the CMS rejects that sort, so they keep their date order and stay up.
async function arrangedOrDated<T>(read: (sort: string) => Promise<T>, sort: string, dated: string) {
  if (!sort.startsWith("sort_order,")) return read(sort);
  try {
    return await read(sort);
  } catch (error) {
    if (!(error instanceof SortFieldUnavailable)) throw error;
    return read(dated);
  }
}

export async function getPosts(limit = 24, sort = "sort_order,-id", offset = 0) {
  return arrangedOrDated(async order => {
    const params = new URLSearchParams({
      fields: POST_LIST_FIELDS,
      sort: order,
      limit: String(limit),
    });
    if (offset > 0) params.set("offset", String(offset));
    addPublishedFilter(params);
    const response = await directusFetch<DirectusListResponse<Post>>(
      `/items/posts?${params.toString()}`,
      ["posts:list"],
    );
    return response.data;
  }, sort, "-id");
}

/** Read settings only on home. The saved selection can include withdrawn
 * IDs and must never be serialized wholesale into a client component. */
export async function getHomeCuration() {
  try {
    const result = await directusFetch<{ data: { home_portfolio?: { curation?: unknown } } | null }>(
      "/items/site_settings?fields=home_portfolio", ["site-settings"],
    );
    return readHomeCuration(result.data?.home_portfolio?.curation);
  } catch (error) {
    unstable_rethrow(error);
    // A successful read without curation uses the legacy automatic lists.
    // An unreadable setting could instead be a deliberately empty manual list.
    console.warn("首页策展设置暂时无法读取", error);
    return null;
  }
}

type HomeRows = {
  videos: VideoProject;
  posts: Post;
  projects: ProjectFrame & { description?: string; group_name?: string };
};

const homeCollections = {
  videos: { name: "video_projects", fields: VIDEO_LIST_FIELDS },
  posts: { name: "posts", fields: POST_LIST_FIELDS + ",content" },
  projects: { name: "external_projects", fields: "id,title,description,group_name,url,preview_url,preview_enabled,open_mode,cover_image,published" },
};

/** Never fetch every manuscript or master to fill a few slots. A pin may
 * reference a much older item than the strip's newest 200 entries. */
export async function getHomeWorks<K extends keyof HomeRows>(section: K, rule: HomeRule) {
  const collection = homeCollections[section];
  async function read(sort: string, ids?: number[]) {
    const params = new URLSearchParams({
      fields: collection.fields, sort, limit: String(ids?.length ?? HOME_LIMITS[section]),
      "filter[published][_eq]": "true",
    });
    if (ids) params.set("filter[id][_in]", ids.join(","));
    if (section === "posts") params.set("filter[slug][_neq]", "about");
    const result = await directusFetch<DirectusListResponse<HomeRows[K]>>(
      `/items/${collection.name}?${params}`, [section + ":list"],
    );
    return result.data;
  }
  const automatic = rule.mode === "manual" ? [] : await arrangedOrDated(read, "sort_order,-id", "-id");
  const missing = rule.mode === "auto" ? [] : rule.ids.filter(id => !automatic.some(item => item.id === id));
  const pinned = missing.length ? await read("id", missing) : [];
  const selected = homeSelection(section, rule, [...automatic, ...pinned], automatic);
  if (section === "videos") {
    return withVideoVersions(selected, VIDEO_LIST_MASTER_FIELDS + ",resolution_width,resolution_height");
  }
  return selected;
}

/** Whether opening this article counts a view: published, and not on a draft-preview site. */
export function shouldTrackPost(post: Post) {
  return countsArticleView(post.published, showDrafts);
}

export async function getPostViewCount(id: number) {
  const params = new URLSearchParams({
    "filter[item_key][_eq]": `post:${id}`, fields: "view_count", limit: "1",
  });
  try {
    const { data } = await directusFetch<DirectusListResponse<{ view_count: number }>>(
      `/items/analytics_items?${params}`, [`analytics:post:${id}`],
    );
    // No row yet means no counted views: existing articles start at 0.
    return viewTotal(Number(data[0]?.view_count ?? 0)) ?? 0;
  } catch (error) {
    unstable_rethrow(error);
    // An unavailable counter must not prevent reading the article itself.
    console.warn("[posts] Could not read article view count", id, error);
    return 0;
  }
}

export async function getPost(slug: string) {
  const params = new URLSearchParams({
    fields: POST_DETAIL_FIELDS,
    "filter[slug][_eq]": slug,
    limit: "1",
  });
  addPublishedFilter(params);
  const response = await directusFetch<DirectusListResponse<Post>>(
    `/items/posts?${params.toString()}`,
    ["posts:list", `posts:slug:${slug}`],
  );
  return response.data[0] ?? null;
}

/**
 * The articles either side of one post in the /posts order, for the links at its end.
 * Only ids, titles and slugs are read, so the whole order stays cheap to fetch.
 */
export async function getPostNeighbours(slug: string) {
  const rows = await arrangedOrDated(async order => {
    // Bounded rather than -1 (unlimited): a thousand rows of three short fields is still small.
    const params = new URLSearchParams({ fields: "id,title,slug", sort: order, limit: "1000" });
    addPublishedFilter(params);
    const response = await directusFetch<DirectusListResponse<Pick<Post, "id" | "title" | "slug">>>(
      `/items/posts?${params.toString()}`,
      ["posts:list"],
    );
    return response.data;
  }, "sort_order,-id", "-id").catch(() => []);
  const index = rows.findIndex((row) => row.slug === slug);
  if (index === -1) return { previous: null, next: null };
  return { previous: rows[index - 1] ?? null, next: rows[index + 1] ?? null };
}

export async function getVideoProjects(limit = 24, sort = "sort_order,-id", offset = 0) {
  const params = new URLSearchParams({
    fields: VIDEO_LIST_FIELDS,
    sort,
    limit: String(limit),
  });
  if (offset > 0) params.set("offset", String(offset));
  addPublishedFilter(params);
  const response = await directusFetch<DirectusListResponse<VideoProject>>(
    `/items/video_projects?${params.toString()}`,
    ["videos:list"],
  );
  return withVideoVersions(response.data, VIDEO_LIST_MASTER_FIELDS);
}

async function withVideoVersions<T extends { id: number }>(projects: T[], fields: string, tags = ["videos:list"]) {
  const versions = await readVideoVersions(projects.map(project => project.id), fields, async path => {
    const response = await directusFetch<DirectusListResponse<VideoMaster>>(path, tags);
    return response.data;
  });
  return projects.map(project => ({ ...project, masters: versions.get(Number(project.id)) ?? [] }));
}

// The per-fetch timeout opts out of automatic fetch memoization. Metadata and
// the player still need the same public projection within one render.
export const getVideoProject = cache(async (slug: string) => {
  const params = new URLSearchParams({
    fields: VIDEO_DETAIL_FIELDS,
    "filter[slug][_eq]": slug,
    limit: "1",
  });
  addPublishedFilter(params);
  const tags = ["videos:list", `videos:slug:${slug}`];
  const response = await directusFetch<DirectusListResponse<VideoProject>>(
    `/items/video_projects?${params.toString()}`, tags,
  );
  if (!response.data.length) return null;
  const [project] = await withVideoVersions(response.data, VIDEO_MASTER_FIELDS.join(","), tags);
  // Serialize only the public projection, even if a CMS adapter returns extra
  // properties. The player never receives raw probes or local archive paths.
  return { ...project, masters: project.masters.map(master => ({
    ...Object.fromEntries(VIDEO_MASTER_FIELDS.map(field => [field, master[field]])) as VideoMaster,
    // HLS reads only the manifest. Keep original file paths and rejected CMS URLs off the client.
    file_url: embeddedVideo(master)?.url ?? null,
    source_format: sanitizeSourceFormat(master.source_format)
  })) };
});

export function filterPublishedAlbums(albums: Album[]) {
  return albums
    .filter(isPublished)
    .map((album) => ({
      ...album,
      photos: [...(album.photos ?? [])]
        .filter(isPublished)
        .sort((left, right) => {
          const orderDifference =
            (left.sort_order ?? 0) - (right.sort_order ?? 0);
          return orderDifference || left.id - right.id;
        }),
    }));
}

function addPublicAlbumFilters(params: URLSearchParams) {
  params.set("filter[published][_eq]", "true");
  params.set("deep[photos][_filter][published][_eq]", "true");
  params.set("deep[photos][_sort]", "sort_order,id");
}

const ALBUM_SORT = "sort_order,-created_at,-id";

export async function getAlbums(limit: number, offset: number) {
  const rows = await arrangedOrDated(async order => {
    const params = new URLSearchParams({
      fields: ALBUM_LIST_FIELDS,
      sort: order,
      limit: String(limit + 1),
      offset: String(offset),
    });
    addPublicAlbumFilters(params);
    // The list needs one fallback cover; counts come from a grouped query, not full galleries.
    params.set("deep[photos][_limit]", "1");
    const response = await directusFetch<DirectusListResponse<Album>>(
      `/items/albums?${params}`, ["albums:list"],
    );
    return filterPublishedAlbums(response.data);
  }, ALBUM_SORT, "-created_at,-id");
  const albums = rows.slice(0, limit);
  if (!albums.length) return { albums, hasNext: false };
  const counts = new URLSearchParams({ "filter[album_id][_in]": albums.map(a => a.id).join(","),
    "filter[published][_eq]": "true", "filter[album_id][published][_eq]": "true",
    "aggregate[count]": "id,hdr_image", "groupBy[]": "album_id", limit: String(albums.length) });
  const groups = await directusFetch<{ data: Array<{ album_id: number; count: { id: string; hdr_image: string } }> }>(
    `/items/album_photos?${counts}`, ["albums:list"],
  );
  const counted = albums.map(album => {
    const count = groups.data.find(g => Number(g.album_id) === Number(album.id))?.count;
    return { ...album, photo_count: Number(count?.id || 0), hdr_photo_count: Number(count?.hdr_image || 0) };
  });
  return { albums: counted, hasNext: rows.length > limit };
}

// Only the upload/film dialogs need targets beyond the current page. Avoid
// fetching covers, photo counts and private draft metadata for those options.
export async function getAlbumOptions() {
  type Option = Pick<Album, "id" | "title" | "slug" | "description" | "published">;
  return arrangedOrDated(async sort => {
    const albums: Option[] = [];
    const params = new URLSearchParams({ fields: "id,title,slug,description,published", sort,
      "filter[published][_eq]": "true", limit: "100" });
    for (let offset = 0; ; offset += 100) {
      params.set("offset", String(offset));
      const batch = await directusFetch<DirectusListResponse<Option>>(`/items/albums?${params}`, ["albums:list"]);
      albums.push(...batch.data.filter(isPublished));
      if (batch.data.length < 100) return albums;
    }
  }, ALBUM_SORT, "-created_at,-id");
}

// The metadata and gallery share all photo pages and dimensions within one server render.
export const getAlbum = cache(async (slug: string) => {
  const params = new URLSearchParams({
    fields: ALBUM_DETAIL_FIELDS.split(",").filter(f => !f.startsWith("photos.")).join(","),
    "filter[slug][_eq]": slug,
    limit: "1",
  });
  addPublicAlbumFilters(params);
  const response = await directusFetch<DirectusListResponse<Album>>(
    `/items/albums?${params.toString()}`,
    ["albums:list", `albums:slug:${slug}`],
  );
  const records = filterPublishedAlbums(response.data);
  if (!records[0]) return null;
  // Explicit pagination avoids the CMS default nested relation limit on large galleries.
  const photos: AlbumPhoto[] = [];
  const photoParams = new URLSearchParams({ "filter[album_id][_eq]": String(records[0].id),
    "filter[published][_eq]": "true", "filter[album_id][published][_eq]": "true",
    "deep[renditions][_limit]": "-1",
    fields: ALBUM_DETAIL_FIELDS.split(",").filter(f => f.startsWith("photos.")).map(f => f.slice(7)).join(","),
    sort: "sort_order,id", limit: "100" });
  for (let offset = 0; ; offset += 100) {
    photoParams.set("offset", String(offset));
    const batch = await directusFetch<DirectusListResponse<AlbumPhoto>>(`/items/album_photos?${photoParams}`,
      ["albums:list", `albums:slug:${slug}`]);
    photos.push(...batch.data);
    if (batch.data.length < 100) break;
  }
  const [album] = await attachSdrDimensions([{ ...records[0], photos }]);
  return album ?? null;
});

export type SiteSettings = {
  background_image: DirectusFileId;
  background_blur: number | null;
  background_images?: Array<{ directus_files_id: DirectusFileId }> | null;
  accent_color?: string | null;
};

export async function getSiteSettings(): Promise<SiteSettings | null> {
  // A runtime-only build should defer before starting the layout's deadline.
  if (process.env.CMS_RUNTIME_ONLY === "true") await connection();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The root layout also needs a bound when waiting for a login shared with other routes.
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, 1500);
  });
  try {
    return await Promise.race([readSiteSettings(controller.signal), deadline]);
  } catch (error) {
    unstable_rethrow(error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function readSiteSettings(signal: AbortSignal): Promise<SiteSettings | null> {
  const baseQuery = "/items/site_settings?fields=background_image,background_blur,background_images.directus_files_id";
  const tags = ["site-settings"];
  let response = await directusResponse(`${baseQuery},accent_color`, tags, signal);
  if (await fieldRejected(response, "accent_color")) {
    response = await directusResponse(baseQuery, tags, signal);
  }
  if (!response.ok) {
    // The layout clears its deadline on return. Release any unread error stream first,
    // including a failed legacy lookup; a parsed field error is already consumed.
    if (!response.bodyUsed) await response.body?.cancel();
    return null;
  }
  const result = await response.json() as { data: SiteSettings | null };
  return result.data ?? null;
}

export type SiteBackgroundImage = {
  url: string;
  thumbnailUrl: string;
};

/** Sized background assets: default first, then the deduplicated gallery. */
export function siteBackgroundImages(
  settings: SiteSettings | null,
): SiteBackgroundImage[] {
  if (!settings) return [];

  const fileIds = [
    settings.background_image,
    ...(settings.background_images ?? []).map((row) => row.directus_files_id),
  ].filter((fileId): fileId is string => Boolean(fileId));

  return [...new Set(fileIds)].map((fileId) => ({
    url: assetUrl(fileId, "site-background")!,
    thumbnailUrl: assetUrl(fileId, "site-background-thumb")!,
  }));
}

// Runtime-only deployments have no previous HTML to fall back to. Keep only
// the three last successful totals when their data cache is enabled.
const lastCounts = new Map<string, number>();

export function getCounts() {
  const params = new URLSearchParams({ "aggregate[count]": "*" });
  addPublishedFilter(params);
  const qs = params.toString();
  const staticHome = process.env.NODE_ENV === "production" && process.env.CMS_RUNTIME_ONLY !== "true" && REVALIDATE_SECONDS > 0;

  async function count(collection: "posts" | "video_projects" | "albums", tag: string) {
    try {
      const result = await directusFetch<DirectusAggregateResponse>(`/items/${collection}?${qs}`, [tag]);
      const total = aggregateCount(result);
      if (!staticHome && REVALIDATE_SECONDS > 0) lastCounts.set(collection, total);
      return total;
    } catch (error) {
      unstable_rethrow(error);
      // ISR must see the failure to retain the last successfully generated
      // page, including the first refresh after the Web process restarts.
      if (staticHome) throw error;
      console.warn("[home] Count unavailable", collection, error);
      return lastCounts.get(collection) ?? null;
    }
  }

  return {
    posts: count("posts", "posts:list"),
    videos: count("video_projects", "videos:list"),
    albums: count("albums", "albums:list"),
  };
}

const FRAME_FIELDS = "id,title,slug,cover_image,created_at";
type WorkFrame = Pick<Post, "id" | "title" | "slug" | "cover_image" | "created_at">;
type AlbumFrame = WorkFrame & { photos?: Pick<AlbumPhoto, "sdr_image">[] };
type ProjectFrame = {
  id: number; title: string; url: string; preview_url: string | null; preview_enabled: boolean | number;
  open_mode: string; cover_image: DirectusFileId; published: boolean | number; created_at: string | null;
};

async function getFrameRows<T>(
  collection: "posts" | "video_projects" | "albums" | "external_projects",
  fields: string,
  tags: string[] = [],
) {
  const params = new URLSearchParams({
    fields, sort: CONTACT_SHEET_SORT, limit: String(CONTACT_SHEET_LIMIT),
  });
  if (collection === "albums") {
    // Albums stay public-only in preview mode, including the fallback cover photo.
    addPublicAlbumFilters(params);
    params.set("deep[photos][_limit]", "1");
  } else {
    addPublishedFilter(params);
  }
  const response = await directusFetch<DirectusListResponse<T>>(`/items/${collection}?${params}`, tags);
  return response.data;
}

/** Every published video, article, album and laboratory site, oldest first, capped per collection. */
export async function getContactSheet() {
  try {
    const [videos, posts, albums, projects] = await Promise.all([
      getFrameRows<WorkFrame>("video_projects", FRAME_FIELDS, ["videos:list"]),
      getFrameRows<WorkFrame>("posts", FRAME_FIELDS, ["posts:list"]),
      getFrameRows<AlbumFrame>("albums", `${FRAME_FIELDS},photos.sdr_image`, ["albums:list"]),
      getFrameRows<ProjectFrame>("external_projects", "id,title,url,preview_url,preview_enabled,open_mode,cover_image,published,created_at", ["projects:list"]),
    ]);
    const works: ContactWork[] = [
      ...posts.map(post => ({ key: `post-${post.id}`, title: post.title, href: `/posts/${post.slug}`, external: false,
        cover: assetUrl(post.cover_image, "contact-frame"), addedAt: post.created_at, morphsCover: Boolean(post.cover_image) })),
      ...videos.map(video => ({ key: `video-${video.id}`, title: video.title, href: `/videos/${video.slug}`, external: false,
        cover: assetUrl(video.cover_image, "contact-frame"), addedAt: video.created_at, morphsCover: Boolean(video.cover_image) })),
      ...albums.map(album => ({ key: `album-${album.id}`, title: album.title, href: `/albums/${album.slug}`, external: false,
        cover: assetUrl(album.cover_image || album.photos?.[0]?.sdr_image || null, "contact-frame"), addedAt: album.created_at })),
      ...projects.filter(project => isWebsiteUrl(project.url)).map(project => {
        const external = project.open_mode === "external";
        const preview = {
          title: project.title, url: project.url, cover_image: null, published: isPublished(project),
          preview_url: project.preview_url && isWebsiteUrl(project.preview_url) ? project.preview_url : null,
          preview_enabled: boolValue(project.preview_enabled),
        };
        return { key: `project-${project.id}`, title: project.title, href: external ? project.url : `/project?project=${project.id}`, external,
          cover: assetUrl(project.cover_image, "contact-frame"), addedAt: project.created_at,
          // A cover is already a picture, and costs the visitor far less than a running page.
          preview: !project.cover_image && preview.preview_enabled ? preview : undefined };
      }),
    ];
    return contactFrames(works);
  } catch (error) {
    unstable_rethrow(error);
    // The timeline is optional; the homepage keeps its own navigation when the CMS is unavailable.
    return [];
  }
}

function aggregateCount(response: DirectusAggregateResponse) {
  const count = response.data[0]?.count;
  if (typeof count === "object" && count !== null) {
    return Number(count["*"] ?? 0);
  }

  return Number(count ?? 0);
}

export type AssetDimensions = { width: number; height: number };

/**
 * Intrinsic size lookup for markdown inline images (`/api/assets/<id>` URLs),
 * so `<img>` elements can declare width/height and avoid layout shift.
 * File dimensions are immutable after upload, so the revalidate TTL is enough
 * and no invalidation tags are needed.
 */
export async function getAssetDimensions(
  fileIds: string[],
): Promise<Map<string, AssetDimensions>> {
  const results = new Map<string, AssetDimensions>();
  const ids = [...new Set(fileIds)].filter(Boolean);
  if (ids.length === 0) return results;

  try {
    const params = new URLSearchParams({
      fields: "id,width,height",
      "filter[id][_in]": ids.join(","),
      limit: String(ids.length),
    });
    const response = await directusFetch<{
      data: Array<{
        id: string;
        width: number | null;
        height: number | null;
      }>;
    }>(`/files?${params.toString()}`);

    for (const file of response.data) {
      if (file.width && file.height) {
        results.set(file.id, { width: file.width, height: file.height });
      }
    }
  } catch {
    // Dimension lookup is best-effort: on failure images render without
    // intrinsic size (same behavior as before this lookup existed).
  }

  return results;
}

/** Extract Directus file ids from `/api/assets/<id>` markdown image URLs. */
export function assetIdsFromMarkdown(markdown: string): string[] {
  const ids: string[] = [];
  const pattern = /\/api\/assets\/([a-zA-Z0-9-]+)/g;
  for (const match of markdown.matchAll(pattern)) {
    ids.push(match[1]);
  }
  return ids;
}
