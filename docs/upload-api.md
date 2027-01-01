# Upload and HLS Packaging

The upload API lives in `apps/api`. It accepts a source master or verified HLS package, preserves the video color contract, generates or copies HLS, verifies the output with FFprobe, and writes records to Directus.

## Services

```text
Frontend: 127.0.0.1:3000
Directus: 127.0.0.1:8055
Upload API: 127.0.0.1:8060
```

Nginx should expose the API through:

```text
/api/ -> 127.0.0.1:8060
```

Do not expose `8060` directly to the public internet.

## Video versions and storage targets

For an existing installation run `node scripts/setup-directus-schema.cjs --video-versions-only`
against the intended CMS before updating the API and Web services. Full schema setup and
`--upgrade-only` also apply this change. It adds `video_masters.storage_target`, makes
`hls_url` nullable for embeds and adds the Bilibili processing mode. The upgrade checks
the field again after changing it, verifies the project relation and restores a
missing inverse field for nested writes. Existing HLS URLs and default versions
remain unchanged. If a different inverse name is configured, review it before
upgrading. Enable the existing Directus revalidation flows for immediate public
updates, or allow the configured Web cache interval to elapse.

The routes below accept the same upload credentials or author session as
resumable uploads. Paths are relative to the public `/api` prefix.

- `GET /uploads/image-library` returns up to eight authorized image IDs and a
  `nextCursor`. Pass that value as `cursor` to continue. The gallery includes video
  project covers alongside readable album and article images. A missing original
  affects only its own thumbnail.
- `POST /uploads/image-check` checks a local cover using its `size`, `mimeType` and
  SHA-256 hex digest (`sha256`). With `preview: true`, a readable match includes a
  `previewId` for the authenticated thumbnail. The check is read-only. Saving a new
  video project still uploads the selected cover using the video storage policy.
- `POST /uploads/video-links` accepts multipart `url`, `label`, `isDefault`, optional
  `notes`, and either `projectId` or new-project metadata including `title`, `slug`,
  `published` and an optional `cover`. A matching slug appends to the existing project.
  A duplicate label returns 409. The API stores a canonical Bilibili BV page in
  `file_url` with optional `cid` or `p` and start time `t`. It never downloads the video.
  Only the official player is embedded. Private/unavailable videos and platform restrictions
  can still prevent playback. A valid link has no HLS or FFprobe verification claim.
  The API writes `hls_url: null`. If a legacy Directus schema explicitly rejects
  that null value, the API retries the rejected operation once with an empty string.
  Creating a project and its first link is a single Directus nested write. The API
  reads back the version by `project_id` and checks the canonical URL, playback
  eligibility and default state before returning 201 with `project.masters` and
  `master`. A missing confirmation returns an error. Reload the project before
  retrying because a lost response can hide a committed write.
- `GET /uploads/video-targets` returns configured IDs in default-first order and
  `maxCoverBytes` (the `MAX_ARTICLE_IMAGE_BYTES` setting, default 12 MiB). Both file
  uploads and Bilibili links use this limit when a cover is selected. Local disk
  is always available. The existing OSS configuration enables `oss` as the default.
  Set `VIDEO_NAS_ROOT` in the API environment to add `nas`. The endpoint never returns
  mount paths or storage credentials. When remote processing is configured it
  also returns `workers` with `servers` (ID, name, enabled state and optional `direct`), `defaultId`
  and `configured`. Older clients can keep using `targets`.
- `PUT /uploads/video-sessions/:id` and legacy `POST /uploads/videos` accept the optional
  field `storageTargetId`. New resumable sessions persist the selection. The original,
  HLS, verification report and paired or generated SDR use the selected target. Covers
  and the CMS metadata archive still use the shared content storage policy.

For NAS storage, mount the share on the API host and create a dedicated subdirectory
on the share, e.g. `/mnt/studio/video-blog`. Give the API user read/write access and
set `VIDEO_NAS_ROOT=/mnt/studio/video-blog`. Keep it separate from public media,
film scans and upload staging. Use a subdirectory absent from the unmounted host
filesystem. Do not place other files or symlinks in this directory. With Docker,
bind-mount this directory into the API container only and set the container path in
the API environment. Restart the API after configuration changes.

The API owns publication. With local processing or relay uploads the API receives
the original first. With direct ingest the worker receives it first and delivers
the verified archive and outputs to the API. The API places verified NAS outputs in the
mounted directory. URLs under `/media/_nas/<slug>/...` keep the same CMS access checks
and byte-range support. Keep the mount available for existing playback. Successful NAS
publication releases the receive spool. A missing NAS is never redirected to OSS.

## Remote video processing

See [worker installation, networking and recovery](../deployment/video-worker/README.md).
Storage and compute are independent. The API operator authorizes a comma-separated
list of HTTPS origins or loopback tunnels in `VIDEO_WORKER_ORIGINS`. Restart the
API after changing this allowlist. With no configured nodes the default is local.

The following routes accept the same credentials and session CSRF controls as
uploads. Browser paths have the `/api` prefix. Use JSON for registration and changes.

- `GET /uploads/video-workers` lists authorized origins, paired IDs and labels.
- `POST /uploads/video-workers` accepts `{name, origin, token, setDefault}`.
  The API verifies the authenticated protocol and capabilities before storing
  the pairing in its private upload directory. No endpoint returns a saved token.
- `PUT /uploads/video-workers/loopback` lets a combined Manager pair an allowed
  HTTP loopback worker. Testing the new credential, retaining the existing ID
  and setting the requested default share one registry write. The authenticated
  Manager obtains the destination and credential from its managed process and
  service configuration. A submitted local address can only confirm that target.
- `POST /uploads/video-workers/:id/check` returns the primary-to-worker health
  request time in `latencyMs`, `active`, `capacity`, `maxBytes` and filter capabilities.
  The startup test exercises Vulkan with libplacebo. It does not measure GPU throughput.
  Pass `{"diagnose":true}` to inspect a selection without waking queued jobs. This
  also returns `compatibility: "incompatible"` with version information for a
  reachable but incompatible peer. Normal checks, pairing and setting a default
  still reject such a node. A connection or authentication failure remains an error.
- `PUT /uploads/video-workers/:id/token` tests and rotates a credential with
  `{token}`, preserving the ID used by queued jobs.
- `PUT /uploads/video-workers/default` selects the default with `{id}`. Use
  `local` for the primary. `DELETE /uploads/video-workers/:id` removes an
  unused non-default pairing while leaving its published files intact.

Two additional routes require the upload API credential. An author session alone
cannot use them. Manager calls them through the local Upload API after checking
the operator's session and server role.

- `GET /uploads/video-workers/connections` returns the effective origins, each
  registration's control address, optional browser `uploadOrigin`, enabled state
  and the current default ID, plus the running API's `primaryBuild`.
- `PUT /uploads/video-workers/connect` accepts `name`, `origin`, optional
  `setDefault` and either `code` or `token`. The API checks the authorized
  origin and name before exchanging a code with `POST /v1/pair`. It tests
  the credential before committing it. Pairing the same origin preserves its
  name and ID. Each code is issued over the worker's local control channel,
  lasts five minutes and can be used once. A new code replaces any pending
  code. Restarting the worker clears pending codes. Rotating the worker's
  root token invalidates all previously issued credentials.

Resumable manifests and legacy multipart uploads accept `processingServerId`
alongside `storageTargetId`. Use a registered ID or `local` to pin the processor.
When the server advertises `workers.automatic`, resumable relay manifests may
also specify `auto`. The scheduler considers compatible enabled peers with free
capacity. It prefers support for the requested SDR derivative and audio tracks
before comparing slot occupancy, measured load and latency. Missing metrics
rank behind actual measurements at the same occupancy. The selected
ID appears in `assigned`. An acknowledged job stays on that node. Direct uploads
must name a specific worker. Bilibili links bypass this
pipeline. The primary keeps the original bytes and the publishing credentials.
The worker receives a fixed processing recipe and numbered input files. Loose
videos with nonportable names get a safe transport name. The original name
stays in the upload journal for file matching. Package paths must be portable
because renaming a member could break an IMF or HLS reference. The primary
rejects unsupported paths before receiving resumable file bytes. In relay mode
it identifies IMF sources before dispatch. For direct uploads it inspects the
returned original package before importing the renditions.

### Version and feature negotiation

Authenticated `GET /v1/health` reports `protocol`, `delivery`, `build`, code
`features`, and runtime `capabilities`. The API combines these in the
`capabilities` object returned by a connection check. `primaryBuild` and
`build` contain the respective runtime commit, modification flag and package
version. Unknown values are null. Git identity has no effect on admission.

Connection checks also return numeric `ffmpegVersion` and `ffprobeVersion`
strings when available. The nullable `hlsTiming` field reports a short fMP4
packaging test across a segment boundary. A failed probe results in partial
compatibility. Each upload is still checked against its actual media.

The baseline is `video-blog/1` with working FFmpeg and FFprobe. An incomplete
feature set is `partial`. A `full` report covers the advertised checks, subject
to the source and job limits. The API returns effective support for
`multiAudio`, `contentVerification`, `directUpload`, `sdrTranscode`, `hdrToSdr`,
`dolbyVision`, `imf`, `batchTransfer` and `longPolling`. New direct uploads
require `video-blog/delivery/1`, confirmed direct upload and content checks, and a
configured browser ingress. The picker checks the selected node. The API enforces
the same manifest requirements before reserving a new resumable session.

When multi-track support is unconfirmed, `primaryProbe` indicates whether the
primary can check loose video inputs with FFprobe. The primary checks every
such source before relay admission and refuses multiple tracks or inconclusive
probes. Without FFprobe these jobs are blocked at session creation. A current
worker can handle files without media tools on the primary. The worker checks
the actual streams, conversion filters and encoders before generating HLS.
Existing direct sessions retain their original node and delivery contract.
Local, relay and direct jobs all verify decoded media before returning a
ready rendition. The primary validates the hashes, content report and playlist
paths for both remote routes. Upgrade processing nodes before the primary.
A relay that omits the per-track report cannot publish through the updated primary.

### Task events and command recovery

When authenticated health reports `messaging: "video-blog/events/1"`, the
primary can request `GET /v1/jobs/:id/events` or `GET /v1/direct/:id/events`
with `after` (last applied sequence) and `wait` (0–10000 milliseconds). The
response contains state, the ordered event tail, `latestSequence`, `reset`
and optional live `activity`. A cursor outside the retained window receives a
snapshot with `reset: true`. Up to 64 events live in the same atomic journal
as the checkpoint. The primary advances its worker cursor together with the
imported events. Worker events cannot authorize publication or deletion.
Legacy peers retain their existing wait or polling behavior. A browser which
receives 404 or 405 from the events route falls back to the session snapshot.

For a resumable relay, the primary generates a private attempt UUID before
dispatch and sends it as `messageId` on `POST /v1/jobs`. Repeating the same
command returns the original reservation and confirmed file digests. A
different manifest with the same ID is rejected. A repeated run returns
the existing state. After a restart the worker can serve a ready result
or rebuild an interrupted encode from verified inputs within the idle and
total deadlines. Existing reservations take priority over new work on the
same processor. After confirmed admission, `resumeOnly: true` requires the
existing reservation. Expired reservations and missing or truncated outputs
return HTTP 410 on the worker. The upload keeps its source for an explicit
retry with a new attempt ID. Relay output transfers restart from the beginning. Only
direct delivery uses Range to resume partial files. The API keeps its
existing publication checkpoints and does not replay an ambiguous CMS write.

For managed relays the primary records cleanup with its storage checkpoint,
terminal state or cancellation before sending DELETE. A lost acknowledgement
sets `relayReleasePending` and the primary retries cleanup within the worker's
15-minute idle lease. An already absent reservation confirms removal. This
cleanup never reruns the encode or repeats publication. Direct inboxes still
require explicit acknowledgement or cancellation after receiving media.

`GET /uploads/video-workers/monitor` requires the service upload credential.
It exposes live task summaries and host measurements to Manager without
sending the private upload manifest, worker credential or filenames.

### Primary relay

The initial upload checks that the selected worker is reachable. Once the
primary has the files, a busy node or temporary outage during admission keeps
the upload queued as `waiting_worker`. The primary retries automatically and
sends no source bytes until it has a job ID. Queued jobs do not expire.
Resumable jobs can report `sending`, `remote_processing` and `retrieving` while
their state is `processing`. On transient polling failures the primary backs
off and queries the same job within the worker's 15-minute idle window and
the configured job deadline. Authentication failures and missing jobs end
that attempt. A lost start response never triggers a second start command.

Admission can advertise `batch` and `wait` independently. When enabled, consecutive
files share a transfer using `/v1/jobs/:id/inputs/:index/:count` or
`/v1/jobs/:id/outputs/:index/:count`. The sender groups at most 64 files and
64 MiB per batch. The manifest defines the boundaries and each file retains
its own SHA-256 digest. A single file keeps the original route, including
large inputs. `GET /v1/jobs/:id/wait` returns on completion or after ten
seconds. An older peer can still transfer files individually and poll the job.

The primary checks transfer hashes, local playlist references and color
contracts. A failed import removes only the files created by that attempt.
Once publication begins, files are retained even if the CMS response is lost.
When `canRetryProcessing` is true,
`POST /uploads/video-sessions/:id/retry-processing` requeues the same uploaded
source on its original node without a new browser upload. For a failed `storing` phase, the same endpoint resumes the verified files on the primary with their existing OSS keys. It checks objects already transferred and skips encoding. It cannot replay
a completed or ambiguous publication. Each processor has its own queue, with
up to `VIDEO_REMOTE_CONCURRENCY` distinct remote processors (default 2) per API.
Local jobs keep their existing resource limits. The primary and worker default
to a six-hour remote deadline and 24 GiB maximum return size. Calculate space
for both the original and temporary outputs on each machine.

### Browser to worker to primary

Configure a trusted worker in both `VIDEO_WORKER_ORIGINS` and
`VIDEO_WORKER_DIRECT_ORIGINS`. The latter accepts comma-separated
`controlOrigin=browserOrigin` pairs, or a single origin when both are the same.
For example, a private tunnel at the primary can use
`http://127.0.0.1:18061=https://studio.example.com`. Only the worker's
`/v1/ingest/` route needs to be reachable from the author's browser.
See the [Manager setup](manager-video-worker.md#浏览器直传处理节点).

1. The browser creates a resumable session on the primary using
   `fields.uploadPath="direct"`, `processingServerId` and `storageTargetId`.
   The API requires a paired, enabled node advertising `video-blog/delivery/1`.
   Omitting `uploadPath` keeps the existing local or relay behavior. Cover
   files stay on the primary. Its chunk endpoint refuses all direct media.
2. The browser calls `POST /uploads/video-sessions/:id/direct` with its normal
   authorization and Origin. The primary supplies the worker with a private job
   ID, file manifest and processing options. It returns `{url,token,challenge,expiresAt}`
   for this origin and job, valid for ten minutes. Keep the grant in memory,
   omit cookies and referrers and reject redirects. Never send the worker a
   blog credential. Renew via the same primary route on expiration or restart.
3. Use `GET` and `PATCH` on `<url>/<index>` with the grant as a Bearer token.
   Index only non-cover files in manifest order. Before writing, verify the
   GET challenge against the grant. Match the receipt's `chunkBytes` to the session
   and verify the offset and each confirmed chunk against the reselected file.
   PATCH uses the headers below.
   Each worker acknowledgement follows file sync and atomic journal replacement.
   If the primary reports `offsetsUnavailable`, its offsets for worker files are
   unknown. Query the worker again before resuming.
4. Complete on the primary with `{"roots":["…"]}` in worker file order. Each root
   is SHA-256 of the concatenated lowercase hexadecimal chunk digests, encoded
   as ASCII without separators. The worker seals complete inputs only. It
   re-reads the original bytes, checks each root and computes whole-file SHA-256.
   The primary independently checks both digests during retrieval.
5. The worker prepares all requested renditions and checks media content before
   exposing a ready delivery. The primary pulls the archived inputs and numbered
   output files in batches. It resumes a partial file with a byte range and
   verifies previously saved files. It can reconstruct an identical HLS member
   from a verified original of the same size and SHA-256. The `verifying_delivery`
   phase checks the actual playlist references, variants and color contracts.
   Only the primary selects final paths, credentials, storage and CMS records.

The private `VIDEO_UPLOAD_ROOT/<session-id>/delivery.json` stores the ordered
sources (original and transport names), outputs grouped by `primary` and
`secondary`, processing reports and a private receipt. It is a logical package,
so no ZIP extraction or additional archive copy is required.
`result.verification.delivery` contains the version, file counts, logical
`bytes`, `reusedBytes` and `manifestSha256` over UTF-8 JSON of `[sources, outputs]`.
The file list digest does not cover the mutable publishing state. Each checked
version exposes `verification.content`, including a supplied or generated SDR.

For video stream copies, the node compares every decoded frame in the native
pixel format and checks relative presentation times, display matrices, rotation
and pixel aspect ratio. For lossy conversions it
compares every frame with a transformed reference on a 96 × 54 grid (minimum
24 dB PSNR) and checks timing within 2 ms. A failed libplacebo reference
that exactly repeats the previous reference frame triggers two independent
renders from the start of the clip. Both must match the same captured delivery
pixels at the same timestamp with the original threshold. A failed recheck
blocks the delivery. `recheckedFrames` records this count. Audio checks use
channel-wise 8 kHz samples, bounded codec delay and waveform similarity. Each decoded audio
block retains its presentation timestamp for comparison with the cumulative
sample count. A gap or drift in only one timeline fails verification even when
the concatenated PCM bytes match. A track report includes `maxSkew` in seconds
and the number of matching `discontinuities`. These checks detect content and
timing errors. They do not guarantee lossless transcoding or
protect against a dishonest worker. The primary trusts the configured node
for decoding and independently verifies the files and their references.

A worker restart invalidates grants. It preserves confirmed offsets and sealed
originals. It restarts unfinished computation on demand and reuses ready
deliveries. A manual retry rechecks the saved outputs before reusing them.
Missing, truncated or damaged files and pre-upgrade reports without
audio clock checks trigger regeneration from the sealed originals. A returned output prefix is reusable only at the same ordinal and
expected SHA-256. Automatic reconnects keep the original attempt ID.
The direct worker accepts a repeated run only for the same execution options.
It rejects a conflicting run while an attempt is active, and remembers the
last 64 superseded attempt IDs across restarts. A stale command returns HTTP
409 without replacing a newer delivery or starting another encode.
A lost acknowledgement after publication retries cleanup only.
A stale empty reservation can expire when no grant is active. A nonempty
unacknowledged inbox survives the regular TTL. Explicit cancellation removes
the node copy. Keep originals while a partial or uncertain CMS write is reviewed.

### Partially published direct uploads

A direct session reports `deliveryReview="required"` when the CMS result is
uncertain or a requested secondary did not finish. It remains accessible from
the author task list at `/upload?session=<id>`. The primary journals cleanup
receipts for confirmed OSS publications independently. Unconfirmed originals
and the delivery spool stay available until a review decision and worker ACK.

Check the project, existing masters and storage. Add a missing version if
needed. Confirm that originals and required versions are independently
recoverable before releasing staging. The author action posts
`{"checkedPublication":true,"archivedOriginals":true}` to
`/uploads/video-sessions/:id/review-delivery`. Both confirmations are required.
The API accepts only an eligible direct delivery with a private receipt. It
journals the decision before asking the worker to remove its copy. This does
not create, remove or change a published version, nor does it retry CMS writes.

HTTP 202 with `deliveryReview="releasing"` means the primary is retrying cleanup.
Read the same session after an outage. HTTP 200 with `deliveryReview="released"`
means the quota is free. The original publication outcome remains in the
session. Removing a browser bookmark never confirms a delivery.

### HLS paths and multiple audio tracks

A package keeps its original relative paths, including directories like
`720p/`. Before receiving resumable uploads, the API rejects nonportable names,
case and Unicode aliases, traversal and collisions between files and directories.
When importing an existing HLS package, local playlist and key references must
remain valid within the package tree. The API uses the same delivery formats for verification and visitor reads, including `.cmfv`, `.cmfa`, `.m4s`, `.m4a`, `.fmp4` and WebVTT. A referenced unsupported extension is rejected during verification.

Single-file sources with more than one audio track use separate AAC/fMP4 HLS
audio renditions on local, relayed and direct processing paths. The generated
master links each track through `EXT-X-MEDIA`, preserving the default selection
and language when available. Empty and single-track inputs retain the usual
layout. For separate renditions, the video-only playlist contains no audio.
Use the master playlist for playback. Direct uploads compare each audio rendition
against its own source track. The primary validates the number of audio tracks
and their playlist references before import.

## Resumable browser uploads

The video form uses a durable upload session. Each file is transferred sequentially
using the session's `chunkBytes` (default 4 MiB). Only the final chunk may be shorter.
The primary and worker pin this size for the lifetime of the session, including
digest verification during delivery. Existing journals without a size use 1 MiB.
For direct uploads, the worker advertises `directChunkBytes` in its health response
and the primary sends `chunkBytes` when requesting a grant. If either peer predates
this exchange, the session uses 1 MiB. Allow at least 4 MiB per request on both
upload proxies before upgrading. Originals are not recompressed.
The receiving service writes chunks to a private disk spool and acknowledges them only after
the bytes and updated offset journal are saved. Receiving uploads does not occupy
an FFmpeg processing slot, including under low-resource profiles.

All routes below require the existing upload token or an author session with
`X-Author-CSRF`, and return `Cache-Control:
no-store`. This is the project's offset/checksum protocol, not a tus endpoint.
Paths below are relative to the public `/api` prefix:

| Method and path | Contract |
| --- | --- |
| `PUT /uploads/video-sessions/:id` | Create with a client-generated UUID v4 and JSON `{fields, files}`. An existing project or replacement master is checked before admission and again before registration. Reusing the ID with identical metadata returns the existing session; different metadata returns 409. |
| `GET /uploads/video-sessions/:id` | Read state, phase, file offsets, retention time, recent events, current activity and final/partial result. |
| `GET /uploads/video-sessions/:id/events?after=0&wait=2500` | Read incremental task events. On reset, a sequence gap or completion, fetch the full session. |
| `POST /uploads/video-sessions/:id/retry-processing` | Retry eligible processing or storage. Optional `{messageId}` is a UUID v4. Repeated IDs in the last 64 retry commands return the current session without another run. |
| `POST /uploads/video-sessions/:id/direct` | Request or renew the in-memory direct upload grant for a receiving session. |
| `GET /uploads/video-sessions/:id/files/:index` | Read the confirmed offset and ordered SHA-256 chunk receipts for re-selection verification. |
| `PATCH /uploads/video-sessions/:id/files/:index` | Send `application/octet-stream`, decimal `Upload-Offset`, and hex SHA-256 `Upload-Checksum`. An offset conflict returns 409; invalid length/checksum never advances the offset. |
| `POST /uploads/video-sessions/:id/complete` | Supply `{roots}` for direct media. Validate that every file is complete and durably enqueue once. Return 202 with the same task on repeated calls, including while processing and after completion. |
| `POST /uploads/video-sessions/:id/review-delivery` | Confirm a checked partial or uncertain direct delivery with both attestations above. Idempotent after the decision is stored. |
| `POST /uploads/video-sessions/:id/cancel` | Cancel a receiving, available queued or retryable failed session. If the processor already owns it, read the current state after HTTP 409. Direct cancellation releases the remote originals. Local staging expires on the normal schedule. |

`fields` contains the same string metadata as the legacy multipart form.
`files` is an ordered array of `{field, name, size, type, fingerprint}` entries,
where `field` is `video`, `sdrVideo`, `cover`, or `masterPackage`. Folder names
retain their original relative paths for IMF/HLS resolution; storage filenames
are server-owned. The browser fingerprint hashes the decimal size followed by
the first and last 64 KiB, but is only a selection hint: on resume the client
also checks **every already-confirmed chunk** against the reselected file.
The existing server video/color/package verification still runs before publication.

The browser retries transient network/408/409/429/5xx failures with bounded
exponential backoff and reconciles offsets before resending. It supports pause,
resume and reload recovery. Only the session ID is stored locally, never the
token or video bytes. After reload, use a valid author session or enter the token,
then reselect the original
files when reception is incomplete. If browser storage is unavailable, keep the
displayed task ID for authenticated API lookup. Transfer progress represents
server-confirmed bytes; waiting and processing are separate named states.
Foreground clients long-poll events for up to 2.5 seconds. Older sessions
without event history fall back to a 3-second snapshot poll. Hidden tabs poll
every 15 seconds. FFmpeg percentages and estimates refer only to the current
stage and are omitted if the corresponding measurements are unavailable.

When the initial creation request is explicitly rejected, the browser clears
that pending ID and keeps the files and metadata available for correction.
A lost creation response or an error while resuming preserves the recovery ID.

Sessions transition through `receiving → queued → processing → completed`.
Processing uses the existing bounded media limiter and returns its original
HDR/SDR success or partial-success payload. A full processing queue retains the
uploaded bytes and retries admission. Closing the browser does not cancel a
queued or running job.

After an API restart, receiving sessions keep their confirmed offsets and queued
jobs resume. Processing interrupted **before CMS publication** can restart safely.
The API journals the publication boundary before making CMS writes: a crash or
uncertain failure during those writes becomes `interrupted`, requiring inspection
of the project's existing masters instead of blindly publishing twice. If the
primary master was checkpointed before derivative work, its result is restored
with `processingInterrupted=true`; inspect existing masters before adding SDR.
This is not an exactly-once transaction across the filesystem and Directus.

The private spool defaults to the media directory's sibling
`.private-media/video-uploads`. It must stay outside the public media tree.
To move the spool through Manager, stop the API, copy the private directory including `processing-servers.json`, and keep the old copy for verification. If the parent changes, copy the sibling `video-oss` and `content-archive` outboxes as well. Manager verifies the copies before accepting the path. Keep the final media paths available to any staged OSS delivery. After starting the API, confirm the original session IDs and worker registrations.

Sources and journals are retained for seven days after activity/completion by
default. Queued or running jobs and unacknowledged direct media do not expire.
Cleanup runs every five seconds.
The defaults reserve at most 20 GiB across 32 sessions and allow 8 GiB per session;
`MAX_UPLOAD_BYTES` still limits each source file and the existing image limit
applies to covers. Free disk space is also checked before admission. These bounds
cover the spool, not final source archives, HLS or transcoding output.

Configure `VIDEO_UPLOAD_ROOT`, `VIDEO_UPLOAD_MAX_BYTES`,
`VIDEO_UPLOAD_QUOTA_BYTES`, `VIDEO_UPLOAD_MAX_SESSIONS` and
`VIDEO_UPLOAD_TTL_HOURS` in the API environment. One API process owns a spool,
enforced by a filesystem lock; multiple processes must not share it. An unclean
kill may require up to 30 seconds for the lock to become stale. Container installs
already persist the private-media volume. Separate spool/media mounts are
supported using a file copy when rename cannot cross volumes.

The API's `UPLOAD_REQUEST_TIMEOUT_MS` defaults to 24 hours for legacy multipart
clients, while idle request-body reads expire after 120 seconds. Browser chunk
requests and the Next.js development proxy allow five minutes per chunk.
Nginx templates retain streaming request forwarding, set a 120-second idle body
timeout and reuse upstream connections. Align any additional ingress/CDN limits
with these settings; whole-file legacy uploads still need enough proxy response
time for their upload and processing. No hosting configuration is applied
automatically by changing these example files.

Focused regression checks:

```sh
node --test tests/video-upload.test.cjs
```

`tests/video-upload-browser.cjs` exercises the real Next/API/FFmpeg pipeline with
an in-memory CMS, generated SDR video, a throttling proxy and headless WebKit.
It uses only disposable media and loopback ports 13000, 18055, 18060 and 18061.
Provide an installed `playwright` package (or `PLAYWRIGHT_MODULE`), an optional
`WEBKIT_EXECUTABLE`, and usable `FFMPEG_PATH`/`FFPROBE_PATH` when running it on
another machine. Reports, screenshots and the browser trace are retained under
`test-results/video-upload`; no personal browser profile or Chrome is used.

## Unified OSS content storage

One configuration controls article, album and video storage. Keep the database
for Directus editing, relations and queries; OSS receives uploaded assets,
article Markdown and complete content snapshots with file references. Video
reception and publication stay on the API server. FFmpeg processing can run on
a [registered worker](#remote-video-processing) without any access to OSS.

For local/native development, edit the existing `apps/cms/directus/.env` using
its `.env.example` template. Linux systemd uses the existing
`/etc/video-blog/cms.env`; the API unit points `CMS_ENV_FILE` at this file. The API
imports only storage fields, preserving its own port and service credentials.
Docker reads the same variables once from its existing Compose `.env`. Replace the bucket and credentials; the internal endpoint requires
access to the matching OSS regional network:

```dotenv
STORAGE_LOCATIONS=oss,local
STORAGE_OSS_DRIVER=s3
STORAGE_OSS_BUCKET=example-bucket
STORAGE_OSS_REGION=cn-hangzhou
STORAGE_OSS_ENDPOINT=https://s3.oss-cn-hangzhou-internal.aliyuncs.com
STORAGE_OSS_ROOT=blog_all
STORAGE_OSS_KEY=
STORAGE_OSS_SECRET=
```

The launchers derive Directus category adapters and the API's video/content settings
from these existing fields. OSS is enabled when `oss` is the first storage location. No separate article/album/video credentials or roots need to be maintained.
The category layout is:

```text
blog_all/
  album/
    assets/<file-id>.<extension>
    <album-id>/<revision>/metadata.json
    <album-id>/latest.json
  article/
    assets/<file-id>.<extension>
    <post-id>/<revision>/content.md
    <post-id>/<revision>/metadata.json
    <post-id>/latest.json
  videos/
    assets/<cover-file-id>.<extension>
    <video-slug>/source/...
    <video-slug>/source-package/...
    <video-slug>/sdr/...
    <video-slug>/hdr10/...
    <video-slug>/metadata/<revision>/metadata.json
    <video-slug>/metadata/latest.json
```

HLG and Dolby Vision retain their existing rendition directory names as applicable.
For a new original, article covers and inline images use `oss_article`. Album
SDR/HDR photos and published film scans use `oss_album`. When the same bytes
are uploaded again through either publishing form, the new use points to the
existing Directus file. Its snapshot records that file's actual object key,
which can be under the other category. Eligible legacy originals in the default
`oss` location can also be reused. External project covers use `oss_article`
and video covers use `oss_video`. Directus resolves file IDs
through these adapters, preserving `/api/assets/<id>` links and transforms.
The API verifies the returned storage location; its CMS service account must be
allowed to create/read the `directus_files.storage` field.
Manual CMS file-library uploads retain the existing first `oss` location and flat
root. The CMS launcher registers the category adapters and the API selects them for uploads;
the deployed `oss,local` order and the original `oss`/`local` file records keep
their meaning. No second `OSS_*` credential set or new enable flag is required.

The same reuse works with local Directus storage. The image-reuse schema upgrade
adds the file-size index, reconciliation fields and the relation that commits
article image grants with their post. [API setup and image matching](../apps/api/README.md#reusing-existing-images)

After successful API mutations to articles, albums/photos/renditions and video
projects/masters, a private outbox queues the owning content snapshot. Photo
batches are coalesced. Snapshots include the article Markdown or album photo/order
records or video masters, plus Directus file metadata and OSS object keys. Immutable
revision objects precede the `latest.json` pointer. A failed snapshot keeps its
claimed job for the next retry. An edit arriving during the upload creates a
separate pending job. If Directus saves an article while the outbox cannot
be written, the API returns HTTP 202 with the saved article ID,
`status: "partial"` and `archivePending: true`. The editor keeps the saved ID.
The API retries the queue write when storage recovers. Existing
text and metadata are queued at API startup too. Database editing and page reads
continue to work while a mirror is pending. The authenticated detailed health
response exposes `resources.contentArchive` with the pending job count.
The outbox lives beside the receive spool at `.private-media/content-archive` by
default. Edits to existing records made outside the API are included on the next
API startup; CMS-only deletions are not automatically reconciled into tombstones.

The video API streams bounded multipart uploads (two 8 MiB parts at a time) and
supplies Content-MD5 on each PUT/part so OSS validates transferred bytes. Each
file's size and SHA-256 metadata are confirmed through HEAD before CMS publication.
Segments precede playlists. Conflicting immutable objects are never overwritten.
For the OSS target, the original source/package, HLS tree including verification reports, and successful
manual/automatic SDR renditions are uploaded. Original `/media/...` URLs retain
CMS publication/author checks, Range, HEAD and conditional requests. Keep the
bucket private; playback still passes through the API.

After requested derivative work finishes, the API persists a private cleanup
receipt beside the receive spool (`.private-media/video-oss` by default). A
resumable session also saves the receipt contents in its completion checkpoint,
so a restart can finish the handoff without republishing. Cleanup rechecks the
complete remote publication and each local file's size and SHA-256 before
deletion. A changed or restored local file is retained and reported in the API
log. Failed cleanup retries every minute and after restart. Failed
transfers or uncertain CMS publication retain local files. Fully successful jobs
also release receive-spool bytes while retaining results, offsets and checksums
until the normal task TTL; partial-success jobs retain their source spool.
Processing still needs temporary space for originals, HLS and SDR output. Keep
reception quotas and processing concurrency appropriate for the server.

For uploads, reads, verification and snapshot publication, scope `oss:PutObject`,
`oss:GetObject` and `oss:AbortMultipartUpload` to the shared `blog_all/*` prefix.
The API does not require `oss:DeleteObject` for archival or local cleanup. Explicit
Directus file deletion and image rollback additionally need object-list and delete
permissions for its asset locations. Credentials without those permissions can
retain OSS objects for later cleanup. See [OSS multipart permissions](https://www.alibabacloud.com/help/en/oss/user-guide/multipart-upload)
and [Content-MD5 validation](https://www.alibabacloud.com/help/en/oss/user-guide/data-verification/).

Deploy the updated launchers/API and the API unit with
`CMS_ENV_FILE=/etc/video-blog/cms.env`, run daemon-reload when updating the unit,
then restart CMS and API. Keep the existing CMS environment file readable by the
API service account (the native deployment uses root:video-blog and mode 0640). Docker recreates both services using the
existing Compose file/profile arguments. No database schema or frontend URL
migration is required. Existing local media binaries are not bulk-migrated or
deleted; old flat OSS records remain readable. Keep OSS enabled for reading
evicted assets. Existing configuration backups already include the CMS environment file; no
additional storage environment file is required.

Focused verification from the repository root:

```sh
node --test tests/storage-config.test.cjs apps/api/test/content-archive.test.cjs apps/api/test/directus-client.test.cjs
node --test apps/api/test/video-storage.test.cjs
node --test tests/video-upload.test.cjs
npm run test:content-storage
```

The integration suite uses a real API/FFmpeg pipeline and a disposable CMS/S3 wire
fixture with fake credentials, uploading article images/Markdown, album photos
and video artifacts into the category layout. Its report and service logs are
saved under `test-results/content-storage`. No real bucket is contacted.
`VIDEO_TEST_OSS=true node tests/video-upload-browser.cjs` additionally checks
browser pause/reload/resume and video source eviction with headless WebKit;
screenshots, trace and logs are saved under `test-results/video-upload-oss`.
Both fixture families use isolated Next caches and require localhost listeners.

## Requirements

The project uses npm-provided `ffmpeg-static` and `ffprobe-static` by default. For production, you can install FFmpeg yourself and set absolute paths in `apps/api/.env`:

```text
FFMPEG_PATH=C:/path/to/ffmpeg.exe
FFPROBE_PATH=C:/path/to/ffprobe.exe
```

## Local Commands

```powershell
npm run dev:api
npm run test:api
```

Health check:

```powershell
Invoke-WebRequest -UseBasicParsing http://127.0.0.1:8060/health
```

Local development media files can also be served through the API:

```text
http://127.0.0.1:8060/media/<slug>/<master-type>/master.m3u8
```

The Next.js dev server rewrites `/media/*` to the upload API so local playback works at `http://127.0.0.1:3000`.

## Upload Authentication

### Author sessions

Public paths use the `/api` prefix; the API receives `/author/session`.

| Method | Public path | Contract |
| --- | --- | --- |
| POST | `/api/author/session` | Same-origin `application/json`, exactly `{ "token": "..." }` (1–512 characters, 4 KiB body). Returns `{ expiresAt, csrf, article }` and two cookies. |
| GET | `/api/author/session` | Returns `{ author: true, expiresAt, csrf, article }` or `{ author: false }`. Invalid sessions clear both cookies. Does not renew the six-hour expiry. |
| DELETE | `/api/author/session` | Requires the session cookie, same origin and `X-Author-CSRF`; revokes the current session and clears both cookies. |
| GET | `/api/author/tasks` | Session-only, read-only `{ tasks }` summaries: active/recent video sessions and the latest 16 film jobs. No private file paths or source bytes. |

All responses, including errors, use `Cache-Control: no-store`. Login returns
401 for invalid credentials/payload shape, 429 after ten failed attempts in a
five-minute process-wide window (`Retry-After` is the remaining duration), and
503 for an empty/placeholder upload token. Missing/null/cross-origin mutation
origins, cross-site fetches and invalid CSRF are rejected. Non-JSON login is
415; oversized bodies are 413. `expiresAt` is Unix time in milliseconds.

Sessions are process-local, fixed at six hours, bounded to 16 and rotated on
sign-in. An API restart invalidates all of them. Cookie paths are `/api` for
the HttpOnly identifier and `/` for the readable hint. Both use SameSite=Strict
and Secure over HTTPS. The hint never authorizes an API request. Browser tabs
revalidate after session changes and when becoming visible; no token or CSRF
is placed in persistent browser storage. Publishing routes accept the original
Bearer/token headers or session + `X-Author-CSRF`. Cookie-authenticated writes
require the exact external origin; GET/HEAD may omit Origin but still require
CSRF on protected publishing/preview routes. Explicit invalid manual tokens
never fall back to a session. The standalone task-summary read validates the
session and rejects cross-site requests without requiring a CSRF header.

`article` indicates whether the article API actually inherits `UPLOAD_API_TOKEN`.
An explicitly configured `ARTICLE_API_TOKEN`, even with an identical value, does
not grant article rights to this session. The article placeholder remains
disabled. `/maintenance` remains token-only. Authentication failures do not
automatically replay writes; the user can reauthenticate and retry with their
selected files/text preserved.

Task progress uses server-confirmed upload bytes and the film job's measured
percentage. Video encoding exposes phase only, so the ring is indeterminate
during processing; upload completion is never presented as encoding progress.
The menu polls serially every five seconds while visible and defers checks while
hidden, with a 15-second wake check. Guests do not poll. Completion feedback is
brief and based on an observed task transition.

Author file drops only route and select files, without submitting. A one-item
in-memory handoff survives client navigation; extensions/MIME guide the route,
and the target form/API still own content validation. HEIF/AVIF routing does
not broaden the API's existing accepted image formats or colour requirements.

Run `node tests/create-menu-browser.cjs` for the isolated headless WebKit
acceptance suite (ports 13002, 18057, 18062; reports/screenshots under
`test-results/create-menu`). It uses a disposable CMS and media directory.
`npm run test:api`, `npm run test:web` and `cd apps/web && npx tsc --noEmit -p .`
cover the remaining checks. Media tests require the project's compatible
FFmpeg/FFprobe and working Vulkan configuration.

### Existing token clients

Set `UPLOAD_API_TOKEN` in `apps/api/.env`.

The Service Manager at `/manager/` provides an **Upload tokens** panel for
rotating both managed credentials:

- **Video & albums** updates `UPLOAD_API_TOKEN`, used by video uploads, album
  management, photo uploads, and film-scan jobs.
- **Articles** updates `ARTICLE_API_TOKEN`, or can intentionally share the
  video and album token.

Existing token text is never sent back to the manager page. The page shows a
one-way fingerprint for identification, and saving automatically restarts the
Upload API so the new values take effect. Protect `/manager/` with manager
authentication and/or the Nginx access controls described in the deployment
configuration.

Upload requests must include one of:

```text
Authorization: Bearer <token>
X-Upload-Token: <token>
```

Do not expose `127.0.0.1:8060` directly. Public access should go through Nginx `/api/`.

## Upload Sources

Use one of:

- `sourceKind=embedded` with a video file field named `video`
- `sourceKind=master_package` with folder files named `masterPackage`
- `sourceKind=hls_package` with folder files named `masterPackage`

`sourceKind=hls_package` must include a multivariant `master.m3u8` with `VIDEO-RANGE=SDR|PQ|HLG`. All variants must share the same verified color contract.

### RGB IMF packages

Identification precedes conversion validation. `sourceFormat` in successful or
unsupported-conversion upload responses identifies declared IMF application URIs,
RGB/YCbCr, bit depth, primaries, transfer/range, composition structure and missing
references. SDR/HLG/YCbCr and multi-segment packages can be identified even when
the existing RGB/PQ conversion path rejects them. Missing references mean an
external-reference or incomplete upload, not proof of a valid supplemental IMF.
Resolve preset names and vendor delivery compliance are never inferred.

Dolby evidence is distinguished as linked ISXD declarations, PHDR descriptors
(including a bounded 8 MiB MXF header KLV scan for up to four image assets), or
unlinked Dolby XML sidecars. External MDF inspection recognizes CM4 `dvmd/...`
namespaces and legacy namespace-free CM2.9 roots using version and video structure
within a bounded 64 KiB prefix; frame-wrapped `dvmd-fw/...` remains recognized.
A declaration is not validation of the
per-frame payload. A negative header scan leaves Dolby presence unknown, rather
than claiming its absence. The existing playable HEVC path separately verifies
embedded RPU. These identification paths do not implement Dolby reference
rendering, ISXD/PHDR-to-RPU conversion or full IMF compliance validation.

The bounded `video_masters.source_format` JSON field persists public provenance;
raw source probes and filesystem paths are excluded. Automatic SDR inherits the
original source identity and records whether Dolby metadata was applied to its
conversion. The player's selected output `type`/codec/range remains authoritative
for playback capability checks. Source identity does not upgrade HDR10 to Dolby
Vision. Upload results show source and output separately; the playback page and
Playback Info omit source provenance and source/output comparison sections.

Before deploying this field, run `npm run setup:cms-schema` and ensure the Web
read account can read `video_masters.source_format`. Existing records may be
previewed with `npm run backfill:video-source-formats`, then explicitly updated
with `npm run backfill:video-source-formats -- --apply`. This fills only missing
summaries from saved probe evidence/IMF parents, preserves existing summaries
and playback fields, and does not guess unavailable application or preset data.
Parent provenance is inherited only when source hashes match; an overwritten
parent cannot relabel an older SDR. Run backfill while uploads are paused.
It does not re-encode or re-publish videos. Refresh the video page after the
configured CMS cache interval (or use the existing revalidation flow).

Upload the complete folder as repeated `masterPackage` files with
`sourceKind=master_package`. The API recognizes CPL/ASSETMAP contents and resolves
track files by UUID, including relative paths. Supported compositions have one
segment, one JPEG 2000 RGB image resource, at most one audio resource, no repeats,
and full-range 10/12/16-bit PQ with P3-D65 or BT.2020 primaries. A CPL must declare
component reference levels, display aspect/window, mastering display metadata,
MaxCLL and MaxFALL. Non-square display pixels, missing/ambiguous references,
conflicting stream/CPL metadata, multiple CPLs/segments/resources, split assets,
and unsupported color layouts fail with an actionable `IMF:` error. Export a
flattened composition when those editing features are needed. This is not a full
IMF/PKL compliance or cryptographic asset-hash validator.

For a recognized RGB IMF, the server selects `HDR10 (IMF)` delivery regardless of
the form's master type or copy/transcode selection. It retains the entire source
package in a unique `media/<slug>/source-package/<id>/` directory, including on
overwrite. `file_url` continues to identify the original image MXF; the package
files remain alongside it. The source SHA-256 covers the whole package, so audio
and CPL changes also invalidate stale automatic SDR versions.

The source contract uses CPL-derived RGB matrix/full range and no chroma siting;
YUV validation stays strict. Encoding applies resource entry points/durations,
crops the CPL display window, restores square display pixels, converts P3 to
BT.2020 in linear light, and produces 10-bit limited-range HEVC/AAC MP4 and fMP4
HLS (`VIDEO-RANGE=PQ`). FFmpeg must provide `zscale` and `libx265`. HDR10 output
must preserve the mastering/CLL/FALL values, match the composition's duration,
frame rate and display dimensions, and retain audio before registration. HLS is
then checked against the converted MP4 contract. Partial encodes are removed on
failure; the source package is retained.

Independent Dolby ISXD metadata is **archived, not applied or converted to RPU**.
The result is labeled HDR10, never playable Dolby Vision. The API's
`verification.conversion` reports `intent=imf_rgb_to_hdr10`, the actual filter,
CPL ID, display window and `usesDolbyMetadata=false`. `color-verification.json`
records separate source, converted and output contracts. The normal new-project
SDR workflow runs from the converted, audio-inclusive HDR10 MP4; it requires
libplacebo/Vulkan and does not apply the archived Dolby trims. A supplied SDR
suppresses automatic generation, and existing projects retain the usual append
behavior. SDR failure is reported separately without discarding verified HDR10.

### Paired HDR / SDR and later additions

- The source-video picker accepts one file or two files together. Two embedded sources are sent as two `video` fields; the server identifies exactly one HDR and one SDR from their probed metadata, regardless of order or filename, and infers the HDR master type. Two HDR files, two SDR files, more than two files, or mixing this mode with `sdrVideo`/a package are rejected. Both sources must use copy mode.

- A single HDR upload may include an optional `sdrVideo` file (a browser-deliverable BT.709 MP4/MOV master). Both files use the same project title, slug, description, tags and cover. The SDR is validated before publishing HDR, then packaged in copy mode as an independent manual `SDR` master. It is not an automatic derivative and does not replace an existing master.
- `companionSdr.status=ready|failed` reports the supplied SDR independently. If packaging fails after HDR was saved, HTTP 201 retains the HDR and project; `masters` contains only successfully saved masters. The UI offers an add-SDR link using the returned project ID. Do not resend HDR to recover the missing SDR.
- To add a master later, send `projectId` with the normal source/master fields. Title, slug, description, tags, category, cover and publication state are taken from the existing project and are not modified. `isDefault` defaults to false in this mode. An invalid/deleted ID fails instead of creating another project. Legacy uploads matching an existing slug also reuse its project information.
- `/upload?projectId=<id>` opens the add-version flow. Use [the editor](#editing-an-existing-video) to change existing metadata and sources.
- Automatic SDR generation occurs only when the primary is HDR10, HLG or Dolby Vision, no project existed at upload resolution, and no `sdrVideo` was supplied. Supplying an invalid SDR does not silently trigger auto generation. Existing projects do not automatically regenerate or backfill SDR.
- Multipart file limits apply per file. HDR and SDR may have identical filenames; their temporary and saved source paths remain distinct. No upload token is stored in the URL or browser storage.

## Editing an existing video

Open `/upload?projectId=<id>&edit=1` or choose **Edit an existing video** on the
upload page. These private endpoints accept the upload token or the same author
session and CSRF header as uploads.

- `GET /uploads/video-projects` supports `search`, one-based `page` (20 results and
  `hasMore`), or a single `id`. Each project includes its cover ID, metadata and
  versions. A version includes its ID, type, processing mode, label, playback
  eligibility and default flag. Only Bilibili versions expose an editable `url`.
- `PATCH /uploads/video-projects/:id` accepts partial multipart or JSON changes.
  Use `title`, `category`, `description`, comma-separated `tags`, `published`,
  `removeCover`, an optional multipart `cover`, `versions` and `defaultMasterId`.
  Keep the slug unchanged. Send `versions` as an array (JSON text in multipart).
  Each edit names an existing version ID and a new `label` and/or Bilibili `url`.
  A nonzero default must be playable on this project. Zero restores automatic
  selection. Omitting a field preserves it. A successful edit returns the
  refreshed `project`.
- For a replacement file, send `projectId`, `replaceMasterId` and a single source
  of the same master type through the normal file upload flow. It rechecks the
  target after processing and preserves the version ID, name, order and default.
  Changing between an embed and a local stream uses a new version set as default.

For example, this edit renames a video, changes part and selects the edited version.

```json
{
  "title": "Camera study",
  "versions": [{ "id": 19, "label": "Main cut", "url": "https://www.bilibili.com/video/BV1B7411m7LV/?p=2" }],
  "defaultMasterId": 19
}
```

The Web and API service accounts must be able to read versions by
`video_masters.project_id`. An HLS-only rule requiring `verification_status=ready`
would hide Bilibili rows, which have `status=ready`, `type=custom`,
`processing_mode=bilibili`, a canonical `file_url` and null `verification_status`.
Keep the CMS private. The API account also needs permission to create and update
projects and versions through the `video_projects.masters` relation. The API only
changes submitted versions belonging to the selected project.

## Upload Example

```powershell
curl.exe -X POST http://127.0.0.1:8060/uploads/videos ^
  -H "Authorization: Bearer local-upload-token" ^
  -F "video=@D:\path\to\exports\test-video-sdr.mp4" ^
  -F "cover=@D:\path\to\exports\test-cover.jpg" ^
  -F "title=Test Video" ^
  -F "slug=test-video" ^
  -F "description=Uploaded from the API" ^
  -F "masterType=sdr" ^
  -F "label=SDR" ^
  -F "published=false" ^
  -F "isDefault=true" ^
  -F "mode=copy"
```

For Dolby Vision, export a Dolby Vision HEVC master from DaVinci Resolve and upload with:

```text
masterType=dolby_vision
mode=copy
```

Embedded HDR10, HLG, and Dolby Vision masters must use `mode=copy`. The API rejects arbitrary HDR transcode requests because they can strip HDR metadata, alter primaries, or remove Dolby Vision RPU data. Recognized RGB IMF packages use the dedicated conversion path described above.

The API will package copy-mode uploads as fMP4 HLS under:

```text
media/<slug>/dolby-vision/master.m3u8
```

Directus `video_masters.hls_url` will be:

```text
/media/<slug>/dolby-vision/master.m3u8
```

### Automatic SDR Derivative

New-project HDR uploads without a supplied SDR automatically generate a second, verified SDR master after saving the original. This applies to embedded files, master packages, and verified HLS packages. HDR originals still require `mode=copy`; the internal SDR conversion is a separate operation.

All HDR derivatives require `libplacebo` and working Vulkan, using dynamic peak detection, BT.2390 tone mapping and perceptual gamut mapping. Verified Dolby sources apply embedded RPU metadata. The output is H.264 8-bit BT.709 limited-range video with AAC audio, plus an SDR MP4 download and fMP4 HLS playlist carrying `VIDEO-RANGE=SDR`.

For Dolby Vision requests, `isDefault=true` makes the generated SDR the default after successful conversion. With `isDefault=false`, the existing default is preserved; an SDR default is assigned if none exists. Automatic derivatives are identified by source master ID and conversion intent, so a manually uploaded SDR with the same label is preserved.

Responses retain the existing `master`, `hlsUrl`, `probe`, and `verification` fields for the original master, and add:

```json
{
  "masters": ["<original master record>", "<SDR master record>"],
  "sdrDerivative": {
    "status": "ready",
    "master": "<SDR master record>",
    "hlsUrl": "/media/<slug>/sdr/<version>/master.m3u8",
    "fileUrl": "/media/<slug>/sdr/<version>/sdr.mp4",
    "colorContract": "<verified SDR color contract>",
    "verification": "<SDR verification and conversion details>"
  }
}
```

These string placeholders represent objects. When automatic conversion is not requested, `sdrDerivative` is `null`. If automatic SDR processing fails, HTTP `201` still confirms that the original was saved, `sdrDerivative` instead contains `status: "failed"`, `error`, and optional `verificationErrors`, and `masters` contains only the original. Clients must inspect that status before reporting that both versions are ready. Supply a manually prepared SDR using the returned project ID; uploading HDR to the now-existing project does not automatically retry conversion. `companionSdr` is null unless a paired SDR was supplied.

`VIDEO_SDR_PROCESS_TIMEOUT_MS` controls the encoding timeout (default `3600000`). Allow enough reverse-proxy time for both upload and processing. The API registers SDR only after conversion and HLS verification succeed.

### Processing capacity

After multipart reception, video uploads share a bounded processing queue. By default,
`VIDEO_PROCESS_CONCURRENCY=1` allows one pipeline (probe, packaging, verification and
optional SDR conversion) at a time. `VIDEO_PROCESS_MAX_PENDING=4` bounds waiting
uploads; `VIDEO_PROCESS_QUEUE_TIMEOUT_MS=60000` bounds their wait. A full or expired
queue returns HTTP `503` and removes temporary uploads; retry the upload later.
`VIDEO_PROCESS_TIMEOUT_MS=3600000` supplies a per-process deadline for ordinary
FFmpeg/FFprobe work. Film-scan and SDR conversion retain their explicit deadlines.
These limits apply to each API process, so account for worker count when deploying.

## Stored Output

Single-file and package archives use separate paths.

```text
media/<slug>/source/<uploaded-file>
media/<slug>/source-package/<archive-id>/<original-relative-path>
```

For zero or one audio track the generated HLS layout is

```text
media/<slug>/<master-type>/<version>/master.m3u8
media/<slug>/<master-type>/<version>/media.m3u8
```

For multiple audio tracks, the same master references `media_0.m3u8`
for video and `media_1.m3u8`, `media_2.m3u8` and subsequent playlists for
the audio tracks. Imported HLS packages can retain their own nested layout.
Use the following Directus fields to resolve the actual paths.

```text
video_projects.cover_image
video_masters.hls_url
video_masters.file_url
```

## Color Contract Gate

The API hard-fails with HTTP `422` when the source or output color contract is incomplete or changes during packaging.

Required verified fields:

- `color_primaries`
- `color_transfer`
- `matrix_coefficients`
- `color_range`
- `pixel_format`
- `bit_depth`
- `chroma_location`
- `hls_video_range`

HDR primaries are normalized as:

- `bt2020` -> `BT.2020`
- `smpte432` -> `P3-D65(smpte432)`
- `smpte431` -> `DCI-P3(smpte431)`

HDR10 requires `smpte2084/PQ`, 10-bit or higher, mastering display metadata, and MaxCLL/MaxFALL. HLG requires `arib-std-b67/HLG` and 10-bit or higher. Dolby Vision requires copy/remux, a supported single-layer embedded configuration, decodable RPU metadata and a nonempty RPU bitstream. Sidecar-only and enhancement-layer sources are rejected. RPU counts/hashes and static HDR metadata must match after packaging.

Successful responses include `colorContract` and `verification`. Failed color checks include `verificationErrors`.

SDR `mode=transcode` accepts tagged SDR inputs (including non-AVC and higher bit
depths), performs explicit color conversion, and validates against the output
BT.709/limited/H.264/yuv420p target. `mode=copy` retains strict source/output equality.
Use matching recent FFmpeg and FFprobe builds: stream flags alone cannot replace
frame-level Dolby metadata parsing. Vulkan availability must be tested under the
same service account used by the upload API.
