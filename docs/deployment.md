# Deployment Notes

## Windows Local Server

Recommended production layout:

```text
D:\path\to\project\
├── apps\
│   ├── web\
│   └── cms\
├── media\
├── deployment\
└── docs\
```

## Runtime Services

- Frontend: Next.js on `127.0.0.1:3000`
- CMS: Directus on `127.0.0.1:8055`
- Upload API: Node.js service on `127.0.0.1:8060`
- Media: Nginx forwards `/media/` to the Node API's guarded file handler
- HTTPS: configured manually in Windows Nginx

## Next.js security update (2026-10-22)

The Web workspace pins Next.js 16.4.1 and its lockfile resolves the Next.js image
decoder to Sharp 0.35.5. Install from the updated lockfile and create a new
production build; restarting an old `.next` build does not apply this update.

For the Windows deployment, stop Web before replacing its installed dependencies,
run `npm install --workspace @multi-master-video-blog/web --include-workspace-root=false`,
then run `npm run web:rebuild-restart` in Production mode. For a development
instance, restart Web after installing instead. For Linux/systemd, build a fresh
release using the configured environment and restart `video-blog-web`; for Docker,
rebuild the Web image and recreate the `web` container using the deployment's
existing Compose files and environment.

This isolated Web dependency update requires **Web to restart**. API, Directus,
PostgreSQL, Manager and Nginx do not need restarting for this commit. Later API,
CMS or proxy changes have their own deployment requirements. Installation/build
commands must run on the deployment host; a Git push alone does not update a
running process.

Web 工作区固定 Next.js 16.4.1，其图像解码依赖锁定为 Sharp 0.35.5。部署时必须
安装新锁文件中的依赖、重新构建并重启 **Web**；直接重启旧 `.next` 构建不会生效。
Windows 生产环境先停止 Web、安装 Web workspace 依赖，再执行
`npm run web:rebuild-restart`。Linux 重启 `video-blog-web`；Docker 重新构建并替换
`web` 容器。仅此提交无需重启 API、CMS、PostgreSQL、Manager 或 Nginx。

## Security Checklist

- Require login for CMS access.
- Do not expose the database directly to the public internet.
- Do not commit `.env` files.
- Do not commit SSL certificates or private keys.
- Disable directory browsing for media paths.
- Open only required public ports, normally `80` and `443`.
- Back up the database and media directory regularly.

## Nginx

Use `deployment/nginx/windows-nginx.example.conf` as a reference only. Put real production values in the actual Nginx configuration directory on the server, not in this repository.

## Production Commands

Apply the CMS model and run the release checks. Manual list ordering needs
`sort_order` on posts and albums: until it exists those lists keep their date
order and saving an arrangement reports the missing migration. To add only those
two fields, run `node scripts/setup-directus-schema.cjs --content-order-only`. The
API must also be restarted on the new code, or saving reports that it is out of date.

```powershell
npm run setup:cms-schema
npm run test:cms-schema
npm run test:cms-crud
npm run test:api
npm run test:album-api
npm run test:web
npm run build:web
```

Production Web builds use `apps/web/tsconfig.build.json`, which inherits the
normal strict settings and excludes only `node_modules` and `.next/dev/types`.
Development keeps `tsconfig.json`; `NEXT_TSCONFIG_PATH` still overrides both for
isolated fixtures. This prevents validators from an earlier `next dev` session
from referencing deleted layouts during a later production build. Source files
and the current `.next/types` production validators are still type-checked.
Run `node --test tests/web-build-types.test.cjs` for the regression checks.

When diagnosing a type-check failure through Manager, inspect
`logs/web.build.out.log` as well as `logs/web.build.err.log`: the TypeScript CLI
writes diagnostics to standard output. After correcting a failed build, use
**Build + Restart** / `npm run web:rebuild-restart` before attempting Web Start.

Start local services:

```powershell
powershell -ExecutionPolicy Bypass -File deployment/windows/start-services.ps1
```

Stop local services:

```powershell
powershell -ExecutionPolicy Bypass -File deployment/windows/stop-services.ps1
```

Run health checks:

```powershell
npm run health
```

## Manager service controls

By default Manager controls PostgreSQL, Directus CMS, Upload API and Frontend Web.
Use the [server role selector](manager-video-worker.md) to run only a Video
Worker or add one to the full site. In combined mode the worker starts before
the API. The Windows Task Scheduler controls for the site, Manager and worker
are independent. The service sequences below describe the default role. Its page
and CLI share the same lifecycle functions and cross-process operation lock.
The Manager itself is separate: its **Service Manager** panel monitors the Manager
process and can restart it (see [Git updates and Manager restarts](#git-updates-and-manager-restarts));
`npm run manager:restart` does the same from a terminal. Sign in again afterwards
to obtain a new session and CSRF nonce. These controls target the Windows deployment.

| Service | Start | Stop | Restart | Inspect |
| --- | --- | --- | --- | --- |
| PostgreSQL | `npm run postgres:start` | `npm run postgres:stop` | `npm run postgres:restart` | `postgres:status`, `postgres:health` |
| Directus CMS | `npm run cms:start` | `npm run cms:stop` | `npm run cms:restart` | `cms:status`, `cms:health` |
| Upload API | `npm run api:start` | `npm run api:stop` | `npm run api:restart` | `api:status`, `api:health` |
| Frontend Web | `npm run web:start` | `npm run web:stop` | `npm run web:restart` | `web:status`, `web:health` |

Run the inspect aliases with `npm run` as well. All aliases invoke
`node scripts/service-control.cjs <service> <action>`; existing PowerShell
wrappers remain available, with a 90-second default startup-health deadline.
PostgreSQL control may require an Administrator terminal/Manager process.

- **Start** is idempotent and waits for process HTTP health. An occupied but
  unhealthy port fails rather than being reported as a successful start.
- **Stop** waits for the service/port to stop. The UI disables it for a stopped
  service, while the CLI still accepts an idempotent stop.
- **Restart** stops then starts the selected service. Production Web reuses its
  existing `.next/BUILD_ID` build; ordinary Start/Restart never build implicitly.
  A missing production build reports the corrective command.
- **Build + Restart** / `npm run web:rebuild-restart` stops Web, runs `build:web`,
  starts it and waits for health. It is available only in Production mode; use
  Restart in Development or switch to Production. A build failure leaves Web
  stopped and does not start an incomplete bundle. Inspect the **Build** log,
  fix the build and run Build + Restart again.
- **Update API + Web** / `npm run services:update` stops Web and API, installs
  their workspace dependencies, builds production Web, then starts API followed
  by Web with health checks. Development skips the build. Installation uses
  `npm install --workspace=@multi-master-video-blog/api --workspace=@multi-master-video-blog/web --include-workspace-root=false --include=dev --no-audit --no-fund`
  from the project root, honoring the checked-in package manifests and lockfile.
  It deliberately avoids `npm ci`, which removes the shared dependency tree.
  PostgreSQL and CMS are not restarted; CMS-only and root dependency updates
  still require a separate maintenance procedure. Registry access and write
  permissions for the project are required. To pull Git changes in the same
  operation on Windows, choose **Pull and update API + Web** in Source repository.
  **Update API + Web** does not migrate the CMS. If a Git update is incomplete,
  choose **Retry update**. After pulling a schema change separately, choose
  **Apply schema** before loading the new app code. Both actions include the
  app update. For a standalone install or build failure, both apps stay stopped.
  Fix the error, then retry **Update API + Web**. The persistent
  operation panel reports installation progress; **Dependencies** displays
  `logs/app.dependencies.out.log` and `logs/app.dependencies.err.log`.
  After deploying this controller change, restart Manager once to load it;
  merely clicking Update in an already-running older Manager uses the old flow.
  Regression checks: `node --test scripts/test-manager-powershell.cjs scripts/test-manager-lifecycle.cjs scripts/test-manager-launcher.cjs` covers sequencing, failures and
  offline fixture package installation; `node tests/manager-update-browser.cjs`
  checks the authenticated UI with isolated, simulated Windows service effects.
  Browser evidence is saved in `test-results/manager-auto-install`.
- `npm run services:start` starts PostgreSQL → CMS → API → Web, stopping on the
  first failed startup. `services:stop` attempts Web → API → CMS → PostgreSQL,
  retaining every failure. `services:restart` performs both phases and tries to
  restore service availability even if a stop failed; the overall result still
  reports that failure. `services:status` / `services:health` inspect the stack.
- Single-service actions do not silently restart dependent services. Stop/restart
  confirmation explains the interruption; finish uploads/conversions first.

### Git updates and Manager restarts

The **Source repository** panel updates the checkout that Manager, CMS, API and
Web run from. **Check for updates** runs `git fetch` and lists incoming commits.
**Touches** identifies the affected components. **Afterwards** flags follow-up
work. The confirmation lists the steps remaining for your choices. **Git output** opens
the Git tab in Live output. Updates fast-forward to the exact commit shown in
the confirmation, even if upstream has moved since. Manager never resets,
stashes, cleans or merges. Before changing anything it refuses local commits or
a diverged branch, a merge or rebase in progress, local edits to files the
update changes, and untracked files (including ignored files) that an incoming
file would replace. A deleted upstream branch or a branch switch after preflight
also stops the pull. Local edits to other tracked files (for example customized
Compose or Nginx files) are kept.

Click **Pull N commits** to review the plan and the ordered **After pulling**
steps. On Windows the dialog offers two methods for API, Web, dependency or
CMS schema changes, including commits that only change the schema.

- **Pull and update API + Web** is the default for supported updates.
  `node scripts/service-control.cjs stack pull-update [COMMIT]` runs the same
  workflow. Manager verifies the reviewed commit while the site is serving.
  For schema changes, Directus must be running and healthy. Manager also signs
  in with `ADMIN_EMAIL` and `ADMIN_PASSWORD` from the CMS configuration and
  checks `admin_access` and closes the temporary administrator session even
  when the policy check fails. Both the check and migration use the CMS health
  origin and reject redirects and credentials embedded in the URL. If preflight or saving the first checkpoint
  fails, HEAD and the running apps stay untouched.
- **Pull only** fast-forwards the checkout. The apps keep running their loaded
  code. Development Web can hot-reload, so stop it first if necessary. Choose
  **Apply schema** after a schema change or **Update API + Web** in Services
  for app changes alone.

Finish active uploads and conversions before confirming an app update. Manager
stops Web and API, fast-forwards, installs their dependencies, rechecks CMS
health and runs `node scripts/setup-directus-schema.cjs --upgrade-only` when
required. Some steps rewrite tables. The site stays offline through installation,
migration and the Production Web build. Manager starts API and waits for a
healthy response before starting and checking Web. It leaves CMS running.

On Windows, a CMS restart reminder alone leaves **Pull and update API + Web**
available. Without a schema upgrade, even a shared dependency change can use
the combined method. **Afterwards** lists **Restart Directus CMS** when needed.
The combined install targets API and Web and can also resolve shared packages.
Verify root/CMS dependencies and install any remaining changes before restarting CMS.
An API/Web-only lockfile change does not require CMS maintenance.

Manager disables the combined method before stopping either app only when a
schema upgrade is required **and** the same update changes CMS runtime files
or root/CMS dependencies. This includes an upgrade still due after **Pull only**.
Choose **Pull only**, install any changed dependencies and restart Directus CMS.
Once CMS is healthy, choose **Apply schema**. Changes confined to root npm
scripts, `scripts/run-service.cjs` or `config/resource-profile.cjs` can prompt a
CMS restart but do not prevent an automatic schema upgrade.

On macOS only **Pull only** is available because local service automation needs
Windows PowerShell and `npm.cmd`. Handle any CMS install and restart first,
run `node scripts/setup-directus-schema.cjs --upgrade-only` against the target
CMS for schema changes, then install app dependencies, rebuild Production Web
if needed and restart API followed by Web.

On first use without an applied signature, the Windows panel reports the
schema as **unconfirmed**. Choose **Apply schema** on a current checkout to
run the one-time upgrade, or pass the full current HEAD ID to `stack pull-update`.
An unrelated pull or app launch can proceed while the schema is unconfirmed.
**Apply schema** targets the current HEAD, even on a locally ahead branch. It
does not fetch or move Git. An incomplete update must be retried first.
After confirmation, **Source repository** shows the current step and the
result below the buttons. If the request times out, check **当前任务** before
retrying. The upgrade may already be running.

#### Recovering a Windows update

If a combined update fails, check the operation summary and the **Git**,
**Dependencies**, **Schema** or **Build** log. A failed migration can leave
partial database changes. The Schema log includes the Directus method, path,
status and a bounded, sanitized diagnostic. Check the relation target as well
as the field name if a relation POST failed.

**Retry update** defaults to the saved commit X. The equivalent command is
`node scripts/service-control.cjs stack pull-update`. An explicit commit must
equal X. Once HEAD has reached X, retry skips fetching and pulling. An
unexpected branch, manual HEAD move or unfinished Git operation blocks retry.
A failed migration runs again. An unchanged successful migration survives a
build or startup failure. Retry leaves healthy services running, starts stopped
ones and relaunches an identifiable unhealthy listener. If ownership is unclear,
identify and stop the indicated service first, then choose **Retry update**.

If X itself is broken, use **Check for updates** and review the incoming commits.
Once the recorded branch is at X, open **Retry update** and choose **Update to Y**
to replace the failed plan with a verified fast-forward. The same option works
after a schema-only failure at X. The replacement combines outstanding changes
with Y, checks prerequisites before downtime, and resets installation, build
and startup progress. Review the Manager restart checkbox again. If the
migration needs a new CMS runtime, choose **Pull Y only**, verify dependencies,
install remaining changes and restart CMS before **Apply schema**.

Use the full reviewed commit IDs in place of NEW and PENDING. The first command
runs the combined update. The second is for the mixed CMS case.

```sh
node scripts/service-control.cjs stack pull-update NEW --supersede PENDING
node scripts/service-control.cjs repo pull NEW --supersede PENDING
```

While migration is pending or required, Manager and its CLI block API/Web
starts, restarts, rebuilds, Web mode switches, stack starts and restarts,
token rotation and configuration actions that would relaunch either app.
Manager checks before stopping services or saving changes. Save-only edits,
stops, and PostgreSQL and CMS controls remain available. **Update API + Web**
also waits for any incomplete combined update, including a build failure.

#### Schema records and systemd

`logs/schema-update.json` stores the applied signature and recovery progress.
The signature hashes the ordered names and contents in the on-disk
`SCHEMA_FILES` list from `scripts/manager-repo.cjs`. A changed input invalidates
migration and subsequent build and start checkpoints on Windows. Restore
missing required inputs if the signature is unavailable. Manager keeps the
recovery record and cannot mark that migration complete. Windows **Pull only**
records a schema change before moving Git and reconciles an interruption
against HEAD. Deleting the record is an unsupported last resort that loses
the verified recovery state. Use the reviewed replacement workflow above.

On systemd the dialog shows one plan. Only a checkout running CMS, API and Web
together can migrate automatically. **Retry update** resumes incomplete work
for the affected units. **Apply schema** is available on a current checkout
with a pending upgrade. For separate releases, follow **Deploy release units**
using the displayed command pinned to the reviewed commit, including for
schema-only changes. The Windows replacement commands and launch guard do
not apply to systemd.

#### Restarting Manager after an update

On Windows and systemd, a pull that changes loaded Manager files offers
**Restart Manager after a successful update** when the launcher is available.
The option starts unchecked. If selected, the server waits for the chosen
update steps and health checks, verifies the new controller and saves the
result before requesting a restart. You can close the tab during the update.
A failed update or preflight leaves the current Manager running. If only the
restart preflight fails, the operation remains successful and reports
`Applications updated. Manager restart failed: <reason>`. The app results stay
visible and the page stays connected. Correct the reported issue and use
**Restart Manager** to retry just that step. **Restart all** operates on the selected
role's services and leaves the Manager running.

- This repository is public: a checkout cloned over HTTPS fetches anonymously
  and needs no credentials. Credentials matter only for a private fork or an SSH
  remote (GitHub requires a key over SSH even for public repositories). Git
  cannot prompt in the hidden Manager process, so those credentials must work
  non-interactively for the account that runs Manager: Git Credential Manager
  with a stored credential, a token, or a read-only deploy key whose host is
  already in `known_hosts`. OpenSSH runs with `BatchMode=yes` unless
  `core.sshCommand`, `GIT_SSH_COMMAND` or `GIT_SSH` is set. Fetch stops after
  120 seconds instead of waiting for a prompt.
- An elevated (Administrator) Manager may see the checkout as owned by another
  account. Git then reports *dubious ownership*; run the `safe.directory`
  command it shows as that account. Set `MANAGER_GIT_PATH` if `git.exe` is not
  on the Manager's `PATH`.
- CLI: `node scripts/service-control.cjs repo status|fetch|pull [COMMIT]`. Output
  goes to `logs/git.out.log` and `logs/git.err.log` (the **Git** log tab).
  HTTP: `GET /api/repo`; `POST /api/repo/fetch`; `POST /api/repo/pull` and
  `POST /api/stack/pull-update` require `{"target":"<full commit ID>"}` and
  return 202 like other operations. Both accept the optional boolean
  `restartManager` for an update that changes the loaded controller. On Windows
  **Apply schema** sends `"applySchema": true` to the stack endpoint with the
  current HEAD so an old pull request cannot trigger a first-time migration.
  To replace an incomplete Windows update, send `target` set to the new commit
  and `supersedeTarget` set to the saved one. Stale confirmations return 409.
- Run `node --no-node-snapshot --test tests/manager-schema-integration.cjs`
  to check relation targets, repeatable upgrades, diagnostics and administrator
  session cleanup with disposable Directus and SQLite instances.

The **Service Manager** panel shows the Manager's PID, uptime, memory, event-loop
p99 delay, status response time and supervisor. When files Manager loaded have
changed on disk, typically after a pull, it reports **Restart needed**.
**Restart Manager** refuses while an operation runs (including CLI and startup
scripts). It loads the code on disk in a separate Node process, checks that
login stays enabled and compares the host, port and base path. For a changed
address, update the proxy and restart from the original launcher.

On Windows the dashboard starts the replacement directly with the same Node
executable, account and environment. The old Manager checks the replacement's
login and address over a private channel before releasing its port. It exits
only once the new process confirms it is listening. If the replacement exits
early, the old Manager keeps or reopens its listener. After 60 seconds it
cancels a stalled replacement. `npm.cmd run manager:restart` still uses
`deployment/windows/manager-service.ps1`. Use that command once after updating
an older Manager whose dashboard restart fails.

**Copy error log** copies the displayed
failure and recent output from `manager.restart.log` and `manager.err.log`.
The last timestamped step identifies where the handoff stopped progressing.
On systemd installations using the journal, the copy includes recent combined
unit output. Review the text before sharing it, even with credential masking.
On macOS, restart a foreground Manager in its terminal.
The other services keep running. The page polls a lightweight
Manager endpoint for up to 90 seconds, including if the restart acknowledgement
was lost. A new instance identifier confirms the handoff. Sessions are in
memory, so sign in again to review the last operation. On timeout, check the
launcher log and `logs/manager.err.log` before retrying. For systemd setup see
[Linux deployment](linux-deployment.md).

### API upload-storage lock after a Windows restart

Windows force-stop can leave the upload spool's lock directory behind. Its lease
expires after 30 seconds without the owning API's heartbeat. API startup now
waits and retries for up to 35 seconds before failing; the Manager's default
90-second health deadline allows this recovery. Do not lower that deadline below
the lock recovery window. A live owner's heartbeat continues to block a second
API process: the retry does not delete or override an active lock.

`ELOCKED` / `Lock file is already being held` is a storage-ownership conflict,
not evidence of missing Directus schema. If it persists, stop duplicate API
instances sharing `VIDEO_UPLOAD_ROOT` and retry; do not manually delete their
active lock or run schema changes to address this error. For an older deployed
API, after confirming that its previous process has exited, wait at least
35 seconds before starting it again. Never delete the upload directory: it holds
resumable upload data.

Service, stack and Web-mode POST endpoints return **202** once the operation lock
is acquired, with `{ok:true, operation:{id,...}}`. This is acceptance, not success.
Poll authenticated `GET /api/operations/<id>` for `running`, `succeeded`, `failed`
or `interrupted`; `/api/status` also includes the latest operation. Conflicting
commands return 409. The CLI continues to wait and returns a nonzero exit code
on failure, including partial stack results.

The UI shows named per-service phases, keeps refresh/log viewing available, and
disables duplicate mutations. Refreshing or closing the page does not cancel
work. The **当前任务** list covers PostgreSQL, CMS, API and Web commands, including
stack actions, and shows the active service phase (for example, “当前正在重启web”).
The shared lock allows one command at a time. Finished tasks leave this list;
their result remains in the operation detail panel. Connection failures mark the
displayed task state as unconfirmed instead of implying completion.
The latest bounded record is saved to `logs/service-operation.json`, so CLI
operations and page reloads share progress. The current process also retains up
to 12 recent records. A controller crash without a recorded result is shown as
interrupted once its lock is released/stale. An interrupted or unreachable
operation is not automatically retried: refresh actual service state first.
The journal excludes credential request/result fields and is not an audit log.

## Upload API Security

Set a strong `UPLOAD_API_TOKEN` in `apps/api/.env`. Keep `8060` bound to `127.0.0.1` and expose uploads through Nginx `/api/` only.

The same token protects album creation, album editing, photo uploads, cover
selection, reordering, publication changes, and deletion. It is entered in
the page component and must never be placed in a `NEXT_PUBLIC_*` variable,
URL, cookie, or browser storage.

The author menu exchanges this token for a fixed six-hour in-memory session.
Only a random session ID is sent in the HttpOnly `author_session` cookie
(`Path=/api`); the API stores its SHA-256 digest. The readable `author_hint`
cookie is only a client-side hint and never grants access. Opening or returning
to a browser window checks the server session even if readable hints are missing;
a valid session also restores the author controls. The persistent session cookie
survives browser restarts within its original six-hour expiry, provided the browser
retains site cookies and the API process remains running. Session responses
are `no-store`; public page rendering does not read session or device cookies. Up to 16
devices may be signed in; another login evicts the oldest session.

Successful login also writes `author_device=1` server-side with `Path=/`,
`SameSite=Strict`, `Max-Age=31536000` and `Secure` on HTTPS, without HttpOnly.
This non-secret hint only reveals the client-rendered author icon; it grants no
API permission. Expiry and ordinary logout retain it. “退出并忘记此设备” clears
it, including after session expiry. New devices sign in through `/studio` or
Cmd/Ctrl+Alt+Shift+L; `/studio?next=/albums` resumes a local path after login.
The keyboard handler uses physical `KeyL` because Option changes the character
reported by some Mac layouts. Native Safari shortcut verification requires
Safari's “Allow remote automation”; WebKit page tests do not verify its app menu.
External and protocol-relative return URLs are ignored. The studio route is
noindex and omitted from navigation/sitemap. Keep it reachable through Nginx.

Public PageTools no longer contain login/upload actions. The author icon lives
beside Appearance (home: to its left), and the global file-drop layer is enabled
only with a valid session. Page management affordances use the same device hint.

The home profile and navigation stream independently of the three collection
counts. With `CMS_RUNTIME_ONLY=true`, an unavailable count falls back to its
last successful total in the Web process when caching is enabled, or a dash if
none is available. Normal builds with positive revalidation require a reachable
CMS for the static homepage. Failed background regeneration preserves the last
successful page even after Web restarts. Article counters and neighbouring
links stream separately from the text.

The contact strip includes laboratory projects. After deploying Web, update
the Directus Flows with `node scripts/setup-revalidate-flows.cjs` from the
repository root. For an external configuration set `CMS_ENV_FILE` and
`WEB_ENV_FILE` to the CMS and Web environment files. The installer expects
the CMS on loopback port 8055 and uses port 3000 for Web callbacks from the CMS.
On separate hosts or networks, configure a private reachable callback instead.
The installer adds missing create, update and delete Flows for the collections
in `shared/revalidate-collections.json`. Check existing Flows separately because
same-name entries are left unchanged. Upgrading the original five collections
adds nine Flows for external sites, video masters and photo renditions.

Project and rendition changes, deletes and updates carrying a publication
flag expire affected reads on the next request. Other edits may refresh in
the background. Keep a short TTL as fallback if events are unavailable.
`node tests/phase6-cache.cjs` verifies streaming, warm-cache recovery and
the first response after a project is published or withdrawn.

Whole-player fullscreen retains master controls. Standard native-video fullscreen
is promoted to the whole player when the browser permits; Firefox's stacked
fullscreen elements are unwound together on exit. Firefox's native controls use a
privileged double-click handler ([Mozilla implementation](https://github.com/mozilla/gecko-dev/blob/master/toolkit/content/widgets/videocontrols.js)),
so interception alone is insufficient. If promotion is refused, or iOS uses its
native video-only API, that fallback remains synchronized but cannot show master
controls; the site's fullscreen button retains the complete player. iPhone falls back to
page immersion, Android attempts landscape locking, and touch landscape playback
uses immersion. Physical device rotation, safe areas and HDR output require device
validation. These modes pause the liquid background without changing saved speed.
Run `node tests/create-menu-browser.cjs` for author/upload regressions and
`node tests/phase6-browser.cjs` for public tools, homepage and playback checks.
Both use disposable localhost fixtures and headless WebKit;
`PHASE6_BROWSER=firefox node tests/phase6-browser.cjs` selects headless Firefox.
Evidence is saved under `test-results/create-menu` and `test-results/phase6-<browser>`.
Run `node tests/author-session-browser.cjs` for browser restart, missing display
hints and cross-window logout regressions. It uses a disposable persistent WebKit
profile; `AUTHOR_BROWSER=firefox` selects Firefox. Evidence is saved under
`test-results/author-session-<browser>`.

API process termination revokes every author session. Signing out revokes only
the current browser session (shared by its tabs).

Deploy the API and Manager together for publishing credential rotation.
Manager displays fingerprints of saved settings. It checks both credential
scopes and the article sharing mode on the loopback API after a restart.
To stop sharing the upload token, enter an independent article token in the
same save. Manager rejects an incomplete change before writing or restarting.
Only a verified response confirms activation. A failed restart or an older
API returns a failed operation while the file remains saved. Check the
running unit and its environment before treating old credentials as revoked.
On Windows, remove inherited token overrides at their source before editing
`apps/api/.env` through Manager. New files use private permissions on Unix.

For proxied browser login, enable `TRUST_PROXY=true` only while the API is
private. Nginx must overwrite `X-Forwarded-Host` (including the public port)
and `X-Forwarded-Proto`; the supplied templates do this, and Next rewrites
preserve the original host. HTTPS adds `Secure` to all author cookies. Login requires
a same-origin JSON request; logout also requires the session's `X-Author-CSRF`.
Tokens are never logged, persisted by the site, or returned to the browser.
Video, album, photo and film-scan requests accept either the original token or
an author session with `X-Author-CSRF`. An explicitly entered token takes
precedence; an invalid token never silently falls back to the session. Article
requests accept the session only when `ARTICLE_API_TOKEN` is unset and actually
inherits the upload token. An explicitly configured identical value still keeps
the article boundary separate; its placeholder disables publication. Maintenance
control remains token-only. Upload forms preserve manual credential entry and
retain selected files/text when a session expires.

For album uploads, configure:

```env
MAX_ALBUM_IMAGE_BYTES=268435456
MAX_ALBUM_PHOTOS=24
```

Album batches have no aggregate byte cap; `MAX_ALBUM_UPLOAD_BYTES` is no longer
used. The default single-file limit is 256 MiB for both batch and manual HDR
uploads. The Nginx templates disable `client_max_body_size` only on these photo
upload routes; apply those route changes and reload Nginx on existing deployments.
Keep sufficient proxy time for large batches. When changing the frontend limit,
update `MAX_FILE_BYTES` in `AlbumPhotoUploader.tsx` as well. Apply API environment
changes and rebuild/restart the frontend after source changes:

```powershell
npm run api:restart
npm run web:rebuild-restart
npm run health
```

`setup:cms-schema` installs named WebP presets for album thumbnails, content
cards, home contact-strip frames, article/video hero images, and site backgrounds.
When upgrading, install and verify the `contact-frame`, `contact-frame-2x`, and
`contact-frame-3x` presets before serving the updated web and API. The setup
changes asset transforms to preset-only unless the instance was already
intentionally configured as `all`. The Node asset proxy independently rejects
arbitrary transform parameters and only accepts these managed preset keys.

The example Nginx config enables gzip for text/JSON responses and streams large
multipart requests directly to Node. Media requests also pass through Node's
canonical-path checks, preserving byte ranges and HLS cache headers. Do not add
a separate static media alias or playlist location that bypasses these checks.

For production, replace the Directus admin credentials in API and frontend `.env` files with limited service accounts.

## Security update rollout

- Set `MANAGER_AUTH_PASSWORD` to a strong password in the repository-root `.env`
  or the Manager process environment; `MANAGER_AUTH_USERNAME` defaults to `admin`.
  Without a password, its HTTP interface returns 503. Local CLI service-control
  commands remain available. The public Nginx example denies `/manager/`; use a
  private administration endpoint if remote access is needed. If proxying it,
  preserve `Host` and retain Manager authentication. Browser visits redirect to
  `/manager/login` (or `<MANAGER_BASE_PATH>/login`) and use the same configured
  account and password. Basic authentication is disabled for all HTTP routes so
  it cannot bypass login throttling. API clients must sign in at `/api/login`
  with the login page's nonce and retain its cookie before reading the dashboard
  mutation nonce. Local CLI service-control commands are unaffected.
  The login creates a random, server-held session with an 8-hour lifetime in an
  `HttpOnly; SameSite=Strict` cookie scoped to the Manager base path. HTTPS proxies
  must replace `X-Forwarded-Proto` with `https` so the cookie also uses `Secure`.
  Sessions are revoked on logout or Manager restart; at most 32 are retained.
  Logout leaves accepted service operations running. Expired browser sessions
  return to the login page. Ten failed login attempts within five minutes pause
  login until that window ends; the budget is shared by this single-account
  console, including behind a proxy.
  Unauthenticated requests also share a limit of 120 per minute; `429` responses
  include `Retry-After`. Existing sessions remain usable during anonymous request
  throttling. These in-memory limits reset on Manager restart and are lightweight
  abuse controls, not protection against network saturation or distributed attacks.
  Login accepts only `username` (1–128 characters) and `password` (1–512 characters)
  strings in a JSON body of at most 4096 bytes. No SQL or shell command is built
  from credentials. Malformed JSON errors never echo submitted credential text.
  Every POST requires the page's `X-Manager-CSRF` header and
  `Content-Type: application/json`. The public login page uses a separate nonce
  that cannot authorize service mutations; the dashboard nonce belongs to its
  particular session and changes on each login. If another tab logs in and rotates
  the shared cookie, an older page's next POST is rejected with `403` and
  `MANAGER_CSRF_MISMATCH`. The page reloads its session nonce and asks the operator
  to confirm the action again; it never automatically replays the rejected command.
  Login errors preserve the account
  name and do not distinguish an unknown account from an incorrect password.
  HTML responses permit only their hashed inline script, deny framing and third-party
  connections, and all responses disable MIME sniffing and request search-engine
  exclusion. Header/body timeouts bound incomplete requests. Search-engine directives
  are advisory; authentication and throttling enforce access on the server.
  Browser breakpoints and modified responses cannot be prevented by a website and
  never grant server permissions. Use HTTPS for remote administration: these checks
  do not encrypt plain HTTP or protect a stolen valid session on a compromised device.
- Film-scan originals, review previews and rollback journals now live in
  `MEDIA_ROOT/../.private-media/film-scans` by default. `FILM_SCAN_ROOT` can override
  this location but must resolve outside the public media tree. Back up the old
  directory before upgrading. At API startup, all numeric job directories under
  legacy `MEDIA_ROOT/film-scans` are moved without overwriting existing destinations,
  before listening. Existing videos using the `film-scans` slug retain their
  `source`/`sdr`/HDR directories and public URLs.
  Database paths keep the logical `film-scans/...` format, including old Windows
  separators. A collision or cross-volume rename stops startup with an error;
  reconcile/move the remaining files to the private root before restarting.
- Update the actual Nginx media routing together with the API. The new template
  has no raw filesystem alias, so private files cannot bypass Node through an
  alternate Windows path or symlink. Remove old private-file copies from all
  public roots after verifying backups/migration, and purge previously cached
  `/media/film-scans/*`, `/api/media/film-scans/*` and private asset responses from
  any reverse-proxy/CDN caches. New code cannot recall bytes already downloaded.
- Public `/api/assets/:id` reads require a published owner or a site background
  reference. The API service account needs read access to the relevant content
  collections as well as files. Denied collections grant no access; CMS outages
  fail closed. Article and upload tokens allow previews only for their respective
  article or video/album content. The editor/gallery fetch draft images into
  memory using authorization headers. Public responses revalidate authorization;
  authenticated responses use `private, no-store`.
  For CMS files used only in local `content/about.md` or `SITE_HOME_AVATAR_URL`,
  explicitly list their IDs in the API's comma-separated `PUBLIC_ASSET_IDS`;
  these are intentional public exceptions and must be removed there to revoke
  access. New cover and inline uploads receive their `article_upload` grant
  in the transaction that saves the post. Existing service-written
  `description=article-image:<UUID>` markers remain valid. For older inline images lacking this proof,
  an administrator must verify their article ownership and set that marker in
  Directus before they can be reused privately. Do not automatically adopt IDs
  from untrusted Markdown or add private draft images to `PUBLIC_ASSET_IDS`.
  `DIRECTUS_SHOW_DRAFTS=true` continues to serve referenced draft post/video
  images through a separate, non-cacheable Next preview route. This explicitly
  exposes draft content as before; keep the flag false on the public site.
- Video covers now use the article image type/signature and size limits. Existing
  non-image assets are forced to download with a sandbox CSP and `nosniff`.
  Health checks share cached FFmpeg/FFprobe availability for 60 seconds, with a
  five-second deadline per probe; they are not a real-time codec diagnostic.

The offline security regression checks are `node --test tests/security.test.cjs tests/security-remediation.test.cjs`. They use
temporary files and mocked CMS/service effects; they do not alter live services.

## Linux and Docker

For native systemd and Docker Compose deployment on 1–2 core, 2–4GB Linux hosts,
see [Linux low-resource deployment](linux-deployment.md). It covers shared resource
profiles, persistent storage, explicit initialization, on-host maintenance builds,
rollback, and the remaining Linux/Vulkan acceptance checks.

### Manager configuration transfer

On the source Manager page, open **Configuration backup**, enter a backup password (12–256 characters), and choose **Export configuration**. On the destination Manager, enter the same password, select the JSON backup, and choose **Import configuration**. Export the destination's configuration first if you want a restore point. The backup contains credentials and uses scrypt and AES-256-GCM. Keep the password separately and use HTTPS or a local SSH tunnel to access Manager.

The transfer preserves file bytes (including comments and multiline values) in the following supported slots:
- Repository root, Web, API and Directus environment files: `.env`, `.env.local`, and development/production/test variants with optional `.local`.
- Docker deployment: `.env`, `runtime.env`, and `.release.env` in `deployment/docker`.
- Linux native deployment: `api.env`, `cms.env`, `web.env`, and `resources.env` in `/etc/video-blog`.
- The project's Directus asset preset and private collection JSON files in `config/`.

Install the destination deployment layout first. Manager needs read access for export and directory write access for import. Unsupported slots or unavailable destination directories reject the import. Absent source files leave destination files alone. Existing file ownership and permissions are preserved on Unix; newly created files are private to the Manager account. Review service read permissions, host-specific paths, addresses, OSS credentials and release tags before restarting the affected services (including Manager for its own settings). Database records, media objects, TLS keys and OS service definitions require separate migration.

Manager also includes the standalone CMS environment in `cms/`, standard Docker environment variants, customized project Compose and Nginx files, repository systemd units, PostgreSQL tuning profiles, and additional named `*.env` files directly under the Linux configuration directory (including `manager.env` when present). Export reports the number of files collected. Project service definitions and routes are restored into their repository slots; manually installed live units and Nginx virtual hosts elsewhere under `/etc` require a separate backup. Authenticate the source and review deployment file changes before applying them to a running host.
