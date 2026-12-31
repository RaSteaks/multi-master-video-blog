---
version: alpha
colors:
  primary: "#7A7A7A"
  background: "#0C0E10"
  surface: "#161A1E"
  overlay: "#252C34"
  text: "#E2E8EE"
  secondary: "#9AAABB"
  muted: "#7C8B9C"
  surfaceRaised: "#1E2328"
  surfaceStrong: "#1A1F24"
  line: "#222A32"
  accentSecondary: "#4890C2"
  danger: "#D45252"
  dangerText: "#E87878"
  dangerFill: "#B23A3A"
  warning: "#D4922A"
  success: "#3DA87A"
  liquidBase: "#000000"
  liquidDefault: "#82868A"
  lineLight: "#2C3840"
  supportBody: "#C4CED8"
  supportTrackAhead: "#5D6B7B"
  supportLabelAhead: "#8A98A6"
  supportZoneA: "#13171C"
  supportFocus: "#86B8DC"
  supportLinePlayback: "#D9A35E"
  supportLineColor: "#74C290"
  white: "#FFFFFF"
  textReading: "#B6C4D2"
  scrim: "#050607"
  masterDotSdr: "#7A8A96"
  masterDotHdr10: "#5C6E7C"
  masterDotHlg: "#596878"
  masterDotDolby: "#4A5A68"
  masterDotCustom: "#3E4E5A"
  toolToneMid: "#A9B3BD"
  toolToneLow: "#737D88"
  darkroomAmberBase: "#D7A052"
  darkroomAmber: "#E4B675"
  darkroomGold: "#F0B86D"
  darkroomRose: "#EFA49A"
  darkroomCopper: "#C98945"
  darkroomCyan: "#48B8D7"
  darkroomCyanLight: "#82DEF0"
  darkroomIce: "#E9F8FF"
  darkroomGreen: "#83D5A8"
  splatInk: "#CAD8E2"
  splatBlack: "#050708"
typography:
  sans:
    fontFamily: 'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
  mono:
    fontFamily: '"JetBrains Mono", "IBM Plex Mono", ui-monospace, Consolas, monospace'
rounded:
  xs: 2px
  sm: 4px
  md: 6px
  lg: 10px
  panel: 16px
  glass: 20px
  card: 24px
  pill: 999px
  profile: 32px
  swatch: 8px
  preview: 4px
  supportPlate: 10px
  supportControl: 6px
  supportSign: 0.6em
---

# Reference Room design context

## Overview

This Chinese-language media blog uses a restrained dark reference-room visual
identity. Appearance settings are a compact utility panel, with immediate preview
and browser-local preferences. Preserve the existing typography and layout.
Visitor-facing copy, status messages and screen-reader labels are Chinese; format
and standard names (SDR, HDR10, HLG, Dolby Vision, PQ, BT.2020) stay as the source
labels.

## Colors

The runtime CSS variables in `apps/web/src/app/globals.css` are canonical.
Surfaces use `--background` (#0C0E10), `--surface` (#161A1E), and
`--surface-overlay` (#252C34). Primary text uses `--text` (#E2E8EE), with
`--text-secondary` (#9AAABB). Global accent overrides remain separate from liquid
background preferences. The liquid surround always stays pure black (#000000);
HSV and saved colors affect only the flowing blobs, without white mixing.
Black dye blends into the black surround; the default dye is neutral gray.
WebGL composites dye onto opaque black before browser blur/compositing.
Controls retain their dark surfaces and readable labels. Hairlines use
`--line-light`. Text a reader must read meets 4.5:1: `--text-secondary` for
navigation, descriptions and empty states; `--muted` (#7C8B9C, 4.5:1 on the
background, surface and raised surface) is the quietest text role, for captions
and counters only. Header links use `--text-secondary` so they hold 5.4:1 over the
brightest liquid blob. The standalone `/support` snapshot adds support-only roles:
a softer body-copy reading tone, dimmed track and label tones for the route ahead,
one raised zone fill, and a single focus blue reserved for "you are here". Colour is
otherwise allowed in only two roles: line identity (amber playback line, green
colour line, as on a transit map, always paired with line form) and colour that is
itself the data in the station figures, shown as labelled sRGB approximations.

Repeated colours go through the `:root` tokens in `globals.css`, never literals:
every white overlay is `rgb(var(--white-rgb) / α)` (hairlines, glass highlights,
hover fills), scrims use `--scrim-rgb`, long-form text on glass `--text-reading`, and
the master dots and page-tool tones have their own named greys. The album
contact-sheet and darkroom interface keeps its safelight palette (`--darkroom-*`:
amber, gold, rose, copper, cyan, ice, green) and the 3DGS viewer its ink and black
(`--splat-*`); these stay inside those features. A colour used once may stay literal
in its rule. Radii use the scale: `--radius-xs` 2px for hairline marks through
`--radius-profile` 32px for the home profile card.

## Typography

Use the existing `--font-sans` and `--font-mono` families. No font files ship with the
site: Inter and JetBrains Mono apply where installed, otherwise each platform's UI
and monospace faces; the stacks name PingFang SC, Hiragino Sans GB, Microsoft YaHei
and Noto Sans CJK SC so Chinese resolves the same way on every platform. Chinese
labels describe actions; HEX, dates, counts and numeric readouts use the monospace
family with tabular figures. Do not introduce fonts for individual settings; the
exceptions are printed matter on the home desk and the author-only `/write` editor (below).

Chinese text is never set below 12px (0.75rem) on public pages, and display
headings keep near-zero tracking (-0.01em), because CJK glyphs fill their em square.
Headings carry no kicker or eyebrow label above them: a list title is followed by a
one-line lead, and a detail title by its meta line (category, dates, counts).
Quotations use indent and a hairline, never italic, since Chinese faces have none.
Article and video titles are set phrase by phrase (`TitlePhrases`): a line breaks after
Chinese clause punctuation (：，、；！？ and ——) rather than stranding a single word.

## Layout

The appearance panel keeps its existing width, viewport-bounded vertical scroll,
and mobile placement. Background precedes Color and is initially selected.
Liquid settings use a three-column grid: one protected default plus five custom
slots. Disclosure expands HSV controls inside the existing scroll area.

## Elevation & Depth

Reuse the existing near-opaque dark panel, fine borders and focus outlines.
Default liquid rendering preserves the original video gray layers and grain.
Six softly separated dye sources cover the surround; smaller source radii and
balanced injection preserve black gaps. The CSS fallback also uses six blobs,
while reduced motion retains one static blob.

## Shapes

Reuse the existing rounded input and panel geometry; swatch controls use 8px
corners and inset preview chips use 4px corners. On `/support` the map plate, the 6px
readout controls and the em-relative station signs use the `support*` radii.

## Components

- `/support` is a standalone, Chinese-language static technical guide in
  `apps/web/public/support/`, served by a frontend rewrite without the CMS-backed
  layout. Its CSS snapshots the reference-room surface/text/font tokens above;
  it deliberately has no live appearance settings or remote dependencies.
  It is a route map: one inline SVG network over three ownership zone bands
  (服务器 and 网页播放器 are this site's code; 浏览器与系统 is decided by the
  platform), alternating the `supportZoneA` fill with the page background. The
  playback line (P1–P6) is a solid stroke, the colour line (C1–C6) a hollow double
  rail, the SDR branch dashed and the fallback dotted; the lines interchange in
  pills at probe, packaging, decode and display. One ride order, P1 P2 C1 P3 C2 C6
  P4 P5 C3 C4 C5 P6, makes C6 a spur trip that returns to the main line. Line
  identity pairs form with hue: the playback line in `supportLinePlayback`, the
  colour line and its SDR branch in `supportLineColor`. State is brightness: passed
  spans light in their line's hue and stations turn bright, those ahead stay in
  `supportTrackAhead` / `supportLabelAhead`, and `supportFocus` is reserved for the
  current stop, its ring, the trail and the marker. Station signs (2px rounded
  rules in the line's hue, double for colour, dashed for SDR; the current stop's
  sign turns `supportFocus`) are the page-wide numbering system in
  stop headings, the readout, the ticks and the metadata, format and
  troubleshooting cross-references, which all ride to their stop. Scroll drives the
  marker: it holds for the first half of each stop, then eases along the real leg;
  an interchange pill takes the accent during its transfer, and a terminus runway
  lets the train reach 屏幕 while the map is still pinned. The in-car readout under
  the map shows current and next stop, 12 ticks drawn in each stop's line form, and
  上一站/下一站 buttons. Desktop pins the map plate with the readout beneath; windows
  761–860px tall fold the readout label, 561–760px tall tighten insets to a two-line
  readout, and a map drawn below 80% scale enlarges its labels up to 1.25× from JS.
  At ≤860px wide or ≤560px tall the whole map sits once in flow with codes only,
  then the readout pins under the header as a route strip; wide-but-very-short
  windows centre a 720px column. Reduced motion moves the marker only between
  stops; without JavaScript the full static map and every stop remain readable.
  Legacy `#playback`/`#color` anchors open P1/C1, and cached stop geometry keeps the
  scroll callback free of layout reads. Each stop also carries one station figure
  (`figures.js`, canvas on the `supportZoneA` plate, 16:9 / 16:11 / 2:1 desktop,
  4:3 or 1:1 on phones; P1/P5 5:2, P6 2:1) in the reading column, scrubbed by its
  own scroll position: it starts only once the whole plate is inside the readable
  window (below the header, or below the pinned strip on phones) and finishes as its
  top is about to leave, over at least 200px of scroll, so every frame plays fully
  in view. Figures are drawn in the map's grammar: `--text` for what is current
  or resulting, `--secondary` for references, `supportTrackAhead` for ghosts and
  what is not yet reached, dashed only for the SDR branch, dotted only for fallback,
  and `supportFocus` only for the playhead, in-flight work and the current step.
  Hue appears in figures only where colour is the data: the C1 horseshoe fill (36%
  over the plate), the C5 sample dots and the C6 edges coloured by RGB position, all
  computed as sRGB approximations (out-of-gamut chromaticities desaturated toward
  white at full brightness) and labelled as such in their captions. Coloured marks
  (dots, edges) also get a luminance floor mixed toward white so even sRGB blue
  keeps 3:1 on the plate; grey reference lines over the C1 fill carry a dark casing.
  Canvas colours read the CSS tokens with identical fallbacks, because WebKit may
  run the deferred script before custom properties resolve. Where a formula exists
  it is computed: CIE 1931 xy locus and primaries (C1, C5), ST 2084 and BT.2100
  HLG with the display-peak system gamma (C4, peak slider), limited/full code-value
  mapping (C3), and the C6 volume: a BT.2020 RGB cube at 1000 cd/m² in ICtCp,
  BT.2390 EETF to 100 cd/m² with chroma scaled by I, then a simplified constant-I
  desaturation into BT.709 (labelled as not libplacebo's mapping), framed so the
  whole 1000 cd/m² source stays on the plate with a luminance ruler outside the
  solid; drag or arrow keys rotate it and the canvas is a labelled slider. P4 follows
  `selectAutomaticMaster`: HDR report, candidate ranking, then first variant and
  decodingInfo() per candidate until one passes. Upload chunks, probe,
  packaging cut points, verification layers, decode paths and fallback timelines are
  illustrations whose captions say so. P4 can run this device's matchMedia and
  decodingInfo() with example configurations, only on request and without network
  requests. A figure's status line has a fixed height so scrubbing never shifts the
  page; reduced motion shows each figure's final frame; without JavaScript the
  figures stay hidden and the text carries every fact. Native disclosures hold format details and
  troubleshooting. Home places Support immediately below About; both About render paths
  link to it, and the player links its HDR warning to `#playback-select` and its SDR
  fallback notice to `#playback-recover`. `data-native-navigation` keeps these
  document links outside route wipes.

- The `/project` laboratory reuses the reference-room palette and type. Its default,
  自由网格 (`grid`), sits alongside six author-owned templates: catalogue/exhibit,
  mosaic, alternating, masonry, groups and dual feature. Above 960px 自由网格 is a
  12-column grid whose rows are as tall as a column is wide; every card spans whole
  cells (`card_columns` 3–12, `card_rows` 4–10, from `shared/project-card-size.cjs`;
  empty is 6 × 5, the old half-width card), so each edge sits on a grid line. Cards
  flow in the author's order and never jump to fill a gap. The picture takes what the
  cells leave after the copy, which is clamped to two lines for the title and two for the
  description. At 960px and below sizes are ignored: two columns, then one on phones.
  In management the cells show faintly through the gutters, with a spare row beneath,
  and each card has grips on its right edge, bottom edge and corner, reaching into the
  gutter (a 2px line lights on the edge, a short handle sits in the gutter). Dragging a
  grip follows the pointer from where it started and snaps to the nearest grid line on
  every move, so later cards reflow live; the cells brighten, the card is outlined and a
  monospaced readout ("8 栏 × 6 行") sits at its top left. Release saves at once, Escape
  cancels, and dragging toward a window edge scrolls only while the card can still
  change that way; scroll anchoring pauses during the drag. The corner is a button:
  arrow keys step one cell, a run of presses saves once, and the size is announced.
  A failed save returns the card to its saved size with a message.
  `site_settings.project_layout` is the shared persisted choice. The page itself carries
  no layout controls: in verified author management the page registers a 展示布局 entry
  in 页面工具 (`page-tools-registry`), first in the menu above 回到顶部, with the layout on
  screen named at the end of the row; the menu is then available at any scroll position.
  It opens `ProjectLayoutPanel`, a compact non-modal panel (320px at most) just above the
  页面工具 button on the menu's surface, so the gallery stays in view: the seven native
  radio options as label rows with a one-line description, the chosen row outlined in the
  accent and the saved one tagged 已保存 while another is previewed. Choosing previews at
  once; 取消预览 returns to the saved layout and 保存布局 publishes the choice, both
  keeping focus on the chosen option. Opening lands focus on the layout in use; Escape or
  the close button returns it to 页面工具; opening that menu closes the panel; leaving
  management removes both. Unsaved choices affect the author's preview only; visitors have
  no layout selector, local preference or URL override. `ProjectLayoutPanel` owns selection/save feedback,
  `ProjectCollection` owns rendering, and `SortableGrid` continues to own ordering.
  In the catalogue at widths up to 700px, selecting a directory item immediately
  scrolls to the exhibit and focuses its view/open card; desktop focus stays in the directory.
  Group names are author-entered, with first-occurrence ordering and an ungrouped fallback.
  Pictures are unfiltered; variable picture ratios reveal more/less of the same 1280px
  website viewport without stretching it. Cards contain a title and description.
  `AuthorMenu` owns global creation; its device hint controls visibility and
  verified author sessions own management. `SiteDialog` reuses native modal geometry and focus
  behavior for the editor/viewer. A destructive menu action (`tone: "danger"`) sits alone
  in the menu's last group, below the divider, with a red label and icon in `--danger-text`
  (4.5:1 on menus and dialogs; `--danger` itself is too dark for text). It opens
  `ConfirmDialog`, which names the item in its title, says whether it can be recovered and
  what visitors lose, starts focus on 取消 and fills its confirm button with `--danger-fill`
  under white text. Its button row sits 32px below the text, the buttons 16px apart, so a
  focus ring (5px past the button) never touches either; on a phone the buttons split the
  width and the confirm button takes its own row when its label does not fit. A running request leaves both buttons focusable but inert; a failure is
  announced inside the dialog and returns focus to the confirm button. The full-window viewer reserves a neutral toolbar
  outside the target pixels. `Projects.module.css` and `ProjectLayouts.module.css` consume existing runtime tokens,
  not a separate palette. See `docs/external-projects.md` for lifecycle and permissions.
  Automatic website pictures share a budget of three on desktop and one at widths
  up to 700px; unscheduled cards keep their cover/placeholder. Frame `load` is an
  unverified compatibility signal, never proof of a rendered picture. Targets need
  no custom script. The viewer keeps retry and independent opening reachable after
  that signal. A card with a cover falls back to it after 12s. Coverless cards show
  the browser's first paint and can finish loading after 12s while on screen.

- `ActionMenu` owns the shared disclosure panel, keyboard focus and the same
  circular reveal/conceal as `AppearanceControl`; its radius follows live panel
  dimensions. `PageTools` owns public, route-specific tools and the `N` shortcut, and lists a page's
  own entries (`page-tools-registry`) first, a current value at the end of the row; its icon
  trigger shows "页面工具 N" beside it on hover or keyboard focus while closed.
  Its 26px SVG has four 8.5px swatches (1.8px gaps, 1.1px radii), with tones
  #E2E8EE / #A9B3BD / #737D88 on #1e2328; opening rotates only their fills
  clockwise, using `--motion-panel-duration`. The old framing corners are removed.
  `AuthorMenu` is a separate client-only, 40px neutral icon in the header, or
  left of Appearance on home. There both are 44px circles of the same smoked glass
  (rgb(22 26 30 / .72), 17% white hairline, `--text` icon), because they float over
  anything from the black backdrop to a sunlit room. Home rooms keep every text and
  control at least 10px clear of them: `--tools`, `--tools-line` and `--above-tools`
  in `HomeExhibition.module.css`, widened by `html[data-author-tools]`.
  No visible label/title/badge; a 6px task dot is
  the only busy indication. Completion keeps a success-colored dot for six
  seconds; failure keeps a danger-colored dot until the panel is viewed, where
  bounded failure details remain available. Dots never animate or gain labels.
  The panel retains task detail and author actions.
  `author_device` controls visibility only; `AuthorSignIn` and server sessions
  own authorization and action continuation. `/studio` and Cmd/Ctrl+Alt+Shift+L
  expose sign-in on new devices. See `docs/deployment.md` for cookie semantics.
  `dropped-files.ts` retains the in-memory handoff; the full-window drop layer
  only selects files and never submits. Local upload zones keep their own drops.
  `AuthorCredential` owns manual overrides; explicit article credentials retain
  separate authority. `author-tasks.ts` polls only signed-in visible readers.
  The floating public control stays outside the route wipe and yields to playing
  media, viewers and fullscreen. Reduced motion removes swatch transitions.

  `AuthorSignIn` reuses the native album-dialog geometry with global tokens,
  never album-scoped amber. Sessions expire after six hours and synchronize
  status across tabs; `docs/upload-api.md` owns the authentication contract.
  Shortcuts leave text inputs, IME and open dialogs alone. Reduced motion removes
  displacement and scale transitions. Media pixels are never decorated, tinted,
  dimmed or blurred. The API remains the file-validation owner. Task byte/film
  progress is measured, encoding is indeterminate, and completion is temporary.

- `AuthorTray` is the held-Tab variant of the existing author actions, with the
  same route groups, icons and Link navigation guards as `AuthorMenu`. It is
  available only for a verified session and a fine pointer. A short Tab advances
  page focus on release (wrapping at the end); holding 180ms opens a circular tray
  centered exactly on the pointer. The 340–352px disk reads as a lens iris:
  curved HTML Link blades leave a near-circular opening along its tangent, the
  first action at twelve o'clock and each label on its blade's center. The
  opening (36%) is the cancellation zone. An author device with a lapsed session
  explains a held Tab with a short hint instead of opening; short Tab is unchanged.
  Moving onto a sector highlights it; releasing Tab follows its real Link. Release without a target, Escape, blur, resize, route/session change
  and modal/fullscreen entry cancel. Inputs, editor content, native media focus,
  Shift+Tab and existing panels keep their own keys. The ordinary menu remains
  the keyboard/click alternative. The body portal uses `--z-author-tray` (90),
  `--surface-strong`, `--line-light` and existing accent/type/radius tokens.
  It opens with the appearance panel's circular reveal centered on the pointer
  (220ms) while the blades turn back and the opening dilates, then labels arrive
  clockwise. Only the decorative layer moves, so hit areas are live throughout.
  Cancel stops the iris down onto the pointer; commit lifts the chosen blade and
  clears the disk, then navigates after 150ms so the route wipe never snapshots it.
  Blur, resize, modal and fullscreen entry remove it instantly.
  `tabbable` owns short-press focus ordering so disabled, hidden and radio controls
  do not require a custom selector. Native input/menu Tab and Shift+Tab are untouched.
  The center never shifts away from the cursor. With insufficient edge clearance,
  a temporary hint requests an inward move; the disk opens only once its full
  radius fits with 12px margins. A window too small retains the ordinary menu
  alternative. It never dims or blurs page/media, and only fades for
  `--motion-control-duration`; reduced motion removes that fade.

- `LiquidBackground` multiplies saved speed by 0.35 on article/video details
  without modifying colors or preferences. It updates the live WebGL controller
  and local CSS duration variables together. `player-viewing.ts` owns the
  2.5-second watching timer, whole-player fullscreen and mobile immersion;
  `html[data-watching]` drives surrounding chrome opacity and pauses liquid
  rendering only in fullscreen. Pointer focus does not prevent fading; keyboard
  control focus does. Auto immersion is phone-only (coarse pointer, landscape,
  viewport height at most 500px). Manual exit is respected until portrait return.
  Player geometry is reserved during fading; unmount never restores old scroll.
  Immersion parks the hidden page at its top and restores the saved position on exit,
  so a link followed from the immersive player opens the next page at its top.
  The player draws its own controls, so no browser adds a video-only fullscreen
  button; an engine that still enters video fullscreen is promoted to the whole
  player when allowed, with stacked elements unwound together on exit.
  Home's three action slots use published project links and laboratory fallbacks;
  profile, layout breakpoints and visual tokens remain unchanged.

- `HomeDiagram` sits in the empty side of the desktop composition. At 1200px
  and below, the random diagram stays behind the cards at low opacity. A pinned
  diagram sits between the cards and the contact strip, with its title above a
  bounded canvas on an opaque reference surface so the axes and readouts remain
  visible. The vectorscope and waveform read one Rec.709 scan line, with signal,
  style and phosphor selectable in Appearance. The gamut solid covers display,
  ACES and camera gamuts across labelled colour models and optional overlays.
  XYZ and xyY use the gamut's own white, including D60 and negative Y for AP0.
  In xyY, an edge approaching black keeps its own limiting chromaticity. The
  appearance models adapt both ACES gamuts to D65. Transforms, chromaticity,
  spectra, curves and pixel demos complete the eight diagram types.

  A fixed scale fits the whole turn of each solid or transform. Above 1200px,
  it can be dragged and a speed-limited flick eases back to the resting turn.
  Reduced motion removes automatic playback and the throw. A native stage
  slider on pinned timed diagrams keeps the comparison frames available by
  keyboard and touch. Each visit samples a diagram and its options unless pinned.
  The Appearance background tab stores the browser's choices, including off. The
  diagram rows appear in that tab on the homepage only, where the diagram draws, and
  only the homepage's background reset clears them.
  Because the panel covers the desktop diagram and the pinned one sits below the
  fold on narrow screens, the chosen diagram also plays as a view-only 240px
  preview between the "首页图示" label and its options, filled with the page's own
  random choices for the visit. Random previews this visit's draw and off shows a
  note; every state keeps one height so picking never moves the options.
  Storage events synchronize resets across tabs and an in-memory override keeps
  local choices and resets working while persistence fails.

- `SortableGrid` gives a signed-in author GitHub-style ordering on the videos,
  articles, albums and laboratory lists: a six-dot handle chip at each card's top
  right, always visible to the author and absent for visitors. The dragged card
  follows the pointer over a dashed slot while the others glide aside (additive
  WAAPI, so interrupted glides turn smoothly); near the window edges the page
  scrolls, Escape cancels, and arrow keys, Home and End move a focused handle.
  Mid-drag the order is CSS `order` only, because moving DOM nodes drops pointer
  capture and reloads laboratory frames; dropping commits the DOM order, saves at
  once and announces through a live region. A failed save restores the last saved
  order with a visible message. `/api/content-order/<section>` rearranges only the
  submitted works within the slots they hold, so drafts and works past the visible
  page never move; arranged rows count from 1, so a new work (0) leads its list.

- RaSteaks's GitHub contribution calendar sits between the profile card and the
  action links. On desktop it matches the profile width and shows the full year.
  Phones open at the latest week and scroll horizontally, with the yearly total
  sharing the legend's row; phones under 700px tall hide the calendar so the film
  strip keeps its first screen. Short landscape windows place the calendar under the
  profile and the dock beside it. The section links follow the actions. A dated
  snapshot supplies the initial calendar, and the server caches public GitHub
  updates for six hours. Its colors are Primer's Halloween ramp in eight steps:
  each GitHub level splits at the midpoint of its count range, Primer's color
  marks the upper half and an OKLab midpoint toward the previous color the lower.

- `ContactStrip` closes the home page, on the first screen wherever the content
  fits: published videos,
  articles, albums and laboratory sites on full-width film, with the album card's
  sprocket values turned to run along it, fading out toward both window edges as the
  owner's explicit exception for this strip. Time runs left to right by date added.
  The newest frame holds the centre of the page with bare film ahead of it, and older
  frames scroll away to the left, with room to clear the fade. Records stay capped
  at the 200 most recently added per collection, independent of list-page order. A project link carries
  its ID as a query parameter so the laboratory can fetch one public target beyond
  the first page, without changing ordinary pagination or exposing drafts, and an
  in-site project opens directly in its viewer over the list. Pictures
  are not tinted or covered. Hovering or focusing a frame is a light table: one lamp
  under the film follows it, lighting the base and sprocket holes around it, the
  frame rises 14% from its lower edge, and a centred label hangs below
  the frame, with the MM-DD added date above the title,
  and a work with no cover shows its title in the frame. A coverless laboratory site
  runs the shared `ProjectPreview` instead: on-screen frames only, the newest three
  at most (one up to 700px), never under reduced motion, with its title beneath until
  the frame fires its unverified load event.
  On touch screens the frame centred by a horizontal scroll shows its date and
  title. A single tap opens it. The phone profile places the avatar beside the
  name, with the bio underneath. The four section links form two pairs above
  the full-width playback guide. Short landscape windows from 641–960px put
  the profile beside the index.
  The strip presents the creator's development history. The profile and its
  category links keep their positions and remain available while the timeline
  loads, when the CMS returns no entries, and when the CMS is unavailable.
  A frame prefetches its full destination only when a pointer rests on it for 90 ms,
  is pressed or takes focus, so a low-memory host never fetches the whole strip. On
  a click it opens: the destination is revealed from the frame's own rectangle out
  to the window behind a lit 1 px edge, while the old page dims. A picture with the
  same cover waiting (article, video) flies there on the same curve, so it stays
  inside the opening; albums and laboratory sites dissolve in place. It may wait up
  to 3s for real pixels, then switches directly as any late navigation does.

- `HomeExhibition` continues beneath the contact strip. The bottom edge of
  the home screen reveals the gallery. Each following room stays pinned over its
  predecessor while the camera follows a work. The gallery mount, cinema screen,
  newspaper and monitor are the reference rectangles. Their images dissolve
  in a common crop. The laboratory is the exception: a 3px #FFBC7A line wipes
  it in from left to right while the camera is closest, over the still and the
  desk alike, so a live site never ghosts through a photograph.
  With no cover the camera follows the physical surface.
  Plate anchors and depth come from `public/home/scenes.json`. The film list
  leaves room for the grading console. The monitor opens onto the studio
  before the WebGL handoff. Only the room at rest accepts input.
  Under a wheel or trackpad the camera glides after the page by about 70ms
  instead of jumping with each step. A cut left half-done finishes the way the
  visitor was going, or goes back if it had barely begun. The marker of the room
  index moves with the page.
  Adjacent index and paging actions travel through one cut. Longer jumps
  dim the viewport during the move. A wheel, key or touch cancels travel.
  The arrows and count of a room are one 44px capsule with drawn chevrons, on the
  line of the floating tools where the row sits at the foot of a room.
  During a cut only transforms and opacity may change. Loading, new layers and
  texture uploads wait until the page is at rest: see `docs/home-scroll-smoothness.md`,
  which also lists what is expensive in each engine.
  Reduced motion shows fully lit rooms in document order without snapping.
- The journal keeps its heading and archive link on the desk. Up to four
  issues overlap on ivory newsprint (#ECE5D4) with a centred Songti masthead,
  double rule, dark ink (#25211B), a photographic print and columns of real
  article copy. The coverless layout uses a larger headline and a drop cap.
  A single issue opens directly. With several issues, choose one to fan out
  the pile and centre that issue, then open it from the sheet or 阅读全文.
  A mouse over a rear issue draws it aside and raises it above the others
  without choosing it. An issue that slides beneath a resting pointer stays back.
  Arrows and horizontal swipes change issues, Escape closes the fan. Back
  restores the chosen issue and reading position. On a phone the fourth
  masthead peeks above the others to leave all four targets reachable.

- The loading line ramps from pure black at the left to pure white at its leading
  end, and on finishing reaches the right edge before it fades. SDR is a CSS gradient. `@media (dynamic-range: high)` layers a cICP-tagged
  BT.2100 HLG PNG (`scripts/generate-hlg-ramp.cjs`), whose peak signal follows the
  display's own headroom. There is no setting; a capable browser and display get
  it automatically.

- Never write `body:has()` or `html:has()`. With one such rule in any loaded sheet,
  Chromium restyles the whole document after every attribute change or insertion.
  A page that sets a rule on the chrome around it mounts it with `PageChrome`;
  a component marks `<html>` with a data attribute.

- Backdrop declarations use `-webkit-backdrop-filter` before `backdrop-filter`
  so production CSS retains the standard property. Blur values are unchanged.
  Headless WebKit and Firefox draw no backdrop blur, so their screenshots cannot
  judge glass.

- Single-choice selects draw their own closed box (`appearance: none`, a muted
  chevron, 34px end padding) so they take the field padding and height in every
  browser; Safari's native popup button ignores both. The option list stays the
  system popup.

- Motion roles are owned by the `--motion-*` variables in `globals.css`: controls
  130 ms, panel changes 260 ms / 12 px, media reveals 180 ms, emphasis 420 ms,
  route wipes 1200 ms, strip frame openings 760 ms, and reduced-motion fades 100 ms. These are role budgets rather than mandatory
  effects on every element. Keep the reference-room identity; media comparison
  surfaces must not receive decorative colour, luminance or blur changes.
  `NavBar` fully prefetches its five routes. `PageTransition` permits header
  navigation up to 3s to prepare real old/new snapshots (other links retain the
  180ms budget, or 450ms toward home). The divider and revealed pixels share one
  native transition. A timed-out/rejected snapshot switches directly: never tint
  an already-visible destination and replay a decorative divider over it. No
  live page subtree is clipped/transformed; navigation/history cancels prior
  effects, and reduced motion remains unanimated.
  The root snapshot reveal keeps the header region visible from the first frame;
  its navigation pill settles on the target before capture to avoid a frozen
  intermediate position. Ordinary navigation retains the pill slide.
  List sections hold still under the wipe: `ListHeader` gives videos, posts,
  albums and the laboratory one title position and content start, and
  `.content-grid` gives them six columns and one gutter (standard cards span two,
  wide cards three). `MediaCard` fills every card. An album and a laboratory card
  share their left edge, width and picture top. Their heights differ: only an album
  counts its pictures, and above 960px the cells of 自由网格 set the laboratory's.
  The liquid background is one root-level instance, so navigation never restarts it.
  First-screen images and coverless laboratory previews get up to 300ms before
  the wipe starts. A preview that needs longer fades in behind the line.
  The divider is painted directly on its native image-pair layer (not a new-only
  element image), and both wipe animations share one start time. Pixel checks
  verify old/new visibility, the header, and the divider's alignment to the reveal.
  `panel-motion.ts` reads the runtime tokens for live content transitions and
  interruption cleanup. Appearance category controls remain usable immediately;
  local transitions do not take document snapshots or compete with route motion.
  The existing viewport-bounded panel and its anchor remain unchanged. Reduced
  motion skips displacement and resizing and permits only a short fade.
- `ArticleToc` owns the current-section marker and mobile collapse/anchor focus.
  On phones (640px and below) any list of two or more sections folds behind
  "目录 · N 节", and the title card drops its own bottom margin, so the first screen
  reaches the article text. It changes colour without moving a marker and preserves
  router history state. Entries carry `data-depth` below the article's top heading
  level: chapters (depth 0) are bolder, rest brighter (`--toc-rest`) and open a small
  gap; sections step in, quieter and tighter. Beside the article the cover is a 72px
  high thumbnail at its own ratio with the label at its lower edge. From 641 to
  960px the cover spans the card and the list reads down two columns. On phones a
  44px-high thumbnail shares a row with the disclosure or label above the links.
  In the single-column layout (up to 960px), 页面工具 opens a compact directory
  in the lower-right corner. About two to three chapters fit above a single row
  of actions. Each entry has a 44px tap target and the list scrolls independently.
  The current section is in view. Selecting a chapter closes the panel and
  moves focus to its heading in the article.
  On a fresh fragment navigation, the article recovers a missed native jump if
  its target was streamed after the browser first looked for it.
  `ArticleReading.module.css` owns an optional article-only progress line; it is
  omitted without scroll-timeline support and under reduced motion. The footer
  and cover are not reading progress. `MarkdownAssetImage` adds a neutral, sized
  loading surface and a decode-aware reveal while keeping cached, failed and
  server-only images visible. Image metadata remains owned by the existing CMS
  asset-dimensions path; no extra placeholder requests or colour extraction occur.

- `scripts/manager-dashboard.cjs` owns the standalone Service Manager. Preserve
  its existing system-font, light/dark operational console and CSS variables;
  it is separate from the public site's reference-room theme. Service cards,
  native confirmation dialog and persistent operation panel share action names
  with `scripts/service-control.cjs`. Keep read-only refresh/log controls usable
  during operations, retain keyboard focus across polling, and show actual named
  phases and terminal failures rather than estimated percentages. The command
  and recovery contract is documented in `docs/deployment.md`.
  A 232px sidebar groups every feature into hash-routed pages in one document
  (spec: `docs/manager-console-redesign.md`): 总览; 运行 (服务, 任务, 日志);
  视频处理 (处理节点); 维护 (代码更新, 环境变量, 发布凭据, 备份迁移); 系统
  (Manager). Navigation, page titles and new components are Chinese; copy inside
  older panels is unchanged until a separate language pass. Each link carries a
  status badge as text plus tone (healthy count, new commits, unsaved drafts,
  `!` for attention), and the active link uses an accent-tinted fill, not a
  colored edge. Hidden pages keep receiving status updates, so switching is
  instant and drafts survive; reload, Back and deep links (`#logs/api`,
  `#services/web`) reopen the same page. User navigation moves focus to the page
  heading. Below 900px the sidebar becomes a drawer behind 菜单 with inert
  content. The overview shows a compact health banner, a service table with
  lifecycle, log and open actions plus the whole-stack controls, a 健康检查 list
  (attention rows first, each linking to the page that fixes it, with one
  全部检查 action: status, node connection tests, then a Git fetch that is skipped
  while work runs), and the current-task card. From 1360px the table and the
  checks sit side by side. The current-task card moves between 总览 and 任务;
  other pages show a slim sticky task strip while work runs or after a failure
  seen in this page. Live output polls only while 日志 is open. Node connections
  and the configuration editor load when their page opens and clear revealed
  pairing codes or tokens when it closes. Worker quick setup, GPU test, startup
  and pairing live on 处理节点; media jobs live on 任务.
  Application updates show dependency installation as a named journal phase and
  reuse the existing log viewer for Dependencies. Confirmation explains the
  stop/install/build/start order and failure recovery; percentages are not guessed.
  Linux checkout updates add a named Schema phase and log source before API/Web
  start. Pending migrations remain actionable through Apply schema / Retry update
  even when Git is current. Service error cards expose Copy error with keyboard
  access, clipboard failure feedback and an HTTP-compatible selection fallback;
  copy remains available during operations and disappears when the error clears.
  `managerStyles()` supplies the same tokens and controls to the dashboard and
  `scripts/manager-login.cjs`. The login is a compact Chinese-language form with
  inline validation, password visibility, and stable pending/error space. Browser
  authentication uses a session cookie and an explicit logout control. All HTTP
  clients use the same throttled login; operation nonces are bound to the session.
  Session rules live in `docs/deployment.md`.

- `FilmScanImport` owns film job feedback. Progress polling is serialized, bounded,
  canceled on navigation, and reduced while hidden; full frames load on review readiness. Resource-blocked jobs retain originals
  and use the existing inline status region and refresh action; they must not
  reuse the failed-job copy that says originals were removed. Runtime state and
  restart behavior are defined in `docs/linux-deployment.md`.

- `AlbumGallery` owns both public and managed photo tiles. Album pickers load bounded
  summaries; management loads the selected album before switching dialogs, retains
  the current form on failure, and ignores canceled responses. Its justified flex
  rows use the SDR aspect ratio for both basis and growth, keeping image heights
  equal within a row without DOM reordering. That CSS is the fallback; once the
  list has a width, `justifyRows` (`lib/album-layout.ts`) chooses every row break
  at once and sets exact widths through custom properties. An inline script
  applies the same result to server-rendered markup before first paint, and a
  `ResizeObserver` plus a window `resize` listener keep it current.
  The rows are equal-area: every photo aims for the area of a square
  `--album-row-target` tall (300px; 250px up to 900px; 230px on phones), so its ideal
  row height is the target over the square root of its ratio, and a 2:3 portrait
  row stands 1.5× as tall as a 3:2 landscape row instead of shrinking the portraits.
  Breaks minimise each photo's squared log distance from its ideal, so rows tend to
  break where the orientation changes. A panorama (2.4:1 or wider) always has a row
  to itself at the full width. No photo narrower than half the target shares a row,
  so on a phone a portrait between landscapes takes the full width rather than a
  sliver beside one, while consecutive portraits pair up and landscapes span the
  screen; phones keep rows, never a single column. Rows are capped at 440px (360px up
  to 900px, 560px on phones) and at 80% of the window height, so every photo fits on
  screen whole. Management uses targets of 180px (160px), capped at 250px (220px), so
  more photos fit while arranging. The final row stops at its photos' ideal height,
  left aligned. Numbering, keyboard focus, lightbox
  navigation and the first three eager images share the same source order.
  Photos and their embedded white borders remain uncropped, including on hover;
  there is no extra tile border, shadow, scale or saturation effect. The 32px
  caption row owns numbering and optional HDR availability; management keeps HDR
  availability on the image badge to leave room for the title and one `ActionMenu`
  trigger per tile (set cover, edit, delete). Its panel matches the tile width and
  allows labels to wrap on narrow portraits, and the cover is badged on its image. There are
  no per-tile button rows or arrow buttons. In management the tiles render through
  `SortableGrid` in its owner-controlled mode: the same top-right handle, dashed
  slot, glide, Escape and arrow-key behaviour as the lists, but a drop only
  rearranges local state (rows are re-justified for the drag preview while the grip
  stays anchored to the card's top-right edge; a swap needs
  12px of pointer travel, 64px to undo the last one) and the explicit "保存照片顺序" action posts the full
  order. The draft badge sits top left so the handle keeps its corner, and the
  last-row filler carries the highest `order` so drag previews cannot displace it. Directus display dimensions reserve space in
  both modes; legacy missing dimensions are learned from the thumbnail on load.
  Responsive source sizes follow the ratio and row-height ceiling. Named thumbnail
  parameters come from `config/directus-asset-presets.json`, shared with CMS setup
  and validation; no fixed skipped-content height is used for these tiles.
  Its native-dialog lightbox keeps wrap-around paging and delegates browser
  pinch zoom; single-pointer image gestures never intercept toolbar or rail
  controls. `AlbumLightbox.module.css` owns the fading scrim while global
  descendant image sizing remains shared. A ready SDR image may morph to/from
  its visible tile; HDR, off-screen sources and reduced motion use the simple
  fallback. Only different SDR photos may cross-fade; rendition comparisons
  cut after the replacement has decoded. Public neighbour preloads are bounded;
  authenticated management images never use speculative anonymous requests.
  Closing and reduced-motion changes must also settle interrupted drag effects.

- `MediaPlayer` owns delayed loading/switch feedback; globals.css owns only the
  playback frame line. A single decoder retains time and play intent across
  superseded requests. A verified SDR canvas hold is optional and must never
  turn an HDR source into an SDR still. A confirmed replacement frame releases
  the hold with a cut, without blending renditions. All pending waits are bounded
  and cancellable, including a browser play request that never settles. Master-number
  shortcuts are scoped to the player. Fullscreen F is page-wide but leaves
  editable targets, IME, open dialogs and the author menu alone.
  Chinese action/status feedback follows the site locale; technical format names
  remain the source labels. Screenshot tests do not certify HDR brightness or
  physical touch behavior, which require device checks.

- `UploadVideoForm` owns new-project, paired HDR/SDR, and existing-project uploads.
  `VideoProjectPicker` owns authenticated project search and explicit selection.
  These flows reuse the existing upload panels, native inputs/selects, typography
  and CSS tokens; no separate visual theme or persistence of credentials is introduced.
  Behavioral contracts live in `docs/upload-api.md` and `docs/video-workflow.md`.
  `video-upload.ts` owns chunk transfer, confirmed progress and safe resume.
  The task panel reuses the upload panel tokens and keeps authentication editable
  for recovery; it separates byte progress from queued/processing states.
  Only the recovery ID is stored locally. A refreshed page reselects and verifies
  original files, while completed uploads keep the existing result/add-master flow.
  `VideoFormatInfo` presents bounded source identification only in upload results.
  `MediaPlayer` omits source/current-version summaries and source provenance from
  Playback Info, which retains stream technical details and device capabilities.
  Unknown provenance never changes playback capability detection or claims validation.

- List pages share `ListHeader`: the title, then a single-line lead (kept to one
  line at phone width so every list starts its content at one height). Lists show 24
  works per page with plain `?page=N` links (`ListPagination`), so every page has a
  stable URL and works without JavaScript. Card meta lines carry the category and the
  YYYY-MM-DD added date as stored (`calendarDate`); video cards add their master
  formats as neutral monospaced chips (`masterFormatLabels`), never hued, like the
  player's own master dots. Cards, the video meta line and the bar count only masters
  that can play (`isPlayableMaster`: verified, with a stream); while every master is
  still processing the meta reads "母版处理中". Covers are never zoomed on hover: the card lifts and the
  picture holds. A coverless laboratory card names its host until its frame paints. A coverless article
  or video card shows its title in the frame on wide screens. On phones its
  caption becomes the entire link, with space for the author's sort handle.
- The video page leads with the stage: title and a meta line (category, master count,
  date), then the frame. The description and tags follow the player like a wall label
  and fade with the other chrome while watching. On desktop the player is sized by the
  window height (less the ~274px above the frame) so the title and the whole frame fit
  the first screen together. The page's column takes the player's width and stays
  centred: both side margins match, and title, picture and notes share one left edge.
  A long title keeps its 880px measure and may run past the picture's right edge, since
  wrapping early would push the frame down. The loading skeleton stands in the same
  column, so the picture does not move when the page arrives. Very short desktop windows
  allow vertical scrolling to keep enough width for the full bar, including the expanded
  volume slider.
  The player draws its own controls (`PlayerControls`), as video sites do: a bar over
  the bottom of the picture with the progress strip on top (buffered and played parts,
  the time under the pointer), then play, volume and time on the left, and the master
  menu, picture-in-picture and casting (only where the browser offers them), Playback
  Info and fullscreen on the right. The bar sits on its own scrim panel, never a
  gradient over the picture, and the played part is the text colour, not a hue. It
  fades with the cursor 2.5s into playback or as soon as the mouse leaves the picture,
  and stays while paused, while the menu is open and while keyboard focus is on a
  control in the player. A click on the picture plays or pauses; a mouse click waits
  briefly for a double-click. A double-click toggles fullscreen and preserves the prior
  playback state and paused position, even with a longer system double-click interval.
  On touch the first tap on a hidden bar only shows it. Keys inside the player: Space or K, ← / →
  (5s), J / L (10s), M, F and 1–3; a held Space toggles once and never scrolls the
  page. A seek while a master loads moves that load's target, and the bar shows it.
  M and the mute button both restore sound from zero volume.
  On a muted volume slider an increase key unmutes to the earlier volume. Phones,
  upright or sideways, keep 44px targets (the progress strip's reaches up over the
  picture) and drop mute, picture-in-picture and casting from the bar.
  The master trigger names the master on screen, so the choice the page exists for is
  visible whenever the bar is. Its menu opens above the bar, right-aligned, and closes
  on a choice (a click or its 1–3 key), Escape, a press outside, or a change of view
  (fullscreen, or crossing the phone width); focus it held returns to the trigger, so
  the player's keys keep working. On a phone page it drops
  down from the player's lower edge at the player's width, solid, so the options are a
  short reach from the trigger and the picture stays in view; it follows the player
  while the page scrolls, opens upward when there is no room below, and sits at the
  document root so it clears the page tools. In fullscreen it opens above the bar, next
  to the thumb. The chevron points where the menu opens, including a phone menu that
  will open upward. Each master reads: the author's label, then
  a monospaced readout of what the label does not already say (format, picture height,
  bit depth: "2160p · 10-bit"), its 1–3 key, and, when the device probe finds no HDR
  display, a plain note "屏幕可能不支持 HDR" on the HDR masters, which stay
  selectable. The author's 添加母版 slot ends the menu.
  Playback Info labels are Chinese; values keep their source spellings, and a field
  the CMS never recorded shows "—". A failed master states the problem in Chinese,
  keeps the decoder's message as a monospaced detail, and offers 重试.
- Articles: under the title, one meta line: reading time · publication date · update
  date (only when it differs) · views ("预计阅读 6 分钟 · 2026 年 11 月 30 日 · 1,248 次阅读"),
  in that order at every width; each item stays whole and the line wraps between items.
  Dates are long Chinese dates with only the figures monospaced, so 年月日 and their
  spaces read as narrow as the separators; an update in the publication year drops the
  year. Under it, the chip row: the category first as a filled chip in the text colour
  (named 分类 for screen readers), then the outlined tags. A view counts once per browser
  session per published article; draft previews, `/write` and the list never count, and
  an article with no recorded views shows 0. After the last paragraph, the previous and
  next articles in the `/posts` order and a link to the whole list. Code blocks carry their language and a copy
  action that selects the code where the Clipboard API is unavailable. A Markdown
  image title becomes its caption. In one column (960px and below) the glass panel
  dissolves into its parts (`display: contents`) so the order is title, contents
  card, body, each part keeping the glass.
- Article text (`.markdown-body`, shared with About) flows across the space between
  the panel's left and right padding. Body line height is 1.78.
  On screens at least 1200px wide, About pairs a perforated film strip in its left
  margin with six colour patches and a grey scale on the right. Both scroll with the panel.
  Heading spacing follows what begins there: 3.2rem above a chapter (h2), 2.2rem
  above a subsection, 0.8rem between consecutive headings and 0.55rem from a heading
  to what it introduces; wrapped headings balance their lines. A Markdown table sits
  in its own keyboard-focusable scroll box (`MarkdownTable`) and lays out at up to 40em with cells at
  least 5em wide, keeping IDs and times whole, so on a phone it scrolls sideways
  rather than collapsing to a character per line. On phones the article cards pad
  18px at the sides, leaving about 32px from the screen edge to the text.
- Album detail uses `BackLink` ("返回相簿") like the other detail pages, and a meta line
  of photo count, HDR pairs and film stocks under its title. Visitors see only the
  frame number for an untitled photo; the author still sees "未命名照片".
- `app/not-found.tsx` and `app/error.tsx` keep the site chrome and say what happened
  in Chinese, with the sections as ways back; the error page retries the segment and
  shows the digest as a small reference for the author. Page tools hide on both.
- Secret fields (author sign-in, upload) are one `.token-field` control with the
  show/hide toggle attached on the right; placeholders describe the action, never an
  environment variable name.
- `/write` keeps its own editorial desk on purpose: a serif display face (Iowan Old
  Style, Noto Serif SC, Songti SC), numbered panels and a decorative ring. This is an
  author-only composition. The public journal uses the serif stack for the printed page.
- On phones (640px and below), the site name and utility buttons share the first
  header row. The five text links share the full second row, with 44px touch
  targets and horizontal scrolling available when enlarged text needs more room.
- `AppearanceControl` owns the non-modal appearance panel and tab keyboard behavior.
- `HsvPicker` owns the shared saturation/value plane, hue slider and numeric fields.
- `LiquidSettings` owns disclosure and slot feedback, including a one-step undo.
- `liquid-preferences.ts` owns versioned validation, color derivation and startup.
  Its `--liquid-base`, `--liquid-blob-1/2/3`, `--liquid-duration-1/2/3`, and
  `--liquid-play-state` variables feed the low-resolution client-side fluid
  renderer and its CSS fallback. WebGL is limited to a small simulation grid
  and never runs on the server.
  CSS fallbacks exactly match the runtime default gray palette. Theme accent
  variables are never inputs to liquid colors.

## Do's and Don'ts

Do keep visitor-facing copy Chinese, text a reader must read at 4.5:1, and Chinese
text at 12px or larger. Don't put kicker labels above headings, italicise Chinese,
zoom covers on hover, or add hue next to a picture.

Keep default gray immutable and preserve collections when resetting backgrounds.
Use native form controls (the video player alone draws its own playback bar), visible
focus and explicit save/overwrite/clear labels.
Respect reduced motion even when saved speed is positive. Storage failure must
not block editing, and must be reported inline. Do not silently save HSV edits
over a collected color or write remote preferences.
