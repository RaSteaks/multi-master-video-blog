# Manager: Source repository update flow

Design spec (Opus, 2026-12-22). Implementation: `scripts/manager-dashboard.cjs`
(markup ~L2856, client `renderRepo` / `repoBlockReason` / `runRepoAction`
~L3695–3800, `confirmAction` ~L3358, CSS ~L2395/2517/2544/2681), tests in
`tests/manager-repo-browser.cjs` (Windows and `--linux` runs), docs in
`docs/deployment.md` § "Git updates and Manager restarts".

## Problem

The local (Windows/macOS, non-systemd) panel shows four equal-weight buttons:
`Check for updates`, `Pull N commits` (primary), `Pull + Update API + Web`,
`Git log`.

1. **Two pull buttons for one decision.** They differ only in whether API and
   Web are restarted afterwards. The primary blue button is the *incomplete*
   path: after it, API/Web still run the old code and the follow-up lives in a
   different panel (Services → Update API + Web). The full path looks secondary.
   systemd mode already has one Pull that does everything, so the two modes
   use different vocabulary for the same intent.
2. **Mixed roles at equal weight.** A status query (Check), two mutations
   (Pull / Pull + Update) and a navigation (Git log) all look the same. Git log
   also appears in the operation panel and as the Git tab in Live output.
3. **Every impact chip is amber.** API/Web (handled automatically by the
   recommended action) look the same as Manager restart and Deployment files,
   which always need the operator afterwards.
4. **Local CMS schema gap.** In local mode neither pull applies CMS schema
   upgrades, and `repoNextSteps()` does not mention them. README requires
   `node scripts/setup-directus-schema.cjs --upgrade-only` **before** API and
   Web switch to the new code, but Pull + Update API + Web starts them right
   away.

## Design

### 1. One update button whose label follows the state

Action row: exactly two buttons in a fixed order. **Check for updates** is
secondary on the left, the update button is primary on the right (matching the
dialog's Cancel / Confirm order). The update button is always present, so the
layout does not shift between states:

| State (existing `repoNotice` logic) | Update button | Enabled |
| --- | --- | --- |
| `updatePending` (systemd) | `Retry update` | yes |
| `behind > 0` | `Pull N commits` | yes |
| `schemaPending` (systemd, not behind) | `Apply schema` | yes |
| blocked (unavailable, detached, no upstream, in progress, diverged, conflicts) | `Pull` | no. The reason is already in the notice; keep `title` |
| up to date, or only ahead | `Up to date` | no |

Delete the `data-repo="pull-update"` button. Its behavior moves into the
confirmation dialog (§3). Endpoints and the CLI (`stack pull-update`,
`repo pull`) are unchanged.

### 2. Git log becomes a quiet link

Take Git log out of the action row. The footer line under the buttons now reads
`▸ Checkout and commands` (the renamed disclosure) on the left and a text-style
`Git output` button on the right. It keeps `data-log="repo"` so the existing
handler switches Live output to the Git tab. Keep the operation panel's
"View Git log" as it is.

### 3. The confirmation dialog shows the plan

Extend `#actionDialog` into a plan dialog. Keep `confirmAction(message, label)`
working for every other caller, for example as a wrapper over the new function.

New API (client only): `confirmPlan({ title, summary, choices, selected,
afterSteps })` resolves to the chosen choice `value`, or `null` on cancel.

- `title`: `Pull N commits to <short>` (systemd retry: `Retry update`;
  schema: `Apply schema`).
- `summary`: the existing fast-forward sentence, plus `N local modifications
  will be kept.` when relevant.
- `choices`: an optional radio group (`<fieldset>` + `<legend>`, labels wrap
  their inputs). It appears **only in local mode, only when the update touches
  API, Web or dependencies**:
  - `pull-update`: **Pull and update API + Web**. Description: "Checks the
    update while the site keeps serving, then stops Web and API, pulls, installs
    dependencies[, rebuilds Production Web] and starts both. The site is
    offline during install and build. If a step fails, API and Web stay
    stopped." Confirm label `Pull and update`, button style `warn`.
  - `pull`: **Pull only**. Description: "API and Web keep running the code
    they already loaded[; Development Web may hot-reload]. Run Update API + Web
    later to load the changes." Confirm label `Pull only`, button style
    `primary`.
  - Mark the recommended option with a small "Recommended" tag after its label.
  - Default and recommended choice: `pull-update`. **Exception:** when
    `impact.schema` is set, default to `pull` and recommend it. The
    `pull-update` description then gains a warning line: "Starts API and Web
    before the CMS schema upgrade." (Order required by README.)
- No radio group (local without API/Web/deps impact, or systemd): one plan,
  described in `summary`. Confirm label as today (`Pull`, `Retry update`,
  `Apply schema`).
- `afterSteps`: an ordered list ("After pulling") that is recomputed whenever
  the radio changes. Order matters:
  1. CMS schema (local, `impact.schema`): `Upgrade the CMS schema before API
     and Web load the new code` plus a `<code>` line with
     `node scripts/setup-directus-schema.cjs --upgrade-only`.
  2. CMS (local, `impact.cms`): `Restart Directus CMS`.
  3. API/Web (local, choice `pull`, and API/Web/deps touched): `Run Update API +
     Web (Services panel)`.
  4. systemd services outside this checkout: `Deploy release units with
     <deployCommand>` (use the existing `repo.deployCommand`). Schema changes add
     `--upgrade-schema`. The release verifies its video fields and inverse relation
     before API/Web start, including a read-only deployment without the flag.
  5. `impact.manager`: `Restart Manager`.
  6. `impact.deployment`: `Review the changed deployment files`.

  With no steps, show "Nothing else to do afterwards."
- The confirm button's text and class follow the selected choice. Initial focus
  stays on Cancel (`autofocus`). Escape cancels. Dialog width
  `min(520px, calc(100vw - 32px))` when it has choices, otherwise 420px as
  today.
- `runRepoAction` posts to `/api/stack/pull-update` or `/api/repo/pull` based
  on the resolved choice. The operation label is `Pull and update API + Web` or
  `Pull` / `Retry update` / `Apply schema`.

Keep all of the systemd dialog's current consequence sentences (schema,
interruptions, rebuild, outside units), just restructured into `summary` and
`afterSteps`.

### 4. The impact row separates "touches" from "needs you"

Replace the single amber `Affects …` row under the incoming commits with up to
two labeled rows:

- **Touches**: neutral chips (`--line` border, `--muted` text, no amber):
  API, Web, Dependencies, CMS, CMS schema, Manager, Deployment files.
- **Afterwards**: amber chips with verb labels, for actions the operator must
  take whichever choice is made: `Restart Manager` (manager),
  `Review deployment files` (deployment), and in local mode `Restart CMS` (cms)
  and `Upgrade CMS schema` (schema). In systemd mode only Manager, deployment,
  and `Deploy release units` when affected services run outside the checkout.

If nothing is touched, show the single muted line `No service code changes`, as
today. Keep `IMPACT_LABELS` for Touches and add a separate map for the
Afterwards verbs.

### 5. Copy and labels

- The disclosure summary `Checkout, how updates work and commands` becomes
  `Checkout and commands`. Rewrite the local help paragraph for the single
  button: "Pull fast-forwards only to the commit you reviewed and keeps
  unrelated local edits. Its confirmation offers Pull and update API + Web
  (stop, pull, install, build, start) or Pull only." Keep the systemd paragraph
  and the command list.
- Operation label maps (EN ~L3250, ZH ~L3210): `pull-update` → `Pull and
  update API + Web` / `拉取仓库并更新 API 和 Web`.
- Server: `repoNextSteps()` local branch gains a CMS schema step before the
  API/Web step: `Upgrade the CMS schema with node
  scripts/setup-directus-schema.cjs --upgrade-only before updating API and
  Web.` Also update the 409 message `Nothing to pull; use Update API + Web
  instead.` (still valid, keep it).

### 6. Layout and CSS

- `.repo-actions`: `display: grid; grid-template-columns: repeat(auto-fit,
  minmax(140px, 1fr)); gap: 8px`. This replaces the generic `.svc-ops` flex
  wrap for this panel only; the other `.svc-ops` stay as they are. Keep the
  top border/padding that `.svc-ops` gives.
- `.repo-foot`: flex, `justify-content: space-between; align-items:
  baseline`. The `Git output` button gets a text style (no border or
  background, `--muted`, underline on hover/focus-visible) and a 42px min
  height under `pointer: coarse`, like other buttons.
- Neutral chip: border `var(--line-strong)`, background transparent, color
  `var(--muted)`. Amber chip: the existing `.impact b` style.
- Light and dark themes both use the existing tokens, so add no new colors.
- No horizontal scroll at a 320px viewport. Both buttons sit on one row at
  ≥ 300px panel width and stack below that.

## Phase B: local schema upgrade inside Pull and update (agreed 2026-12-22)

Phase A implements §1–6 exactly as written above. Phase B starts only after
Phase A lands, and then amends §3/§4.

Decision: the user voted yes (50% weight). Opus and Astra both reviewed it and
concluded "do it with conditions" (50% weight). The conditions below are the
merged result.

### B1. Scope

- **Windows local mode only.** Non-systemd service control goes through
  `powershell.exe` and `npm.cmd` (`scripts/manager-powershell.cjs`), so macOS
  is not supported. On darwin the dialog offers only Pull only plus the ordered
  manual steps. Hide the combined action and the `stack pull-update` CLI and
  explain why, instead of letting it fail partway through.
- **Pull and update API + Web** remains available for API, Web or dependency
  changes without a migration, even when CMS needs a restart. Schema changes
  alone or with API/Web changes also use the combined action.
- **Refuse a mixed update before downtime** only when
  `impact.schema && impact.cmsRuntime`. Include migrations owed after **Pull only** and use the
  recorded impact for a retry, even if upstream has moved. Choose **Pull only**,
  install any changed dependencies, restart Directus CMS, then **Apply schema**.
- `cmsRuntime` covers CMS startup files and extensions (including
  `scripts/directus-db-utils.cjs`, also a schema input) and root or CMS
  dependency graph changes. The new schema script runs from the project root
  and loads database drivers from the shared install. The API/Web install
  excludes both root and CMS. Compare resolved packages, declarations and root
  resolution settings (`overrides`, `workspaces`). A lockfile edit confined to
  API/Web does not qualify.
- Keep `impact.cms` as the broader restart hint for **Touches**, systemd and
  **Afterwards**. Root npm script edits, `scripts/run-service.cjs` and
  `config/resource-profile.cjs` alone set this hint without setting
  `cmsRuntime`. In local mode list **Restart Directus CMS** for either pull
  choice. When `rootOrCmsDependencies` is set, list the separate dependency
  installation before the restart.

### B2. Preflight (site still serving, zero changes on failure)

Hold the operation lock (`withOperation`) through to completion. Before
stopping anything:
1. Verify the reviewed commit (existing `prepare`).
2. Decide `migrate` = schema files changed, or a local pending migration
   exists.
3. Confirm the CMS service is running and healthy.
4. Confirm `ADMIN_EMAIL`/`ADMIN_PASSWORD` are present, an admin login works,
   and `GET /policies/me/globals` returns `admin_access: true`. The health
   check may use a service account, so it does not prove this.
5. Pin `DIRECTUS_URL` to the CMS service's own health origin, and never use
   `PUBLIC_URL` or a redirect target. This applies to both the preflight and
   the migration.
6. Confirm `logs/` is writable.

### B3. Sequence, checkpoints and retry

Extend `readSchemaUpdate`/`saveSchemaUpdate` and the pending record to local
mode. The record stores the **reviewed target**, `impact`, and the completed
phases.

| Step | Left in this state on failure | Retry |
| --- | --- | --- |
| preflight (B2) | Old HEAD, services untouched | Fix and run again |
| persist pending → stop Web → stop API | Old HEAD; report which services actually stopped | Retry resumes |
| fast-forward, verify exact HEAD | Both apps stopped; inspect the real HEAD | Retry checks HEAD == target |
| install API/Web dependencies | New HEAD, both stopped | Retry install |
| recheck CMS health → migration (fresh `node` process via `upgradeCmsSchema`, `windowsHide: true`, 5 min timeout, env-only credentials) → save the applied signature (pending kept) | New HEAD, both stopped; DB may be partially upgraded | Retry re-runs the idempotent migration |
| build Production Web | Schema applied, both stopped | Retry skips the completed migration |
| start API → health → start Web → health | API failure keeps Web stopped; a Web failure may leave API healthy; report the real state | Retry starts what is down |
| clear pending, invalidate status cache | — | — |

- Local `readRepoStatus` now sets `schemaPending`/`updatePending`, so the §1
  button shows **Retry update** / **Apply schema** in local mode too.
- A retry uses the **recorded target**, even if upstream has moved since then.
  An unexpected HEAD is rejected. Do not run another fetch or fast-forward when
  HEAD already equals the target.
- With a local pending migration, `refresh-app` (Update API + Web) refuses and
  points to **Retry update**, so it cannot start API/Web against an
  unmigrated schema.
- `stack pull-update [COMMIT]` resumes pending work with the recorded target.
  No new CLI command.
- **First run** (no `logs/schema-update.json`): the schema state is
  "unconfirmed". The notice says so and the button offers **Apply schema** as
  an explicitly disclosed one-time action. A pull without schema changes never
  runs the migration silently.
- Manager restart stays the last, separate action.

### B4. Schema script correctness (`scripts/setup-directus-schema.cjs`)

`isAlreadyExistsError` accepts **any** 400/409 for collections and relations,
so a malformed request can exit 0 and record a false "applied" signature. On
such an error, GET the collection/relation and accept only if it exists;
otherwise rethrow. Make sure secrets never reach `logs/schema.*.log`, and
redact token-shaped values in serialized error bodies.

### B5. UI and copy changes (amends §3/§4)

- Remove the §3 schema exception. When B1 supports the update, **Pull and
  update API + Web** is the default, and "CMS schema" moves from Afterwards to
  Touches.
- The dialog explains the added downtime: "The site stays offline while the
  CMS schema upgrades; some steps rewrite tables." It warns that active uploads
  and conversions are interrupted.
- A mixed update (B1) or darwin disables the radio option and shows the reason,
  with Pull only preselected and the ordered manual steps.
- `repoNextSteps()` / the result message skips the schema instruction when the
  migration already ran.
- Schema-only commits (no API/Web/deps) still show the radio group, because
  they need the API/Web restart after migration.

### B6. Tests

- `scripts/test-manager-lifecycle.cjs`: first run (no signature), unchanged
  signature, schema-only commit, failed admin auth or `admin_access: false`
  (zero changes), refused mixed update (zero changes), failure injected at each
  B3 step followed by a successful retry, retry after upstream moved (uses the
  recorded target), `refresh-app` refused while pending, darwin refusal.
- `tests/manager-repo-browser.cjs` (Windows run): seeded signatures, simulated
  local migration/health, the button shows Retry update after an injected
  migration failure, and the dialog default and disabled reasons.
- If the disposable Directus fixture (`tests/security-cms-integration.cjs`)
  runs locally: `--upgrade-only` twice against existing content, custom
  presets and validation; a rejected relation fails the run; logs contain no
  secrets. If it cannot run, report that instead of skipping it silently.

## Out of scope

- **C. "Running older code" badge** on API/Web service cards after a Pull only.
  It would record the revision that Manager-started services loaded.

## Acceptance

- The local panel shows two action buttons and the Git output link. There is
  no `data-repo="pull-update"` element. Clicking `Pull N commits` opens the plan
  dialog. Choosing each radio and confirming calls the matching endpoint with
  the reviewed `target`.
- The confirm label and style follow the radio. Cancel and Escape send nothing.
- With a schema-touching update in local mode, `Pull only` is preselected, the
  warning shows under `Pull and update API + Web`, and step 1 is the schema
  command.
- The systemd run (`--linux`) keeps its current server call sequences. Its
  dialog has no radio group.
- The impact row separates neutral Touches chips from amber Afterwards chips.
- `node tests/manager-repo-browser.cjs` and `node tests/manager-repo-browser.cjs
  --linux` pass after updating them for the new flow, as do
  `node tests/manager-update-browser.cjs` and the `node --test` manager suites
  named in `docs/deployment.md`.
- `docs/deployment.md` § Git updates describes one Pull button with two
  choices, and the local schema step.

## Phase R: review fixes (agreed 2026-12-22)

Source: a two-way review (Opus O-1…O-6, Astra AX-1…AX-12). Every finding was
confirmed by both reviewers; Astra reproduced each one in isolated
experiments. The user asked to fix **all** of them. The central invariant:
**every update executes exactly the reviewed target, and failed work can be
explicitly superseded by a newly reviewed fast-forward.** Phase R amends B3
("a retry uses the recorded target") by adding the supersede path. The rest
of A/B stays as is.

### R1. Reviewed-target authorization and supersede (O-1, AX-1, AX-5)

Problem: `prepareLocalUpdate` silently replaces an explicit target with
`pending.target` (AX-1). It also offers no way past a broken pending commit X:
Retry, Pull only, Pull and update, and Update API + Web all stay on X or are
refused, and a manual `git pull` gives "Unexpected HEAD" (O-1). An Apply
schema request can turn into a pull (AX-5).

Three distinct intents, all validated under the operation lock before any
service action:

1. **Retry.** No target, or a target equal to `pending.target`, resumes the
   recorded target. Any other explicit target **without** supersede intent is
   rejected (409) before anything runs, naming the pending target. This
   covers stale dialogs and two operators.
2. **Supersede.** The request carries `target: Y` and `supersedeTarget: X`,
   where X must equal `pending.target`; otherwise it is rejected as stale.
   Allowed only when:
   - the recorded branch is checked out and no Git operation is in progress;
   - HEAD == X, so the pending pull checkpoint is complete, reconciling an
     interrupted pull whose HEAD already reached X;
   - `repoUpdater.prepare(Y)` proves Y is on the advertised upstream, strictly
     fast-forwards from X and preserves local work.

   A schema-only pending record (`from === target`) has no outstanding Git
   step, so supersede is allowed from HEAD == X. Reject a supersede before X
   was reached, an unrelated manual HEAD movement, and a stale
   `supersedeTarget`.
3. **Apply schema** (`applySchema: true`). The target must equal the current
   HEAD. The request never fetches or fast-forwards, and it needs no upstream
   ancestry check, so a locally-ahead branch works (fixes AX-12's ahead case).
   It never silently resumes another operation: with a pending record it is
   rejected in favour of Retry.

**Replacing the record.** Run preflight (B2) for the new plan first, then
atomically write the new record:
- `from = X`, `target = Y`, the new commit count;
- `impact` = the union of the outstanding impact from X and the new impact
  from Y;
- the pull, install, build and service checkpoints reset;
- a completed `schema:migrate` kept only if the effective schema signature
  (R3) is unchanged between X and Y.

Restart consent is never persisted or transferred. If validation or the write
fails, the old record stays usable.

**Mixed case.** The pending migration plus Y's CMS runtime change trips the B1
refusal for the combined action. Allow an explicitly reviewed **superseding
Pull only**:
- persist the intent before moving Git;
- after verifying HEAD == Y, clear the app pending record;
- keep the migration requirement (`required`).

The operator then installs dependencies, restarts CMS, and chooses Apply
schema. `/api/repo/pull` accepts `supersedeTarget` for this.

**UI.** In the Retry state the panel keeps showing the incoming commits after
Check for updates (today it hides them whenever `updateTarget` is set). The
plan dialog offers:
- "Retry update to X" (default);
- "Update to Y (N commits)", which carries the union impact, the downtime
  warning and its after-steps. When combined is refused, the option reads
  "Pull Y only".

The restart checkbox is recomputed for the selected plan and always starts
unchecked.

**CLI.**
- `node scripts/service-control.cjs stack pull-update` with no commit retries.
- `stack pull-update <COMMIT>` retries only if COMMIT equals the pending
  target. Otherwise it fails with a message showing
  `stack pull-update <NEW> --supersede <PENDING>`.
- `repo pull <NEW> --supersede <PENDING>` handles the mixed case.
- Messages never recommend a command that the server then refuses (AX-12).
  When a migration is required, recommend Apply schema or
  `stack pull-update <current-HEAD>`.

### R2. Shared migration guard for app launches (AX-2)

On Windows local mode, while a migration is pending (a pending record with
schema impact and `schema:migrate` not done) or required (`required`, or a
signature mismatch against a confirmed signature), reject every API/Web
launch path under the lock:
- standalone start, restart and rebuild-restart;
- Web mode switch;
- CLI service starts;
- the API/Web part of start-all and restart-all;
- restarts triggered by configuration apply (env) or token save.

Preflight composite actions before stopping anything or changing
configuration, so a refused restart-all never stops services first. PostgreSQL
and CMS start/restart, every stop action, and configuration save-only stay
available, because Retry needs a healthy CMS. The checkpointed update itself
may start API/Web once its migration has succeeded. The first-use
"unconfirmed" state alone does **not** block unrelated app updates.
`refresh-app` keeps its stricter refusal during any pending update. The
client disables the same controls and shows the same reason as the server.

### R3. Schema signature and checkpoint consistency (AX-6, AX-4, AX-3)

- **Read recovery metadata before hashing.** Parse and validate
  `logs/schema-update.json` first. Status, Retry and the error messages must
  stay readable even when the signature cannot be computed.
- **Use the on-disk schema contract.** Resolve the schema input list
  (`SCHEMA_FILES`) from the current on-disk `scripts/manager-repo.cjs`. When
  that file differs from the loaded copy, read the list in a fresh `node`
  process with a bounded timeout and output, and cache it by file hash so
  status polling does not spawn a process every time. Keep the existing
  signature format.
  - A file that the current list no longer names drops out of the signature.
  - A file the list still requires but that is missing gives an explicit
    "signature unavailable" state. It blocks recording success and shows a
    clear reason, but never throws away the recovery record.
  - Systemd uses the same calculation.
- **Honor a completed `schema:migrate` only while it still matches.** The
  saved applied signature must equal the current signature. On a mismatch,
  invalidate `schema:migrate` and every later checkpoint (build, starts), set
  the status to schema pending, and re-run the preflight on retry. Preflight,
  retry and status all use one predicate.
- **Pull only records intent before moving Git** (all Windows Pull only runs
  whose plan touches schema, first use included). Persist
  `{ intent: { from, target, schema } }` first. After the fast-forward,
  convert it to `required`. On the next read, reconcile an interrupted intent
  against the actual HEAD:
  - HEAD == target means `required`;
  - HEAD == from means discard the intent;
  - anything else is reported as unexpected.

  A failed pull must never invent a migration requirement.

### R4. Retry recovers unhealthy processes (AX-7)

When an update or retry reaches an API/Web start step that is not yet
checkpointed:
- leave a healthy service as it is;
- start a stopped one;
- if the port is held but the health check fails, stop the service through
  the existing ownership-checked stop path, then start it fresh and wait for
  health.

If ownership cannot be established, fail with an explicit "stop <service>
first, then Retry update" instruction rather than waiting again. A healthy API
must survive a Web-only recovery.

### R5. Relation verification (AX-8)

`verifyExisting` for relations also compares `related_collection` (and
`collection`/`field`) with the expected definition. On a mismatch, rethrow the
original POST failure so no applied signature is saved. Test this against the
disposable Directus fixture: an existing `external_projects.cover_image` that
points to `directus_users` must make `--upgrade-only` exit non-zero.

### R6. Diagnostics and redaction (AX-9, O-2, O-4)

- **Diagnostics (O-2).** `setup-directus-schema.cjs` errors keep the method,
  path and status, and add a bounded diagnostic: Directus
  `errors[0].extensions.code` plus `errors[0].message`, each sanitized and
  truncated (≤ 300 chars). Never include the raw body, request payloads or
  headers. `main()` prints that bounded message. The Schema log must show,
  for example, `INVALID_PAYLOAD: Field description is required`.
- **Redaction (AX-9).** Before running the migration, reject a
  credential-bearing CMS URL (`user:pass@`). `redact()` also:
  - masks URL userinfo (`scheme://[redacted]@host`) independently of
    environment variable names;
  - masks tokens and passwords inside escaped or serialized JSON, for example
    `\"access_token\":\"…\"`.
- **Commit IDs (O-4).** Before redacting, replace the commit hashes Manager
  already knows (HEAD, `from`, target) with placeholders, then restore them
  afterwards, so those IDs stay readable. Keep the generic long-token rule for
  everything else; do not add a blanket 40-hex exemption.

### R7. Release-only systemd plan and recovery visibility (AX-10, AX-11)

- **Release-only plans (AX-10).** The systemd status exposes `canMigrate` (all
  three units run from this checkout). The dialog derives its schema copy and
  its after-steps from that flag. When migration is unsupported and the update
  touches schema (including a schema-only change), it must not promise an
  automatic upgrade. It lists "Deploy release units with <reviewed deploy
  command>" and never says "Nothing else to do afterwards". The backend
  result message matches.
- **Task panel covering Retry (AX-11).** The task panel's sticky exception
  applies whenever `repo.updatePending` is set, on both platforms. Run the
  existing Retry hit-target assertion for Linux too.

### R8. Partial success and housekeeping (O-6, O-3, O-5)

- **Partial success (O-6).** If the post-update Manager restart preflight
  fails, the operation still ends **succeeded**. Its message reads
  "Applications updated. Manager restart failed: <reason>", and it keeps the
  structured app results. The client reconnects only when the Manager
  preflight step *succeeded* and a restart was accepted, not merely because
  the step exists.
- **Session cleanup (O-3).** `preflightLocalSchema` logs out in `finally` by
  POSTing `/auth/logout` with the refresh token. It accepts an empty 204, and
  a cleanup failure never hides the original preflight error. Do this on both
  policy success and rejection.
- **Wording (O-5).** Keep the conservative dependency classification. Change
  the follow-up to "Verify root/CMS dependencies and install any remaining
  changes before restarting CMS."

### R9. Tests

Real temporary Git repositories, the real orchestration and journal, and
simulated Windows and systemd service effects. Where noted, use the
disposable Directus fixture.

- **R1:**
  - two operators with stale confirmations are rejected with no checkout,
    migration, service action or restart;
  - a plain retry stays on X after upstream moves;
  - an explicit supersede from broken X to Y succeeds, for both a migration
    failure and a Production Web build failure;
  - supersede is rejected before X was reached, after an unrelated HEAD move,
    and with a stale `supersedeTarget`;
  - an Apply schema request that would pull is rejected;
  - Apply schema works on a locally-ahead branch;
  - the mixed supersede (Pull only, then CMS recovery, then Apply schema)
    completes;
  - CLI messages match what the server accepts.
- **R2:** each API/Web launch path, start-all, restart-all, env apply and token
  restart is refused during a pending migration with nothing stopped first.
  PostgreSQL/CMS start, stops, and unrelated first-use app updates still work.
- **R3:**
  - a schema input renamed, removed or added across an update, including the
    clean-tree "X adds a schema input" case with a Manager restart between
    migration and retry;
  - equal, changed and unavailable signatures;
  - an injected failure before and after the first Pull only fast-forward;
  - status always stays readable and no invalid applied signature is saved.
- **R4:**
  - a persistent HTTP 503 until a fresh launch, for API and Web separately;
  - a healthy API survives a Web-only recovery;
  - an unidentified listener is not killed.
- **R5/R6 (Directus fixture):**
  - a wrong-target relation fails;
  - a rejected POST shows its validation code;
  - nested serialized secrets and credential URLs are redacted;
  - the known commit IDs stay readable;
  - the preflight logs out on success and on rejection (session count back to
    baseline).
- **R7/R8 (browser):**
  - the release-only schema plan;
  - the Linux Retry hit test;
  - the partial restart failure is shown as success plus a failure note, with
    no reconnect;
  - the dependency wording.
- **Existing suites** must keep passing:
  - `node tests/manager-repo-browser.cjs` and `--linux`;
  - `node tests/manager-update-browser.cjs`;
  - `node --test scripts/test-manager-powershell.cjs scripts/test-manager-lifecycle.cjs scripts/test-manager-launcher.cjs`;
  - `node --test tests/manager-repo.test.cjs tests/manager-tasks.test.cjs`.

### R10. Docs

Update `docs/deployment.md` and `docs/linux-deployment.md`:
- the supersede path and its CLI form;
- the guard on app launches;
- the signature contract;
- the retry behavior for unhealthy services;
- the partial-success wording.

Remove "Keep `logs/schema-update.json` in place" as the only guidance. Instead
describe the supported way out (supersede), and say that deleting the record
is an unsupported last resort.
