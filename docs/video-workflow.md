# Video Workflow

## Public playback support

`/support` serves the standalone HTML/CSS/JavaScript guide in
`apps/web/public/support/` through a frontend rewrite. It bypasses the App Router
layout and performs no API/CMS requests. Home links to it directly below Info;
both CMS and local About pages provide the same document link. The guide is a
route map: the playback line (P1–P6) and the color line (C1–C6) share one
network across three ownership zones (server, web player, browser and system)
and interchange at probe, packaging, decode and display. Its twelve stops are
read as one ride, and native scrolling drives a marker along the pinned map with
an in-car display of the current and next stop; phones and short windows show
the map once in flow, then a pinned route strip. Metadata definitions, format
conditions and troubleshooting link back to stops by station code. Reduced
motion moves the marker only between stops. Each stop also has a station
figure (`figures.js`): computed where a formula exists (CIE 1931 primaries,
PQ/HLG curves, limited/full ranges, and the BT.2020 → BT.2390 EETF → BT.709
colour volume for the SDR branch), labelled illustrations otherwise, plus an
opt-in local `decodingInfo()` check at device selection. Existing
`#playback-*`/`#color-*` anchors stay valid, and `#playback` / `#color` open the
first stop of each line.
Keep its explanations aligned with the implementation below.
Run `node tests/support-browser.cjs` for an isolated production build and headless
WebKit checks, including unavailable backends and JavaScript-disabled reading.

## Manual HLS Workflow

1. Export video masters from DaVinci Resolve or another editing tool.
2. Create SDR, HDR10, HLG, Dolby Vision, or custom versions as needed.
3. Package each version as HLS without changing the verified color metadata.
4. Copy each HLS folder into the Windows server `media` directory.
5. Create a video project in Directus.
6. Add one video master record per playback version.
7. Publish the project and verify playback on the frontend.

## Example Media URLs

```text
/media/night-city/sdr/master.m3u8
/media/night-city/hdr10/master.m3u8
/media/night-city/hlg/master.m3u8
/media/night-city/dolby-vision/master.m3u8
```

## Metadata Expectations

Every playable master must pass color contract verification before it is published. The upload API stores the verified source and output probe data, then only marks the master as ready when the contract is unchanged.

HDR10, HLG, and Dolby Vision masters must include:

- `codec`
- `color_primaries`
- `color_transfer`
- `matrix_coefficients`
- `color_range`
- `pixel_format`
- `chroma_location`
- `bit_depth`
- `resolution_width`
- `resolution_height`

HDR color primaries may be:

- `bt2020` -> `BT.2020`
- `smpte432` -> `P3-D65(smpte432)`
- `smpte431` -> `DCI-P3(smpte431)`

HDR10 must include mastering display metadata and MaxCLL/MaxFALL. HLG must use `arib-std-b67`. Dolby Vision must contain an embedded configuration and actual decodable RPU; a sidecar alone is not a playable Dolby Vision master.

With one ready master the player loads its HLS directly. With alternatives it checks the display and exact codec/range configuration, preferring supported HDR and falling back to verified SDR. Manual choices take precedence over pending detection.

Shaka Player receives only HLS masters with a manifest and `verification_status=ready`. Bilibili versions use the separate official player and keep a null verification status.

## Automated Upload Workflow

For file-backed versions the processing server and storage target are independent.
An optional [video worker](../deployment/video-worker/README.md) runs FFmpeg and
FFprobe without access to the CMS. The primary verifies and publishes the output.
Bilibili URLs and cover images are never sent to the worker.

The upload form supports Bilibili BV links and file-backed versions. A link can
be previewed before saving and plays in the official iframe. The viewer sees a
single row of version labels when embedded and uploaded versions coexist. Switching
between the iframe and HLS unloads the previous player. The iframe does not expose
its current position to the host, so playback position is preserved only between
HLS masters. Platform links never enter HDR probing or verified SDR fallback.
See [storage targets and schema upgrade](upload-api.md#video-versions-and-storage-targets) and [editing an existing video](upload-api.md#editing-an-existing-video).

For a project with both HLS and Bilibili versions, copying a timestamp includes
the active HLS master ID, for example `?t=42&master=7`. If the ID is absent or
the master is no longer playable, the player selects an available HLS version
automatically. A regular page link opens the project's default version.

The browser uses resumable upload sessions, then a persistent background job;
see `upload-api.md` for the session endpoints, limits and restart behavior.
Scripted clients can continue using the legacy multipart upload API:

```text
POST /api/uploads/videos
```

The backend stores the source file under `media/<slug>/source/`, generates or copies HLS under `media/<slug>/<master-type>/`, verifies the output, and writes `video_projects` plus `video_masters` records to Directus.

The generated HLS root playlist is `master.m3u8`. The primary video playlist is
`media.m3u8` or `media_0.m3u8` for separate audio renditions. The root playlist
must include `VIDEO-RANGE=SDR|PQ|HLG`.

In `mode=copy`, the HLS playlist indexes both SDR and HDR fMP4 fragments.
FFmpeg omits the local DASH `sidx` to preserve relative presentation times
across open-GOP boundaries. HDR masters, including custom-labeled Dolby Vision,
also retain the initial B-frame preroll found in variable-frame-rate iPhone
captures. Profile 5 preserves an explicit `colr` with unspecified 2/2/2
values through remuxing. An explicit matrix must agree with IPT-PQ-C2.

For newly packaged fMP4 video the muxer derives sample durations from successive
decode times. The API checks relative packet presentation times against the
source before decoding every copied frame. It measures segment durations from
the presentation timeline and shares one positive target duration across the
video and audio playlists. It marks copied segments independent only after
confirming IDR starts and checking for leading pictures. See
[RFC 8216 §4.3.5.1](https://www.rfc-editor.org/rfc/rfc8216.html#section-4.3.5.1).

For SDR HEVC with leading pictures the first variant remains the original
video stream. The same master also offers a closed-GOP H.264 variant under
`avc/media.m3u8` for clients that lose their position when seeking. This adds
an encode, a reference comparison and more storage. It requires libx264 and
the appropriate SDR conversion filter. The player prefers AVC on MSE-only
clients and HEVC on devices with native HLS and HEVC support.
Separate audio renditions are shared. Existing published files are unchanged.

Before computing delivery checksums, the packager replaces only empty video
`sdtp` tables with equal-size padding in newly generated init files and restores
the source display matrix on stream copies. It rejects copies that expose
frames hidden by the source edit list. HLS audio inputs below 24 kHz use
48 kHz AAC output. The sync check only compensates for AAC priming when the
measured waveform delay agrees.

HLS declarations are derived from the packaged streams: AVC/HEVC profile, constraints, tier and level come from their decoder configuration/SPS; AAC object types come from AudioSpecificConfig or a recognized probe profile. Video-only masters do not declare audio. Generated HLS includes the first video stream and all source audio tracks. Multiple tracks become separate HLS audio renditions. When the player exposes two or more compatible tracks, viewers can choose **音轨** in the playback bar. Switching audio keeps the current master and playback position. Prepackaged HLS retains its rendition groups and rebases their local URIs when the root playlist moves. Every variant and referenced rendition must have nonempty local media files and valid groups before the master becomes ready; unsupported or incomplete codec configurations fail verification. The verification report records each variant's resulting declarations.

For local FFmpeg/ffprobe reads, temporary playlists resolve local references without HTTP cache query parameters; the original playlists are unchanged and the temporary files are removed afterward. HLS-to-SDR conversion reads the root playlist so external audio renditions remain available to the encoder.

Dolby Vision, HDR10, and HLG uploads must use `mode=copy` to avoid stripping or re-encoding color metadata. Prepackaged HLS uploads use `sourceKind=hls_package` and must include a multivariant playlist with `VIDEO-RANGE`.

## Paired Uploads and Automatic HDR SDR Version

Upload HDR with an optional matching SDR file to create two masters with one set of project information. From a video's page, choose "添加播放版本" / "补充 SDR 母版" to add a version later; the upload page also searches existing projects after authentication. Adding a master preserves project information and the existing default unless explicitly changed.

Only new-project HDR10, HLG and Dolby Vision uploads without a supplied SDR attempt automatic SDR conversion. The original HDR stream is copied and verified first; conversion never modifies it. A supplied SDR is kept as a manual master and suppresses automatic conversion.

- All HDR derivatives use `libplacebo` with Vulkan, `peak_detect=true`, `tonemapping=bt.2390`, and `gamut_mode=perceptual`. Peak analysis uses a 20-frame smoothing period with scene-cut thresholds 1/3. Output is BT.709 limited-range 8-bit H.264/AAC; wide-gamut colors are compressed rather than individually clipped. Missing filter/device support fails the derivative and preserves the original; there is no silent fixed-Hable fallback.
- Verified single-layer Dolby Vision Profiles 5 and 8.1/8.4 apply embedded RPU via `apply_dolbyvision=true`. Enhancement-layer/FEL reconstruction and sidecar injection are not supported: those sources must be exported as a supported single-layer delivery master first. This is an adaptive web rendition, not Dolby reference-renderer/trim certification.
- The SDR MP4 and fMP4 HLS are stored in their own versioned directory under `media/<slug>/sdr/`. The generated record has `is_derivative=true`, `derived_from_master_id`, and the conversion filter and intent. Its file URL points to the SDR MP4, while its source probe/hash identify the original master.
- Both the converted MP4 and packaged HLS must pass SDR color checks before registration. The original color-preservation gate remains strict; intentional conversion is recorded separately in `color-verification.json`.
- `isDefault=true` makes an automatically generated SDR the default once it is ready. For paired uploads it applies to the primary HDR master; the supplied SDR is added without changing that default. Later additions default to preserving the existing default. Manually uploaded SDR records are never overwritten by automatic derivatives.
- Browser uploads enqueue processing after all chunks are confirmed. The form
  distinguishes receiving, waiting, processing, success and partial failure,
  and can recover a task after navigation. Legacy multipart requests still wait
  for SDR processing. `VIDEO_SDR_PROCESS_TIMEOUT_MS` bounds encoding (default one
  hour); legacy proxy timeouts must allow the full upload and processing duration.

The player exposes both verified masters. Manual switches preserve playback position and whether playback was active. If Dolby Vision fails to load or decode, the player automatically selects its paired verified SDR, or another verified SDR if needed. SDR failure stops with a retry action; it cannot loop back to HDR.

If automatic SDR encoding or verification fails, the original HDR remains saved and playable. The upload response includes `sdrDerivative.status=failed` and an error, and no unverified SDR record is published. Add a manually prepared SDR to that project to recover. A supplied SDR that fails after HDR registration instead reports `companionSdr.status=failed`. Existing projects are not automatically retried or retroactively converted.

When an overwrite changes the source hash, the previous automatic SDR is quarantined until regenerated, so playback cannot silently fall back to an older edit.

## Verification contracts

The upload result displays the source master separately from the generated
playback version. The playback page omits this comparison, and Playback Info
shows stream technical details and device capabilities without source provenance.
`source_format` is a bounded public identification
record; it never contains raw probes, archive paths or XML. The player continues
to make capability/fallback decisions from output codec, range and `type`, not
from the original IMF or its Dolby metadata declarations. Declared/unlinked
Dolby metadata is explicitly unvalidated, and conversion-use information is
separate from whether the output contains RPU. Upload source information without
evidence is marked as unrecorded; see `upload-api.md` for schema/backfill rollout.

RGB/PQ IMF folders are an explicit archive-to-delivery exception to copy/remux.
The uploader recognizes CPL/ASSETMAP, resolves image/audio UUIDs and reads full
range, primaries, PQ, display window, edit points and HDR static metadata. It
converts supported single-segment compositions to verified HDR10 HEVC/AAC HLS,
with a separate source/converted/output report and immutable source package.
The upload form and result identify this as HDR10; independent Dolby metadata
is retained only in the archive. Automatic SDR uses the converted HDR10 with
audio. See `upload-api.md` for supported structures, dependencies and limits.

Copy/remux compares dimensions, codec, pixel format, bit depth, primaries, transfer,
matrix, range, chroma location and static HDR metadata values. Dolby verification
requires a supported embedded configuration, decoded frame metadata and actual
RPU NAL payloads. The entire HEVC stream is scanned with bounded memory; RPU count
and SHA-256 must survive packaging unchanged. Each copied video variant is checked.
Frame metadata sampling covers the first 32 packets; RPU hashing covers the full
stream. Sidecar profiles never replace missing stream evidence.

HDR verification records the selected ISO video sample entry (including nclc/nclx and
amve), the elementary stream's first coded picture, the demuxed stream, and the
sampled decoded frame descriptions in the version's `color-verification.json`.
The report identifies each fMP4 initialization map and its byte range when present.
An implicit media byte offset follows the previous media segment across map
changes. MPEG-TS initialization maps carry program tables and have no ISO video
sample entry.
Conflicting color declarations include the original values in the validation error.
A copied source amve must survive in the output sample entry, with the same
ambient illuminance and chromaticity. This matters for camera HLG and Dolby
Vision P8.4. Earlier verification reports can lack this evidence.

SDR transcoding validates tagged SDR input separately from its BT.709/H.264/8-bit
output target. `zscale` explicitly converts range, matrix, transfer and primaries
in floating point with dithering. Intentional codec/depth changes are permitted;
HDR input must use the HDR upload route rather than being retagged SDR.
Wide-gamut SDR (P3/BT.2020 primaries) uses libplacebo perceptual gamut mapping
without HDR peak detection or inverse tone mapping, instead of clipping via a matrix.

## Automatic playback selection

Only multiple ready masters need automatic ranking. The display's HDR media
query is a prerequisite for automatic HDR preference in that case.
The player reads each candidate master's first HLS variant's exact CODECS (Dolby supplemental
codec where present), VIDEO-RANGE, resolution, frame rate and bandwidth, then
queries MediaCapabilities with gamut and transfer. Native HLS uses `file` checks;
MSE uses `media-source` checks. Unsupported/unknown/unsmooth results or a five-second
selection deadline fall back to verified SDR. Among supported HDR masters, the
explicit HDR default is preferred, followed by Dolby Vision, HDR10 and HLG.
A pending probe cannot override manual selection. Fatal playback errors retain the
paired SDR fallback; an SDR error never loops back to HDR. Reported capability is
not a measurement of monitor calibration, actual luminance or visual fidelity.

## Same-master display comparison

Playback Info reports Shaka's observed load mode after loading and the page's
requested display limit. Shaka's MSE path uses the Dolby fragments' encoded
timestamps so a paused time link lands on the source frame. On supported browsers,
switching between the system range (`no-limit`) and standard range (`standard`)
changes the CSS of the same video element. Playback position, audio selection
and pause state stay with it.
PiP, remote playback and video-only system fullscreen identify their own
presentation surfaces. Actual Dolby processing and screen luminance need terminal
evidence. The display limit is independent of the encoded SDR derivative.

## Local verification (2026-10-14)

- API: 122 tests passed, including real Vulkan/libplacebo pixel tests, single-layer
  Profile 5/8 synthetic RPU fixtures, remux hash equality, stripped-RPU rejection,
  static metadata changes, and an independently calculated BT.601-to-BT.709 red patch.
  A subsequent wide-gamut SDR regression also passed, with the two related SDR
  conversion tests rerun after that addition.
- Web: 118 tests passed; TypeScript and production build passed with a disposable CMS.
- Browser: an isolated instance of the actual player confirmed automatic HLG selection
  and that a delayed affirmative HDR capability response cannot override manual SDR.
  Capability responses were controlled test inputs; this does not certify a display.
- GPU execution used local FFmpeg 9.0.2/libplacebo 7.360.1 with MoltenVK on Apple M3 Max.
  Windows was not deployed or modified. Its FFmpeg 8.1.1/Vulkan smoke test was supplied
  separately by the user; service-account and calibrated-display acceptance remain
  deployment checks. Existing unrelated UI static-audit findings were not refactored.
