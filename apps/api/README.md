# Upload API

This service accepts video uploads or verified HLS packages, preserves the video color contract, generates or copies HLS output with FFmpeg, verifies the result with FFprobe, and writes video metadata to Directus.

## Local Run

Create `.env` from `.env.example`, then run from the repository root:

```powershell
npm run dev:api
```

Default local URL:

```text
http://127.0.0.1:8060
```

## Homepage curation

`GET /home-curation` returns the author's configuration and public pinned records.
`GET /home-curation?section=photos&page=1&q=…` searches public candidates in
pages of 36. Other sections are `videos`, `posts` and `projects`.
`PATCH /home-curation` validates the complete configuration, then updates only
the curation part of the existing home portfolio setting. All three operations
require upload authorization or the existing author session with its CSRF
protection. The home gallery uses public `GET /home-portfolio?gallery=1`.
The avatar keeps the original `GET /home-portfolio` feed. Neither response
includes editor configuration.

Start edits from the `config` returned by GET. Each section contains a `mode`
(`auto`, `mixed` or `manual`) and an ordered `ids` array. The section limits
are 12 photos, 5 videos, 4 posts and 3 projects. Keep the `summaries` and
`profile` objects in every save, even when empty. Only selected posts accept
summary overrides. The server rejects duplicates, unpublished items and
photos belonging to unpublished albums. Removing a pin never deletes a work.

## Development and verification

`src/server.cjs` wires the HTTP handlers and media workflows. CMS transport lives in
`src/directus-client.cjs`, which owns JSON requests, file uploads, asset streaming,
authentication retries, and file-upload reconciliation. It reuses the token cache in
`src/directus-auth.cjs`. Tests can import the client and provide its `fetch` dependency
without starting the API or contacting a real CMS.

JSON requests and file uploads share response parsing: HTTP failures retain the
upstream status even when the error body is HTML or unreadable. A successful POST/PATCH/PUT
with an unreadable, empty, or invalid JSON response remains uncertain and must be
reconciled before its uploaded files can be rolled back.

The root `package.json` declares the runtime requirement. Run the API suite from
the repository root:

```sh
npm run test:api
```

For focused CMS transport checks, run from `apps/api`:

```sh
node --test test/directus-client.test.cjs test/directus-auth.test.cjs
```

The full suite also exercises real media processing and temporary local HTTP servers.
Set `FFMPEG_PATH` and `FFPROBE_PATH` to a matching build that supports the required
codecs and metadata; HDR-to-SDR checks additionally require libplacebo and working
Vulkan. These capabilities are not guaranteed by the bundled static binaries.

## Endpoints

- `GET /health`
- [Video worker registration and processing](../../docs/upload-api.md#remote-video-processing) under `/uploads/video-workers`
- `GET /uploads/video-targets` and `POST /uploads/video-links` ([versions and storage](../../docs/upload-api.md#video-versions-and-storage-targets))
- `GET /uploads/video-projects` and `PATCH /uploads/video-projects/:id` ([editing and source replacement](../../docs/upload-api.md#editing-an-existing-video))
- `POST /uploads/videos`
- `POST /articles`
- `GET /albums/manage`
- `POST /albums`
- `PATCH /albums/:id`
- `POST /albums/:id/photos`
- `PATCH|DELETE /albums/:id/photos/:photoId`
- `POST /albums/:id/photos/reorder`
- `PUT /albums/:id/cover`

`POST /uploads/videos` expects `multipart/form-data`. Configure a long random `UPLOAD_API_TOKEN`, then include either `Authorization: Bearer <token>` or `X-Upload-Token: <token>`. If the token is omitted or still uses the disabled `.env.example` placeholder, video uploading returns HTTP 503 instead of accepting anonymous uploads.

Common form fields:

- `sourceKind`: `embedded`, `master_package`, or `hls_package`
- `video`: required source video file for `sourceKind=embedded`
- `masterPackage`: repeated package files for `sourceKind=master_package` or `sourceKind=hls_package`
- `cover`: optional cover image file
- `title`
- `slug`
- `description`
- `masterType`: `sdr`, `hdr10`, `hlg`, `dolby_vision`, or `custom`
- `label`
- `category`
- `tags`: comma-separated text or JSON array
- `published`: `true` or `false`
- `isDefault`: `true` or `false`
- `mode`: `transcode` or `copy`

Use `mode=copy` by default. HDR10, HLG, and Dolby Vision masters must use `mode=copy`; transcode requests for HDR masters are rejected. HDR primaries are preserved and normalized as `BT.2020`, `P3-D65(smpte432)`, or `DCI-P3(smpte431)`.

Exception: complete RGB/PQ IMF folders with CPL and ASSETMAP use a dedicated
JPEG 2000 → HDR10 HEVC/AAC conversion (`zscale` + `libx265`). The API reads CPL
color/range, mastering/CLL/FALL, timing and display-window metadata, joins the
independent audio, and validates the delivery before publishing. Original package
files remain archived. Dolby ISXD metadata is not applied or turned into RPU;
playback is labeled HDR10. New-project uploads can also generate SDR through the
existing libplacebo/Vulkan pipeline. See `docs/upload-api.md` for supported IMF
composition limits and verification/provenance fields.

For Dolby Vision, use `mode=copy` so FFmpeg repackages the existing HEVC/Dolby Vision bitstream into fMP4 HLS instead of re-encoding it. The API rejects Dolby Vision uploads without embedded configuration, decodable RPU and a verified RPU bitstream. Sidecars alone are not accepted.

New-project HDR uploads without a supplied `sdrVideo` automatically generate a separate SDR MP4/HLS master. All HDR derivatives use adaptive `libplacebo`/Vulkan tone and gamut mapping; verified Dolby streams apply embedded RPU. Copy checks retain static metadata and full-stream RPU hashes. Paired uploads report `companionSdr` for the manual SDR; automatic conversion reports `sdrDerivative`. Later uploads use `projectId` to preserve existing project information and do not trigger automatic conversion. See `docs/upload-api.md` for pairing, authenticated project discovery, defaults and partial-failure recovery.

Use the deployed `STORAGE_LOCATIONS=oss,local` and `STORAGE_OSS_*` values in the existing CMS
environment (`apps/cms/directus/.env`, or `/etc/video-blog/cms.env` on systemd)
to store article, album and video assets under `article/`, `album/`
and `videos/`. Article Markdown and content/file metadata are mirrored to OSS
through a durable outbox. The API runs FFmpeg locally or dispatches the work to an authenticated video worker. When OSS is selected,
verified video artifacts reach OSS before publication and successful jobs release local bytes. Existing
asset/media URLs remain in use; existing local media is not automatically moved.
See [unified OSS storage](../../docs/upload-api.md#unified-oss-content-storage).

For `sourceKind=hls_package`, include a multivariant `master.m3u8` with `VIDEO-RANGE=SDR|PQ|HLG`. Every variant must share the same color contract.

## Article publishing

The browser-facing URL is `POST /api/articles`; the Next.js and Nginx rewrites forward it to `POST /articles` on this service. The request must use `multipart/form-data` and include `X-Article-Token: <token>` or `Authorization: Bearer <token>`. Generate a long random `ARTICLE_API_TOKEN` on the API service; The `.env.example` value is a deliberately disabled placeholder and must be replaced before use. If `ARTICLE_API_TOKEN` is omitted, the service uses `UPLOAD_API_TOKEN`; if neither token is configured, article publishing is disabled.

Form fields:

- `title` and lowercase-hyphenated `slug`
- `content`: Markdown text
- `category`: optional text
- `tags`: JSON string array
- `published`: `true` creates a published post; omitted or `false` creates a draft
- `articleId`: optional existing `posts.id`; when present, the same endpoint updates that draft/article
- `removeCover`: optional boolean; removes the stored cover during an update when no new `cover` is sent
- `cover`: optional single image file
- `inlineImages`: repeated inline image files
- `inlineImageManifest`: JSON array in the same order as `inlineImages`, with `{ "key", "name", "alt" }` entries

Use `article-image://<key>` as an inline image destination or in a reference definition used by an image. A thumbnail and its link can share that definition, for example `[![photo][original]][original]`. The API replaces only the destination with `/api/assets/<directus-file-id>` and preserves the surrounding Markdown, including quoted code examples. A standalone link cannot authorize an upload. Missing, duplicate, unknown and unused manifest keys reject the request.

### Reusing existing images

Opening an authenticated article or album uploader shows remote thumbnails. `GET /articles/image-library` and `GET /albums/image-library` return `{ ids, nextCursor }` in newest-upload order. Pass the returned cursor as `?cursor=…` to continue after the last visible original. A null cursor marks the last page. The API merges distinct files from the owning collections the service account can read. Each thumbnail is separately authorized when fetched with the `album-thumb-sm` preset.

When an author selects an article cover, Markdown attachment or album SDR/HDR file, the editor shows its library status beside the selection. It sends `size`, `mimeType` and a full-file `sha256` to `POST /articles/image-check` or `POST /albums/image-check` using the editor's credentials. The read-only response reports `exists`. For files of 8 MiB or more the browser can first send only size and type. The server returns `{ "exists": false }` when the index rules out a match, or `{ "needsHash": true }` to request the streamed SHA-256 comparison. Only a verified digest produces a positive result. Legacy originals participate in the same lookup.

Saving still sends the original file for validation. The successful response includes `imageUsage` with the number of originals created and the number of supplied files that reused an original. This includes reuse within one submission. Authors can continue saving while a check is pending or unavailable.

A digest check with `preview: true` also returns `previewId` if the current credentials can read a matching original. The gallery places these matches first, including matches outside the current page. A size-only probe never returns a preview ID.

Album selections can match before SDR/HDR pairing is complete. A successful image save refreshes open uploaders on the same page and rechecks their selections using cached file digests. An authorization denial clears the affected previews. Saving a text edit with an existing cover preserves the current gallery page.

Article covers, Markdown images, album photos, manual HDR replacements and published film-scan renditions share the same original when their bytes match. Each photo keeps its own caption, alternative text, order and publication state. An article may use the same file for both its cover and several Markdown images.

The API looks up originals of the same MIME type and byte length, then compares SHA-256 digests. Older uploads acquire a fingerprint on demand. A cached digest match also requires a readable original at the Directus asset endpoint. Missing or inaccessible candidates are skipped, so a new upload can supply a working original. A CMS file replacement changes the original for every use of that ID. Uploading a re-encoded or edited copy through the article or album form gives those different bytes their own identity. Existing duplicate IDs keep their current references and URLs.

On an existing CMS, apply the additional fields and file-size index from the repository root before restarting the updated API.

```sh
node scripts/setup-directus-schema.cjs --image-reuse-only
```

Full schema setup and Manager's schema upgrade include the same changes. Run the targeted upgrade again on installations that already have image fingerprints but predate transactional article grants. A restricted publishing account needs access to `directus_files.image_fingerprint`, `directus_files.article_upload`, `directus_files.article_origin`, `posts.verified_uploads` and `album_photos.upload_key`. Directus updates each newly verified file through the nested post write. The article and the permission to read its image commit together.

Before physically deleting an original, the API checks the full Directus relation catalog, including user avatars, project branding, custom file fields and Markdown references. Directus filters schema and row queries for non-admin accounts. When the service cannot prove complete visibility it retains the file and reports pending cleanup. Album cover decisions run sequentially for each album. Film jobs journal automatic cover changes so cancellation or restart can restore the prior cover while respecting subsequent edits.

During an update, slug uniqueness checks exclude `articleId`. Without a new `cover`, the existing cover is retained unless `removeCover=true`. Sending both a new `cover` and `removeCover=true` is rejected.

JPEG, PNG, WebP, GIF, and AVIF images are accepted. SVG and MIME/extension or file-signature mismatches are rejected. Defaults are 12 MiB per image, 64 MiB for the complete multipart request, 2 MiB of Markdown, and 24 inline images; the corresponding `MAX_ARTICLE_*` environment variables can lower or raise these limits.

Successful creates return HTTP 201; successful updates return HTTP 200. Both use the same response shape (with `operation` set to `created` or `updated`):

```json
{
  "status": "ok",
  "imageUsage": { "created": 1, "reused": 0 },
  "article": {
    "id": 42,
    "title": "Example",
    "slug": "example",
    "published": false,
    "url": "/posts/example",
    "coverImage": null
  },
  "uploadedImages": [
    {
      "key": "diagram-1",
      "name": "diagram.png",
      "alt": "Diagram",
      "id": "directus-file-uuid",
      "url": "/api/assets/directus-file-uuid"
    }
  ]
}
```

Duplicate slugs return HTTP 409, including Directus unique-constraint responses reported as 400, 409, or 422. Authentication, validation, type, and size errors use 401, 400, 415, and 413 respectively. Directus service-login failures are reported as 502, not as an article-token 401. If a definite image upload or post write failure occurs, the API makes a best-effort rollback of files uploaded by that request. If a POST/PATCH loses its response or returns invalid JSON, the API reads the post back and compares its id/slug, title, content, cover, tags, category, and published state. A confirmed write succeeds; an unconfirmed result returns 502 and retains uploaded files rather than risk deleting assets referenced by a committed article.

## Album management and HDR photos

The browser-facing endpoints use `/api/albums...`; the Next.js and Nginx
rewrites remove `/api` before forwarding to this service. Every album
management request requires `UPLOAD_API_TOKEN` through
`Authorization: Bearer <token>` or `X-Upload-Token`.

`POST /albums/:id/photos` is a `multipart/form-data` request with:

- `manifest`: JSON containing a `photos` array. Every entry has `key`,
  optional `caption`, optional `altText`, and `published`.
- `sdrFiles`: repeated required SDR files.
- `hdrFiles`: repeated optional HDR renditions.

The API pairs files by the case-insensitive filename stem. Duplicate stems,
an HDR file without an SDR partner, an unknown manifest key, or a missing
manifest entry rejects the entire batch. SDR accepts JPEG, PNG, WebP, and
non-HDR AVIF. HDR accepts static AV1 AVIF with PQ or HLG transfer metadata
and exactly 10- or 12-bit samples. File signatures, FFprobe metadata, frame
count, and paired aspect ratios are validated before the first Directus write.

Defaults are 24 photos and 256 MiB per file, including manual HDR uploads.
Override them with `MAX_ALBUM_PHOTOS` and `MAX_ALBUM_IMAGE_BYTES`.
There is no aggregate request/batch byte cap; `MAX_ALBUM_UPLOAD_BYTES` is no
longer used and health diagnostics report `albumLimits.requestBytes: null`.
Each new upload receives a reconciliation tag. Each photo in a multipart batch
also stores its own unique upload key. If a write loses its response, the API
can identify that specific photo even when several rows use the same SDR file.
Rollback removes the batch's photo rows first. Before removing a file, the API
checks for other uses, including draft Markdown, covers, HDR renditions, site
backgrounds and pending uploads. Photo deletion returns HTTP 202 with
`cleanupRequired` and `orphanFileIds` if cleanup needs another attempt.

Original assets are available at `/api/assets/:id` only when referenced by
published content, site backgrounds, or explicit operator `PUBLIC_ASSET_IDS`
(for local About/branding files without a CMS owner). Authenticated article/video/album previews
use their corresponding publishing token in a header and receive private,
non-cacheable responses; unrelated CMS files remain inaccessible. Public asset
requests recheck publication even when conditional cache headers are present.
Public image responses also use a bounded, process-local byte cache. Every access
still checks publication and reads current CMS file metadata; neither permission
grants nor file versions are retained between requests. File metadata and the managed
preset define a weak ETag. Matching browser requests return 304 without reading the
asset from Directus/OSS, even after the in-process bytes have expired. Unconditional
hits reuse the bytes; simultaneous misses share a streaming fill. The first response
continues streaming while the cache captures it, rather than waiting for the whole image.

The cache retains at most 16 MiB (8 MiB with a low-resource profile), 256 entries,
and 2 MiB per image, for five minutes. Up to four fills can additionally buffer
one image each. Larger originals, authenticated previews, non-images, incomplete
file metadata, and failed/incomplete downloads are not retained. CMS outages do
not serve stale cached images. Set `ASSET_CACHE_ENABLED=false` to disable it;
`ASSET_CACHE_MAX_BYTES`, `ASSET_CACHE_MAX_ENTRY_BYTES`, and `ASSET_CACHE_TTL_MS`
override the limits. It uses no shared Redis, disk cache, CDN, or schema migration.

Replacements/deletions must go through Directus so file metadata changes. Direct
OSS overwrites without updating CMS metadata are outside the version contract.
Deploy managed preset changes together with CMS setup and restart the API so its
validator includes the new preset definition. A narrowly scoped service account
must be able to read the file fields in `src/asset-cache.cjs` to use caching;
missing version data or denied metadata fields fall back to the existing asset
transport. `X-Asset-Cache` reports `MISS`, `HIT`, `COALESCED`,
`REVALIDATED`, or `BYPASS` for diagnostics. Browser responses retain mandatory
revalidation, and all authorization variants (including `X-Author-CSRF`) are in `Vary`.

Author preview downloads only share in-flight browser requests with the same URL
and resolved credential/session. Each consumer cancels independently; the upstream
download is aborted when the last consumer leaves. Completed blobs, failures and
credentials are not retained in that request map or persisted in browser storage;
later visits reauthorize. Private responses remain `private, no-store`.

Verification, from the repository root (focused API checks can also run as
`node --test test/asset-cache.test.cjs` from `apps/api`):

```sh
npm run test:api
npm run test:web
node --test tests/security.test.cjs tests/security-remediation.test.cjs
node tests/asset-cache-browser.cjs
```

The browser check builds an isolated production frontend and runs headless WebKit
against disposable API/CMS fixtures. Reports, service logs and a screenshot are
saved under `test-results/asset-cache/`.

Inline article files require service-written provenance in addition to their
Markdown reference; see `docs/deployment.md` for the one-time review of legacy
inline images without provenance. Merely writing another file's ID into a draft
does not grant access to it.
The proxy accepts only
the named presets in `config/directus-asset-presets.json`: `album-cover`,
`album-thumb`, `album-thumb-sm`, `contact-frame`, `contact-frame-2x`,
`contact-frame-3x`, `content-card`, `post-card`, `content-hero`,
`site-background`, and `site-background-thumb`, requested with `?key=...`.
Arbitrary width, height, quality, or Sharp transforms are rejected.

Management photos include nullable `width` and `height` from their SDR files,
with EXIF orientation already handled by Directus. Before deploying changed
presets, run `npm run setup:cms-schema` and `npm run test:cms-schema` against
the target CMS; rebuilding the web app does not update Directus settings.
