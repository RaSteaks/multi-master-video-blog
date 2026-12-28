# Manager: sidebar console and overview

Design spec (Opus, 2026-12-28). Mockup: `docs/manager-console-mockup.html`
(dark theme, 1440 × 900 overview plus the page map).
Implementation: `scripts/manager-dashboard.cjs` (`html()`, `managerStyles()`,
client `render` / `renderOverview` / `renderTally` / `serviceCard` /
`workerTools` / `primaryTasks` / `renderRepo` / `renderCurrentTasks` /
`renderOperation` / log functions), `scripts/manager-worker-ui.cjs`,
`scripts/manager-env-ui.cjs`. Line numbers are omitted because the file is
being edited in parallel; locate code by function name.

Decisions by the owner (2026-12-28):

- New navigation, page titles and every **new** component use Chinese. Copy
  inside existing panels (Start all, Source repository, Equivalent commands…)
  stays as it is in this change; a language pass is separate work.
- The overview both **summarises** everything that needs attention and offers
  one **全部检查** action that actively re-checks (details in §4).

## Problem

Every feature lives on one scrolling page, in this order: role switch,
stack overview, current task (sticky rail), five service cards, live output,
source repository, the Manager itself, then video-node connections and the
configuration centre (both collapsed `<details>`), then credentials, backup
and database facts. With each feature added:

1. **No map.** Nothing tells the operator which features exist or where.
   Node pairing and the env editor are closed disclosures below the fold;
   credentials and backup sit after them.
2. **Scattered ownership.** Video-node work is split across the Worker card
   (快速配置, 检测 GPU, 开机自启, 配对), the API card (快速连接, 处理服务器地址),
   the `#workerLinks` disclosure and the env editor. Media jobs show inside
   the API card and inside the Worker card. Logs are reached by scrolling to
   one shared monitor.
3. **Status and maintenance compete.** The rail mixes the live task with the
   repository and Manager panels, so a tall task card pushes maintenance down
   and the services grid never gets the width it needs.
4. **No single answer to "is anything wrong?"** The banner covers service
   health only. A pending schema migration, a new upstream commit, an
   incompatible node, missing credentials or unsaved env edits each appear
   only in their own panel.

## Design

### 1. Shell

A fixed left sidebar plus one content area. All views live in the same
document (the page stays one server-rendered HTML response with the existing
CSP-hashed scripts). A view is a `<section data-view="…">` whose `hidden`
attribute is toggled; hidden views keep receiving polling updates, so
switching is instant and keeps form drafts.

The old `.topbar` dissolves: the title becomes the sidebar brand, and the
sync state, Refresh and 退出登录 move to the sidebar footer.

### 2. Sidebar (information architecture)

```
Service Manager
blog.rasteaks.cn · 主站 + 节点          ← host + role (role text links to #system)

总览                                    #overview   (default)

运行
  服务                       5/5        #services   cards, whole-stack controls
  任务                       ●          #tasks      current operation + media jobs
  日志                                  #logs       live output, full height

视频处理
  处理节点                   2          #nodes      local node + paired nodes + pairing

维护
  代码更新                   1          #updates    source repository, app update
  环境变量                   未保存 3    #env        configuration centre
  发布凭据                              #credentials upload / article tokens
  备份迁移                              #backup     configuration export / import

系统
  Manager                              #system     Manager, role, boot tasks, database

────────
● Live · 18:10:02        [刷新]
退出登录
```

Rules:

- Real `<a href="#…">` links inside `<nav aria-label="Manager 导航">`,
  grouped with non-interactive group labels. The active link has
  `aria-current="page"`.
- **Status badges** on the right of an item, text plus tone, never colour
  alone. The link's accessible name includes the status (for example
  “服务，5/5 健康”). Sources:

  | Item | Badge | Tone |
  |---|---|---|
  | 服务 | healthy / total | ok if all healthy, bad otherwise (`serviceState`) |
  | 任务 | pulsing dot while an operation runs; job count when media jobs exist | accent; bad dot if the latest operation failed |
  | 处理节点 | paired node count (receiver roles); local node dot (worker role) | warn on partial / offline, bad on incompatible or disabled default |
  | 代码更新 | incoming commit count | accent; `!` warn when an update is pending or a schema migration blocks launches |
  | 环境变量 | 未保存 N | warn |
  | 发布凭据 | `!` | bad when a token is missing or unavailable |
  | Manager | dot | warn / bad from `managerState` |

- **Role filtering** (same conditions the panels already use):
  `worker` hides 发布凭据 and the database block; 服务 shows only Video
  Worker; 处理节点 shows only the local node and the pairing code.
  `primary` has no local-node block on 处理节点. A route that the role hides
  falls back to `#overview`.
- No icons. Ten text items in four labelled groups scan faster than an icon
  rail, and the badges carry the state.

### 3. Routing

- Routes: `#overview` (also empty / unknown), `#services`, `#services/<id>`,
  `#tasks`, `#logs`, `#logs/<source>`, `#nodes`, `#updates`, `#env`,
  `#credentials`, `#backup`, `#system`.
- `hashchange` drives everything, so Back / Forward, reload and new tabs work.
- On navigation: show the target view, update `aria-current`, scroll the
  content to the top, set `document.title` to
  `<页面> · <n/m healthy> · Service Manager` (keep the health part the current
  `render` writes), and move focus to the view's heading (`tabindex="-1"`)
  **only** for user-initiated navigation, never on first load or polling.
- `#services/<id>` scrolls to that card and reuses the `jumpToService` flash.
  `#logs/<source>` calls `selectLogSource(source)`.
- Existing cross-links become navigation:
  - `[data-open-links]` → `#nodes` (drop the `scrollIntoView` + `open = true`).
  - `[data-log]` outside `#outputMonitor` → `#logs/<source>` (replaces the
    scroll to the monitor).
  - env `showCenter()` → `#env`, then focus `#envFile`.
  - tally chips are replaced by the overview service table (§4), whose
    详情 link goes to `#services/<id>`.
- `[data-configure]` keeps opening the 节点快速配置 dialog / the env editor as
  today; when it targets the full editor it navigates to `#env` first.

### 4. 总览 (overview)

The page answers two questions in one screen at 1440 × 900: *is everything
running?* and *does anything need me?* Layout at ≥ 1200 px:

```
┌ 总览  主站 + 节点 · blog.rasteaks.cn ──────────────── [全部检查] 上次检查 18:10 ┐
│ ✓ All services are running normally            Running 5/5 Healthy 5/5 Stopped 0 │  ← existing #overview banner, compacted
├──────────────────────────────────────────────┬──────────────────────────────────┤
│ 服务                                          │ 健康检查                          │
│ 状态  服务         端点            指标   操作 │ ! 代码更新  落后 1 个提交   查看 → │
│ ● PostgreSQL     postgresql-x64-17 DB OK  ⋯  │ ✓ 服务状态  5/5 健康 · 每 2 秒     │
│ ● Directus CMS   :8055            10 ms  ⋯  │ ✓ 数据库迁移 无待执行              │
│ ● Video Worker   :8061 RTX 2070S  0/2    ⋯  │ ✓ 处理节点  2 个节点连接正常        │
│ ● Upload API     :8060            8 ms   ⋯  │ ✓ 发布凭据  已配置                 │
│ ● Frontend Web   :3000 Production 22 ms  ⋯  │ ✓ 环境变量  无未保存修改            │
│ ─────────────────────────────────────────── │ ✓ Manager   运行正常               │
│ Whole stack [Start all][Restart all][Stop all]├──────────────────────────────────┤
│             [Update API + Web + Worker]      │ 当前任务                          │
│ Start order · PostgreSQL → CMS → …           │ 当前没有正在执行的任务             │
│                                              │ 上次 · Video Worker · probe 完成   │
└──────────────────────────────────────────────┴──────────────────────────────────┘
```

**Banner.** Keep `#overview` (`overviewTitle`, `overviewDetail`, `#summary`
counts) and `renderOverview` / `renderSummary`, but as a single compact row.
Remove `#tally`: the table below replaces it. The `.stack-actions`,
`[data-launch-block]` warning and start-order help move to the table footer.

**服务 table** (new, `renderServiceTable(state)`, rebuilt by `render`). One row
per service from `state.services`, in stack order:

| Column | Content |
|---|---|
| 状态 | dot + `serviceState(item).label`; the row carries the same tone class as the card |
| 服务 | name, with `item.category` muted below |
| 端点 | port or service name; Web adds Production / Development; Worker adds the GPU device |
| 指标 | latency, `DB OK`, or worker / API task count `active / capacity` |
| 操作 | 启动 · 重启 · 停止 (same `data-action` / `data-id` as the cards, so busy and launch-block disabling already applies), 日志 (`#logs/<id>`), 详情 (`#services/<id>`); 打开 when `openUrl` exists |

Show only the lifecycle actions that apply: 启动 when stopped; 重启 and 停止
when running. An issue (`issueText`) shows as a second line in the row in
`--bad` with the existing Copy error button.

**健康检查 card** (new, `renderChecks()`). A fixed list of checks, each with a
status (ok / warn / bad / unknown / running), a one-line result, a timestamp
and a link to the page that fixes it. Rows sort bad → warn → unknown → ok;
ok rows stay visible (at most eight rows), because a visible ✓ is the proof
that something was checked.

| Check | Source (no new endpoints) | warn / bad rule | Link |
|---|---|---|---|
| 服务状态 | `state.services` | bad: any service not healthy | `#services` |
| 数据库迁移 | launch-block reason (`[data-launch-block]` text) and `repo.updatePending` / schema state | bad: launches blocked or migration pending | `#updates` |
| 代码更新 | `repo` (`behind`, `updatePending`, last fetch time) | warn: behind > 0; bad: update pending; unknown: never fetched this session | `#updates` |
| 处理节点 | `GET /api/worker/connections` plus check results; local worker `capabilities` | bad: default node disabled or incompatible; warn: partial, offline, or local Vulkan unavailable | `#nodes` |
| 发布凭据 | `renderUploadTokens` config | bad: blocked or a token missing | `#credentials` |
| 环境变量 | env centre draft count, source `blocked` | warn: unsaved edits or blocked source | `#env` |
| Manager | `managerState` / `#managerIssue` | warn / bad by state | `#system` |
| 上次操作 | latest operation | bad: failed | `#tasks` |

Role filtering applies (no 发布凭据 or 数据库迁移 rows for `worker`; no
paired-node part for `worker`).

**全部检查** runs these steps one after another, updating each row live:

1. `refresh()`: service status, repository status and Manager status.
2. Node connections (receiver roles with paired nodes): load the list, then
   check every enabled node with the existing `check` action and the same
   concurrency of 3 that `linkCheckAll` uses. Results also populate the
   reports on 处理节点.
3. Code updates: `runRepoAction("fetch")`. If an operation is running or
   `repoBlockReason("fetch")` is set, mark the row
   “有操作正在进行，已跳过” instead of waiting. The fetch appears in 当前任务 as
   it does today.

GPU probe is **not** part of 全部检查 (it is a visible worker operation);
检测 GPU stays on 处理节点. While running, the button reads “检查中 2/3” and is
disabled; a toast reports the outcome. Results live in page memory only.

To keep the 处理节点 row meaningful before anyone clicks, the overview loads
the node list once (`GET`, no checks) after the first status render.

**当前任务 card.** The existing `#currentTasks` live region in compact form:
the running operation with its phase, or “当前没有正在执行的任务” plus the
latest operation in one line, and a 查看任务 → `#tasks` link. The full
`#operationPanel` with steps and log buttons lives on 任务.

### 5. Global task strip

The sticky rail card and `--activity-height` are removed. Instead, while an
operation runs or the latest one failed, a slim sticky strip appears at the
top of the content area on every view **except** 总览 and 任务:

```
● 正在执行 Pull and update API + Web · 第 4 步 Build Web           查看任务 →
```

It is `role="status"`; the strip text changes only on phase changes, so it
does not chatter. It does not cover the env editor's sticky footer or the
plan dialog.

### 6. Other views

Each view starts with a page header: title (h1-level heading), one muted
line of context, actions on the right. A moved panel drops its own heading
when the page title already says the same thing (for example `Services`
under 服务); otherwise panels keep their markup, ids and copy.

- **服务** — header actions: the whole-stack group (a second `.stack-actions`;
  the controls are matched by attribute, so `syncActionControls` covers both).
  Below it, the existing cards in a 2-column grid from 1200 px. Changes to two
  cards:
  - Video Worker: keep facts, issue and lifecycle buttons; move
    `workerTools()` (快速配置, 快速连接, 主站连接设置, 配对, 检测 GPU, 开机自启,
    resources, tunnel, jobs) to 处理节点 and leave one 节点设置 → `#nodes` link.
  - Upload API: replace 快速连接 / 处理服务器地址 with 处理节点 → `#nodes`,
    and replace the `primaryTasks()` job list with a one-line summary
    (“进行中 N 个媒体任务”) linking to `#tasks`.
- **任务** — the existing `#activity` section at full width (current tasks,
  readout, `#operationPanel` with steps and log buttons, which now navigate
  to `#logs/<source>`). Below it, a new 媒体任务 list merging the API monitor
  jobs (`primaryTasks` data) and the local worker's jobs (`workerTools` data):
  short id · phase · activity · where it runs. Empty state: “没有进行中的媒体任务”.
- **日志** — the existing `#outputMonitor` filling the viewport height
  (`min-height: calc(100dvh - header)`), channels, rate and Pause unchanged.
  Log polling runs only while this view is shown and the document is visible;
  entering the view loads immediately.
- **处理节点** — `#workerLinks` becomes a `<section>` that is always open.
  Order: 本机节点 (role ≠ primary: worker facts, `workerTools()` output,
  jobs, and the 生成配对码 block), then 已配对节点 (`#linkServers` with 检查全部节点,
  刷新连接, 改用主服务器, default assignment), then 添加节点 (`#linkForm`,
  加入允许地址). The page header shows “新上传默认使用 …”.
- **代码更新** — `#repoPanel` as the main column (min 560 px wide), and an
  应用更新 card beside it holding the `refresh-app` stack action, schema
  feedback (`#schemaFeedback`) and a link to `#logs/repo`. The pull plan
  dialog is unchanged.
- **环境变量** — `#envCenter` becomes a `<section>` that is always open, with
  `.env-bar` sticky under the page header and the existing sticky footer.
- **发布凭据**, **备份迁移** — the existing panels at a readable width
  (max 760 px).
- **Manager (系统)** — `#managerPanel` (restart, logs, copy error, Windows
  开机自启, commands), then the 服务器角色 switch (`.server-role`), then the
  Database ledger (`#databaseMeta`, hidden for `worker`).

### 7. Lazy loading and secrets (must keep)

Two panels rely on `<details>` toggling today and must keep their behaviour
when they become views:

- `#workerLinks`: `panel.ontoggle` reloads the list on open and runs
  `clearSecrets()` on close (pairing code, secret field). Call `reload()` when
  entering `#nodes` and `clearSecrets()` when leaving it (and keep the
  `pagehide` handler). The pairing-code expiry timer keeps running.
- `#envCenter`: `center.ontoggle` loads on first open and calls
  `hideWorkerToken()` on close. Load when entering `#env` if not loaded, and
  call `hideWorkerToken()` when leaving. Unsaved edits survive navigation; the
  sidebar badge shows them. The `envSetup` dialog still moves `#envEditor`
  into itself and back (`setup.onclose`); "完整配置与历史" now navigates to
  `#env`.

Expose one small hook (for example `onViewChange(enter, leave)`) instead of
having each module listen to `hashchange` itself.

### 8. Responsive

- **≥ 1200 px:** sidebar 232 px; content max 1320 px; overview two columns
  (services 1.6fr, checks + task 1fr).
- **900–1199 px:** sidebar 200 px; overview stacks: table, then checks and task
  side by side.
- **< 900 px:** the sidebar becomes a top bar (current page title, the 服务
  badge, a 菜单 button with `aria-expanded`). The button opens the same `<nav>`
  as an off-canvas panel; the content gets `inert` while it is open; Esc,
  backdrop and link clicks close it and return focus to the button.
- **< 700 px:** service table rows stack into three lines (name + status,
  endpoint + metric, actions). Touch targets stay ≥ 44 px as today.

### 9. Visual rules

Stay in the existing console world (DESIGN.md: system font, light/dark
tokens). No new colours, fonts, shadows or dependencies.

- Sidebar: `--surface` background, right border `--line`. Group labels
  12 px `--muted`, 20 px above each group. Items 36 px high, 14 px text,
  radius `--radius-sm`; hover `--surface-2`; active an accent-tinted fill and
  weight 650 (no colored edge bar).
- Badges: 20 px pill, 12 px tabular numbers, tone from the `--ok/--warn/--bad`
  triplets (bg / line / text). The running-task dot uses the existing
  progress pulse and stops under `prefers-reduced-motion`.
- Page header: 22 px / 600 title, 13 px muted context line.
- Service table: 44 px rows, `--line` separators, numbers in `--mono`.
- Light and dark must both be checked; the mockup shows dark.

## Non-goals

- No change to server endpoints, operations, dialogs, polling intervals
  (except pausing log polling off-view), auth or CSP.
- No translation of existing panel copy (see the decisions above).
- No new client framework or router library.

## Implementation order

1. **Shell + routing.** Sidebar, views, hash routing, focus/title rules,
   footer controls, mobile drawer. Move existing sections unchanged into their
   views. Convert `#workerLinks` / `#envCenter` with the §7 hooks.
2. **Overview.** Compact banner, service table, 健康检查 with 全部检查,
   compact 当前任务, sidebar badges, global task strip; remove the tally and
   the sticky rail.
3. **Consolidation.** Worker tools and media jobs move (服务 → 处理节点 / 任务),
   API card summary, 代码更新 side card, log polling only on 日志.
4. **Tests and docs.** Update `tests/manager-*-browser.cjs`: navigate with
   `a[href="#nodes"]`, `#env` … instead of clicking `#workerLinks summary` /
   `#envCenter > summary`; add a routing test (deep link reload, Back,
   role-hidden route fallback, focus after navigation, secrets cleared on
   leaving 处理节点), a 全部检查 test (fetch skipped while busy), and a
   390 px drawer test. Run Chromium, Firefox and WebKit. Replace the Manager
   paragraph in DESIGN.md (“From 1200px a two-column console…”) with this
   layout.

## Acceptance

- From 总览, every feature is at most one sidebar click away, and every
  check row links to the page that fixes it.
- At 1440 × 900 the overview shows the banner, all five service rows with
  their actions, every check row and the current task without scrolling.
- Reloading `#env`, `#nodes` or `#logs/api` reopens that view with its data.
- Leaving 处理节点 clears a revealed pairing code; leaving 环境变量 hides a
  revealed worker token; unsaved env edits survive a round trip to 总览.
- Busy, launch-block and role rules disable the same controls in the overview
  table and on the cards.

## Implementation notes (2026-12-28)

Built directly by Opus at the owner's request. Where the build differs from
the sections above, the build wins:

- **Overview columns** start at 1360 px, not 1200 px: with the 232 px sidebar,
  the service table needs about 600 px for its actions. Below that the table is
  full width and the checks and the task card sit side by side (900–1359 px).
- **Service table** has four columns. State is the row's dot plus the first
  word of the sub-line; the service name links to `#services/<id>`, so there is
  no separate 详情 button. Actions show only what applies (启动 when stopped,
  重启 and 停止 when running), plus 日志 and 打开.
- **Whole-stack controls.** Start all, Restart all and Stop all live only in the
  overview table footer. `refresh-app` (Update API + Web …) moved to an
  应用更新 card on 代码更新, beside the repository; the pull plan's after-step
  now says "Run Update … (应用更新)".
- **Task card.** Instead of a compact copy, the one `#activity` element moves
  between the 总览 and 任务 pages, so the live region and the step list exist
  once. The strip shows a failure only when this page saw the operation run.
- **Log buttons** outside the monitor navigate to `#logs/<source>`; only the
  channel tabs keep `aria-pressed`. Switching channels on 日志 updates the hash.
- **Node check data.** The overview loads the node list (GET only) each time it
  opens. 全部检查 tests nodes with its own requests; reports on 处理节点 still
  come from that page's own 检查全部节点.
- **Banner id.** The health banner is `#healthBanner`, not `#overview`: an
  element id equal to a route name makes the browser scroll to it when the
  page opens at that hash. No element id may equal a route name.
- **Tests.** The six browser suites navigate with `.side-nav a[data-nav=…]`, and
  table and card controls are scoped (`#serviceRows`, `#cards`). The unit
  harnesses load the shared `TASK_*` wording with `taskLabel` / `taskPhase`.
