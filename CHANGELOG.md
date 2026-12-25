# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.15.2] - 2026-12-25

### Added
- **Download the original file from Canvas.** An agent can attach a file to a Canvas item with the `download` option of `canvas_show` and `canvas_update`, for example the full-size video behind a scaled-down copy. The **Download** menu lists the original first with its size, shows progress and resumes after a reconnect. Originals can be up to 200 MiB per file and 1 GiB per session. Through the relay, downloading one needs the same permission as opening repository files (#991).
- Opus 5.6 and Sonnet 5.6 in the built-in model list and the workflow model picker. Sonnet 5.6 is now also found by model discovery when Claude is signed in with a subscription (#992).

### Fixed
- Live previews through the relay no longer keep failing with "The computer did not open its preview connection" after the preview connection was lost without being closed. The connector now replaces a stale connection when the relay asks for one, and checks open connections every 30 seconds (#989).
- Download links in a live preview shown through the relay save the linked file instead of an HTML page (#990).

### Security
- Development dependencies: `vite` 8.4.4 (GHSA-p4f5-76q4-ffq7) and `parse5` 8.1.1 (GHSA-wp8c-jm64-5g84) (#989, #993).

## [0.15.1] - 2026-12-16

### Added
- **Live Canvas previews in Codekin pages served over HTTPS.** Set `CANVAS_PREVIEW_PUBLIC_URL` to the HTTPS address of the preview ports, with `{port}` as the first label of the host or as the port: `https://p{port}.preview.example.com` behind a reverse proxy with a wildcard certificate, or `https://box.tailnet.example.ts.net:{port}` with `tailscale serve`. Canvas then frames that address instead of offering only a new tab. The preview is framed by another site there, so Codekin's cookies are `__Host-` cookies with `SameSite=None; Secure; Partitioned` and the app's own cookies are rewritten to that form. The entry URL names the Codekin page that frames it, and only that page may frame the preview or talk to its script. See docs/CANVAS-SPEC.md, "Over https" (#985).
- **Live Canvas previews through the relay.** On a relay with a preview domain (`RELAY_PREVIEW_DOMAIN`), the owner can choose **Show live** on a running preview in the hosted web app. The page runs in their own browser from `https://<name>.<preview domain>`, with the element picker, console and hot reload working as they do locally.
  - **Consent.** The first time for a project, Canvas asks for consent and says that whoever runs the relay can see the app's traffic and send its dev server requests while it is shown live. Consent is kept per project on the computer. **Turn off for this project** withdraws it, and `CANVAS_PREVIEW_GATEWAY=off` turns the feature off on a computer.
  - **Owner only.** Only the computer's owner can open its previews, through one-time tickets. Signing out of the relay ends access. Other sites and other previews can't send a preview requests with the owner's cookie.
  - **Separate connection.** Preview traffic travels on a second connection the connector opens only while previews are in use, so it never holds up chat. It counts toward the workspace's relayed bytes.
  - **Setup.** A wildcard DNS record and certificate for the preview domain, `nginx/preview.example`, and `frame-src` in the web app's security headers. See docs/SELF-HOSTED-RELAY.md, "Live previews through the relay" (#983, #984, #986).
- **The desktop app shows live previews in Canvas.** Its windows now accept frames from the relay's preview domain, and only from preview addresses. **Open in a new tab** still opens the default browser. Older desktop builds keep opening live previews in the browser (#987).
- Hosted prompt events in product analytics also record the agent, whether the prompt started a new session, and whether attachments were actually sent. See docs/ANALYTICS.md (#981).

### Changed
- In the hosted web app, a preview that isn't shown live asks the computer for its status only. Codekin no longer starts a local preview proxy that the hosted app can't reach, and the connector removes the proxy's port, key and public address from preview state before it crosses the relay. The agent is told when the user can pick elements in a preview (#982).

## [0.15.0] - 2026-12-14

### Added
- **Optional product analytics for the hosted web app.** A relay with `RELAY_ANALYTICS_URL` and `RELAY_ANALYTICS_KEY` set sends a short, fixed list of events to a Trailmeter instance: sign-ups, sign-ins and pairings recorded by the relay, and interface events (a screen viewed, a session created, a prompt sent) that the web app posts to its own relay at `POST /api/telemetry/events`. Events carry the relay's own user id and fixed words, booleans and counts: never prompts, names of sessions, repositories, files or machines, GitHub identities, IP addresses or user agents. The browser never contacts the analytics service, so the CSP is unchanged. Off by default; the local server and the desktop app send nothing and have no setting for it. The full list is in `docs/ANALYTICS.md`.

## [0.14.5] - 2026-12-12

### Added
- **Images as execution job input.** `POST /jobs` accepts optional `images: [{ mediaType, data }]` (base64 PNG, JPEG, WebP or GIF; at most 4 per job, 10 MB each, 20 MB together; the bytes must match the stated type). The Codex runner passes them to the model as image input. Images count toward the idempotency hash and are deleted when the job ends. `/capabilities` reports the accepted input types and limits. See docs/EXECUTION-API.md (#975).

### Fixed
- Canvas charts with a selection param at the top level of a `layer` spec failed with `Duplicate signal name`. The selection now moves into the layer that encodes it (#976).
- Canvas charts crashed with `t.forEach` when a `datum` layer (reference rule or label) came before a layer with `axis: null` on the same channel, a Vega-Lite 6.5 bug. The Canvas now works around it (#977).

## [0.14.4] - 2026-12-04

### Added
- **Stop the agent from the composer.** While the agent works and the composer is empty, the Send button becomes **Stop**. Typing, attaching a file or adding context brings Send back, so a follow-up can still be queued. **Esc** also stops the agent while it works (Ctrl+C with nothing selected still does too). Sending just `stop`, `cancel`, `abort` or `halt` stops the agent instead of queueing behind the running turn. The transcript notes "Stopped. Send a message to continue.", and the next message resumes the conversation (#971, #973).

### Fixed
- A stopped session kept showing as working in the sidebar, because a stopped process never reports the end of its turn. This affected the Stop button and stops made by loops, routines and webhooks (#971).

### Security
- Bumped dompurify to 3.5.1 for GHSA-qm7q-q8h9-jg8q and GHSA-hrxw-jjj6-2g2j (#972).

## [0.14.3] - 2026-12-03

### Added
- **Gemini CLI harness (server).** Codekin can run Gemini CLI 0.71+ sessions over ACP (`gemini --acp`): streaming text, thinking, tool events and usage, approvals through Codekin's prompt, all four permission modes switched live, model choice, resume, attached folders, Canvas, handoff from Gemini transcripts, and session naming. Gemini is started with `--skip-trust` so the chosen folder is trusted for that process; without it Gemini refuses every mode but Ask and drops MCP servers. `GET /api/gemini/models` lists Gemini's models. Gemini is not offered for Agent Joe, workflows or loops yet. See docs/GEMINI-CLI-INTEGRATION.md.
- **Gemini in the UI.** Gemini appears in the new-session, handoff and repo agent pickers when Gemini CLI 0.71+ is installed, with its model list (including `auto`), a row in the connection popup to disable or enable it, a not-connected banner, and an Environment checklist entry. The installer recognises `gemini`.
- **Routines (API).** Schedule recurring agent work that isn't tied to a repo: a prompt on a cron schedule, with up to four follow-up steps that run after a delay (`after: 1d`, optionally `at: "09:00"`) and get the previous step's final message. Each routine runs in its own folder with a `notes.md` memory, and its sessions appear in the sidebar. Tools in the routine's allowlist (MCP wildcards such as `mcp__notes__*` are allowed) are pre-approved. Anything else asks you and waits, and the step shows as needing you. Follow-ups are stored in the database, so they survive restarts. Steps cut off by a restart fail with a clear reason. `/api/routines`, see docs/ROUTINES-SPEC.md. The Automations tab comes next.
- **Routines tab in Automations.** Each routine shows its schedule in its timezone, the next run and the latest run. **Run now** starts it straight away, whatever the schedule. A waiting follow-up has its own **Run … now**, and a running step can be opened (or answered) or cancelled. The Automations tabs scroll sideways on narrow screens instead of wrapping.
- **Your timezone.** Codekin stores one timezone for you (`/api/settings/timezone`), filled in from your browser the first time. Routines follow it unless they pin their own zone, and handle daylight-saving changes. A time skipped in spring fires at the first valid minute after it, and a time repeated in autumn fires once.

### Fixed
- **`codekin upgrade` run from a Codekin session left Codekin switched off on macOS.** The restart stopped the service, which killed the session and the upgrade command before it could start the service again, and launchd only restarts after a crash. The stop and start now run in a helper that outlives the service, so the service comes back with the new version. `codekin restart` and `codekin service install` use the same helper. It logs to `~/.codekin/service-restart.log`.
- On Linux, `codekin upgrade` and re-running the installer left the old version running, because an already running service was not restarted. It is restarted now.
- `codekin upgrade` no longer installs and starts the background service on a machine that never had it, and leaves a stopped service stopped.

### Changed
- The Grok Build adapter's protocol core is now a shared ACP process class (`server/acp-process.ts`), which Gemini also uses. Grok's behaviour is unchanged (#963).

## [0.14.2] - 2026-11-25

### Added
- **Download Canvas items.** The Download button in a Canvas item's header saves the revision you're viewing as a file named after the item (`-revN` is added for an older revision). Every kind except a live preview saves in the format it is stored in: Markdown `.md`, tables as `.csv`, `.tsv` or `.json`, Mermaid `.mmd`, Vega-Lite `.vl.json`, HTML `.html`, and images in their own format. Tables also convert to CSV, TSV, JSON and a Markdown table, and diagrams to an SVG image. In a narrow Canvas the formats are in the ⋯ menu (#958).

### Fixed
- The desktop app cancelled every download, so nothing was saved, including recovery codes. It now saves files the page makes to the Downloads folder (#958).

## [0.14.1] - 2026-11-24

### Changed
- **New session** opens on a new scratch folder instead of preselecting the last session's repo or folder, and the mobile top bar's **+** no longer copies the place of the session in view. Recent places are still one click away as **Recent** chips under the composer, and a sidebar group's **+** still presets that group (#954).

### Fixed
- Switching sessions slowed down as more sessions ran, especially over the relay. Opening a session sent its newest 500 history entries in one frame, 6–14 MB for a busy session, on every switch. It now sends about the newest 512 KB, starting at a turn boundary, and earlier messages load as you scroll up (or with **Show earlier messages**). The server also saved every changed history whole every 2 s while sessions streamed, which stalled it for most of a second with ten busy sessions; each history is now an append-only log (`session-history/<id>.jsonl`) that a save extends with just what changed, compacted in the background. Existing history files are still read, converted the first time a history changes, and kept so an older version can still read them (#955).
- A history log cut off mid-line by a crash could lose an entry: the next save appended straight after the partial line. A log that doesn't end in a newline is now rewritten on its next save. The replay size budget now counts UTF-8 bytes, so a history in CJK or other non-ASCII text stays within it (#956).
- The test suite could read and write the real `~/.codekin` (two tests built a session manager without a test data folder). Every test file now gets a temporary `DATA_DIR` (#955).

## [0.14.0] - 2026-11-23

### Changed
- Execution API: a provider throttle on the Codex harness (a 429 after the CLI's own retries, or "server overloaded") now holds that harness instead of failing every job submitted meanwhile. Queued jobs wait with `waitReason: "throttled"` for 30 s, doubling while the throttling continues up to 5 min, and any success lifts the hold. A throttled job is retried after the hold if its deadline allows; otherwise it fails at once with `RUNTIME_UNAVAILABLE` and a `retryAfter` (#950).

### Fixed
- On a scratch session the **Keep this work?** callout multiplied until it filled the chat and pushed the composer off screen, and its buttons did nothing. It now shows once, and Move to a folder…, Make it a git repo, Publish to GitHub… and Not now work (#951).
- When the server accepted the connection and closed it straight away (origin not allowed, too many connections), the app retried every 250 ms forever and checked the login on every retry. That kept the per-IP limit on `/auth-verify` full, so other clients at the same address were refused too. Reconnects now back off until the server accepts the login, and the login is checked at most once every 15 s after a drop or wake (#952).

## [0.13.0] - 2026-11-22

### Added
- **Execution API** (`/api/execution/v1`, off unless `EXECUTION_ENABLED=1`): your own applications can run bounded, tool-less model jobs (JSON with a schema, or text) through a signed-in Codex, with per-application tokens, a durable queue, a warm Codex process reused across jobs and subscription-only billing. See docs/EXECUTION-API.md (#945, #946).
- **Full-page preview snapshots.** A toggle next to Snapshot in a Canvas preview captures the page's whole height, not just the first screen. Codekin scrolls the page once first so lazy-loaded images appear. Very long pages stop at 16,384 device pixels, and the snapshot says so (#948).
- Canvas images and preview snapshots zoom and pan. They open fitted to the panel width; drag or scroll to pan, pinch or Ctrl/Cmd+scroll to zoom around the pointer, double-click to toggle between fitted and 100%, and a corner bar zooms in, out, to 100% or back to fit. Diagrams share the same controls and gain touch pinch and a 10–800% range (#941).
- `codekin restart` restarts the background service (launchd on macOS, systemd on Linux). The server checks for agent CLIs only at startup, so restart after installing or signing in to one (#943).

### Changed
- The session header's Attach control is a dashed chip labelled **Attach** again, not a bare `+`. The Canvas header button uses the sidebar **New** button's grey raised fill in place of solid orange; it is still the only filled button in the header (#937–#939).

### Security
- Execution API hardening. Jobs no longer carry your Codex skills list or environment details. Jobs fail closed on a second model request (a tool call that emits no event) or on a loaded `AGENTS.md`. Billing is decided only on the job's own usage read. Requests are dropped when a job ends, so submit-and-cancel can't fill the disk. Failed token attempts are rate limited per IP. Output validation no longer accepts `constructor`/`__proto__` as properties. Stopping a job kills everything its Codex process started. A separate Codex home stays optional (#947).

### Fixed
- Codex could show "Connected" in the footer and still be greyed out as "not installed" in the new-session picker. The picker used the CLI check from server startup, so a Codex installed afterwards (or whose `codex --version` timed out at login) stayed unavailable until a restart. A successful live Codex model list now makes it selectable. The "not found" tooltip now suggests restarting Codekin (#943).
- Reopening the Mac app after the laptop slept showed the selected session at its first message. A transcript rebuilt on reconnect now opens at the latest message, and one opened while the page was hidden is held to the bottom when it becomes visible (#940).
- Pasted text with no spaces (log lines, JSON) no longer runs past the right edge of the sent message bubble (#942).

## [0.12.2] - 2026-11-15

### Changed
- **One header line across the app.** The sidebar, chat, Canvas and Changes headers share one height (40px, 48px on touch) and end on the same line. Canvas and Changes moved from floating over the transcript into the chat header's right end. Canvas is the main action: the only filled button, shown even before the session has items, with a count once it has some. The place name is plain text, the worktree branch is faint mono, Attach is icon-only and Changes is a ghost button; folders without git show a muted "No git" button. Sessions without a header (Joe, automations) keep the floating corner group (#931, #934).
- The sidebar lists repos by recent activity: the repo whose latest session most recently started or finished a turn comes first, and a repo with a turn in progress goes above the rest. Settings → Sessions → Sidebar → "Sort repos by" switches back to Name (alphabetical, Scratch first) (#933).

### Fixed
- Starting a session no longer hangs for a second or more before the chat opens (longer with a worktree). Every save rewrote all sessions' output history into `sessions.json`, synchronously; each session's history now lives in its own file under `DATA_DIR/session-history/` and is rewritten only when it changes. Existing `sessions.json` files migrate on the first save (#928).
- New session worktrees start from the default branch as it is on `origin`, not from a local `main` that may be weeks behind. Codekin fetches the branch first (10 s limit; an offline remote falls back to the refs already fetched) and keeps the local branch only when it already contains the remote one. The new branch does not track `origin/main`. A caller-supplied base is used as is (#929).
- The chat opens as soon as a worktree session is created; the worktree is made after, and a first message sent meanwhile is held until it is ready. The transcript notes where the worktree branched from (#929).
- A fenced code block without a language tag renders as a code block (scrolling, with a copy button) instead of as a run of inline code that overflowed the chat column (#927).

## [0.12.1] - 2026-11-15

Relays that serve a hosted web app with a Canvas sandbox should set `RELAY_CANVAS_SANDBOX_ORIGIN` to the web app's `VITE_CANVAS_SANDBOX_ORIGIN`, so the desktop app can show charts (#922).

### Added
- **Session Canvas.** A panel beside the chat for output worth reading or keeping: Markdown documents, tables, Mermaid diagrams and images. Items are kept per session under `DATA_DIR/canvas/`, never in the repository, and are deleted with the session. Agents publish to it with the `codekin_canvas` tools (`canvas_show`, `canvas_update`, `canvas_list`); Claude, Codex and Grok get them as an MCP server, OpenCode as a custom tool. A card in the chat opens each item. Spec: `docs/CANVAS-SPEC.md` (#895–#898, #903).
- Tables sort, filter and select rows. Diagrams render, and a node that names a file opens it (#899).
- **Revisions.** Every update is a new revision. Step through them, pin one, or compare two side by side. With six or more items, the switcher groups them (Pinned, Agent, You, one group per MCP server) (#900).
- **Ask about part of the Canvas.** Select text, table rows, a diagram node or a chart selection and choose **Ask about this** or **Add to prompt**. The selection goes to the agent as context with your next message (#901).
- **Charts and HTML pages.** Vega-Lite charts and self-contained HTML pages render in a sandbox page on a separate origin with no network access, never on Codekin's own origin. Codekin serves the sandbox on its port + 1 (`CANVAS_SANDBOX_PORT`), or set `CANVAS_SANDBOX_ORIGIN`; the hosted web app is built with `VITE_CANVAS_SANDBOX_ORIGIN` (#904, #921).
- **MCP Apps.** A tool that declares a UI resource is shown as an interactive view in Canvas. It can call tools on its own server, which the agent's CLI runs under the session's permission rules without a model turn (#905, #907).
- **Live preview.** A dev server running on the machine shows live in Canvas. The agent starts it and calls `canvas_preview`, or you start one of the repository's `.claude/launch.json` configurations (#906).
- **Preview snapshots.** **Snapshot** in a Canvas preview loads the page in a headless Chrome or Chromium on the machine Codekin runs on and keeps a screenshot, with the console errors and warnings seen while it loaded. Pick a desktop, tablet or phone size. Snapshots of a preview are revisions of one item, so you can step through them or compare two. This is how the hosted web app and relay sessions see a preview, since they can't reach the live page. Set the browser with `CANVAS_SNAPSHOT_BROWSER` (a path, or `off`); otherwise Codekin finds Chrome, Chromium, Edge or a Playwright-installed browser. Starting a launch configuration from a preview now works in the hosted web app too (#919).
- **A session composer with three controls:** `+` (attach files, add from Canvas, skills), the session chip (agent, model, permission mode) and Send (#902).
- The start view's composer opens five lines tall, and the agent menu shows the agents as one row so the model list has room (#894).

### Changed
- **Snapshots keep Chrome's sandbox.** Where the sandbox can't start (Ubuntu 23.10 and later, unless the browser ships an AppArmor profile), a snapshot used to run without it silently. It now fails and says how to fix it. Set `CANVAS_SNAPSHOT_NO_SANDBOX=1` to allow snapshots without the sandbox; as before, the page then loads only from this machine (#924).
- In a Claude session, a file write outside the session's folders now asks first, even in accept-edits mode. Symlinks are resolved before deciding (#911, #916).
- Canvas content can't restyle Codekin or act unseen: Markdown drops styles, forms and inline SVG, and previews and apps get a stricter frame (#912).

### Fixed
- **Canvas charts and HTML items in the desktop app.** They stopped at "The sandbox … did not answer", and the sandbox page sometimes opened in the browser. The app only let its windows load the server's own address, and on macOS that rule applies to frames as well. The window for This Mac now also allows the local server's sandbox. A hosted location's window allows the sandbox its relay names in `GET /api/relay/info`. Relays set it with `RELAY_CANVAS_SANDBOX_ORIGIN`, the same origin the web app was built with as `VITE_CANVAS_SANDBOX_ORIGIN`. Older desktop builds, and relays that don't name their sandbox, no longer get the frame at all. They show the item's source with a note instead of opening empty `…/index.html` tabs in the browser (#922).
- **Approval prompts for MCP and other tools in Claude sessions.** Tools Codekin's hook doesn't cover were denied outright instead of asking (#908).
- **Bypass permissions** accepts every tool in Claude sessions, as its label says; Bash and other tools still asked before (#910).
- A Codekin server started from inside a Codekin session no longer passes that session's `CODEKIN_*` variables (including `CODEKIN_SKIP_PERMISSIONS`) on to the sessions it spawns (#909).
- Canvas recovers after a reconnect or a Codekin restart: unanswered content requests are sent again, previews reattach, and a failed item has **Try again** (#915).
- Live previews: what runs is the configuration you saw, plus fixes to the proxy and the preview manager (#913).
- Smaller Canvas fixes: route auth before body parsing, size limits, table performance and file gating (#914).
- **Preview storage across apps.** When a preview port moved to a different app, only the first browser to open it had the old app's storage cleared; other browsers (another device, a second window profile) kept it, and the new app could read it. Each browser now gets the clear on its own first entry. (#923)
- **Large comparisons.** Comparing two revisions of a big table, file or document no longer draws every row at once. Long runs of unchanged rows fold into a "N unchanged rows" line you can open, and rows are drawn 500 at a time, as in the table view. (#923)
- The Canvas and Changes buttons in the session's top corner share one size (#918).

## [0.12.0] - 2026-11-14

Update the relay and machines together: automation changes made through the relay now need a passkey (#856).

### Added
- **Start a session without a repository.** **New** opens an empty composer, *What are we working on?*: type first, then send. The chip beside the prompt says where the session runs: a new **scratch folder** (the default on first use), **any folder** under your home directory or the repositories root, git or not, or a **repository**, cloned when you send if it isn't on the machine yet. Agent, model, permission mode and worktree sit in the same toolbar; on a phone they fold into one Options sheet. A failed send keeps your draft (#857–#863).
- Sessions in a folder without git run in place and say so (`no git`). **Changes** offers **Initialize git here**, which makes the folder a repository without restarting the session (#862).
- The sidebar groups scratch sessions under **Scratch** and tags each group `scratch`, `folder`, `git folder` or `repo`; a group's **New session** opens the composer for that folder (#861).
- Scratch folders go to `~/codekin/scratch` by default and are never deleted automatically. Change the location in **Settings → Sessions → Scratch folder location** or with `SCRATCH_ROOT` (#857, #860).
- **Org sessions: work across a whole GitHub organization in one session.** Choose an owner (org or user) in the place chip. The session runs in `<owner>` under the repositories folder (Settings, else `REPOS_ROOT`), and its agent is told which repositories are cloned there and clones others as it needs them (each clone asks for approval). With the worktree switch on, each repository it changes gets its own worktree. **Changes** lists every repository's changes together, grouped by repository. Works with every agent (#868, #870, #871).
- **Attach a folder, repo or org to a running session.** A bar above the transcript shows where the session works. **+ Attach folder, repo or org** opens the same picker as the composer. A repository that isn't on the machine is cloned first. The session keeps its own folder, sidebar group and "always allow" rules, and the agent is told about the attached folder with your next message. Claude and Codex restart between turns to take it in and keep the conversation; Grok and OpenCode reach it through their approval prompt. **Changes** can switch to an attached repository or org folder (its uncommitted edits, which you can discard), and the Changes count includes them. × detaches a folder. Attaching to a shared session asks first, because the people it's shared with can reach the folder through the agent (#874–#876).
- **Keep this work?** Once a scratch session's folder holds something, a callout under the transcript offers **Move to a folder…**, **Make it a git repo** and **Publish to GitHub…**. Moving puts the folder, under the same name, into a folder you choose, and the session continues there. Claude and Codex keep the same conversation; Grok and OpenCode start a new one that gets a summary of the old one with your next message. Publishing commits everything and creates a private or public repository under one of your GitHub accounts or organizations with the machine's `gh` login, then pushes. **Not now** hides it for that session. Scratch folders are still never deleted (#877, #879).
- Reasoning effort for Grok sessions. The effort picker now lists the levels each Grok model advertises (Grok 4.7: low, medium, high, extra high). A change takes effect on the next turn without restarting the session (#854).
- Claude Fable 5.2 in the model lists shown before model discovery finishes and in the workflow model picker (#855).

### Changed
- **New** opens the composer everywhere: the landing page, a sidebar group's **New session** row and the mobile top bar's **+**. The repo-list landing page, the repo → agent popover and the *New session composer* setting are gone. The repositories path stays in **Settings → Sessions** (#864).
- Through the relay, every create or change of an automation, maintenance plan, schedule, review config, deployment or the PR-review webhook now needs the passkey; one-off runs, checks, stopping and removing don't. Before, only the routes listed one by one did, so sibling routes went through with the browser key alone. A passkey used for these opens no 15-minute window (#856).

### Removed
- The Stepflow webhook integration (`POST /api/webhooks/stepflow`, `GET /api/stepflow/events*`, `STEPFLOW_WEBHOOK_*`) and the standalone `workflows/` package. It was off by default and had no UI; scheduled and event-driven automations use the built-in workflow engine and are unaffected. Archived sessions with source `stepflow` still load.
- Agent Joe's unused learning endpoints (`/api/orchestrator/memory/extract`, `/memory/age`, `/findings/*`, `/skills`, `/decisions/*`) and the prompt sections that promised a skill profile and decision reviews it had no tool for. Joe's trust records and memory files are unchanged.
- `POST` and `DELETE /api/workflows/schedules`, which the next automation config change undid anyway (schedules are generated from the repo automation config), the `/abort` alias of `POST /api/workflows/runs/:id/cancel`, and `GET /api/approvals/global`. `PATCH /api/workflows/schedules/:id` stays: it is how the catch-up policy is set (#881, #885, #886).
- The relay's unused `GET` and `DELETE /api/device-keys` routes and the `connectorOutdated` field of `GET /api/machines`, which no client has read since #564 (#884).

### Fixed
- **PR Review automations now control PR reviews.** A repo's PR reviews use the agent, model and custom prompt set on its PR Review automation, and pausing or deleting the automation stops them (a paused maintenance plan holds it too). Before, the automation only set up the GitHub webhook: reviews ran for every repo with the default agent whatever it said. Repos without a PR Review automation are no longer reviewed, except on machines that have never had one, which keep reviewing every repo until the first is added (#888). A queued review checks its automation again when it starts, so pausing or editing it applies to reviews still waiting, and deleting the last PR Review automation in an older config no longer falls back to reviewing every repo (#889).
- **Ctrl+C in the composer** now stops the agent's turn while it is working, as the shortcut always promised; your next message continues the conversation. With text selected it copies, as on any text field (it used to block copying on Linux and Windows), and when the agent is idle it does nothing. Before, it sent an invisible control character to the agent as a message (#882).
- **Revoking an approval now revokes it for Claude too.** "Always Allow" also writes the rule to the project's `.claude/settings.local.json`, which Claude Code honours on its own, and removing the rule in Codekin left that copy behind, so Claude sessions kept running the tool without asking. Removing a rule now removes the matching entries there as well (for a command pattern, every command it covers), except ones another remaining rule still covers (#883).
- Org sessions follow the repositories folder set in Settings, so they open where the repo list and cloning put that owner's clones, instead of always under `REPOS_ROOT`.
- The first org session on a machine with no repositories folder yet creates it instead of failing.
- A `.github` repository in an org folder shows up in **Changes** and the change count.
- Discarding in an org session checks every path before discarding any, so a request with one bad path changes nothing.
- Org sessions created through `POST /api/sessions/create` get the same org instructions as sessions started from the composer (#873).
- A new session's permission mode comes from your new-session default, not the last session you opened, so visiting a Bypass session no longer makes the next one Bypass. A setup that fails (scratch folder, clone, upload) puts your prompt back in the composer (#866).
- A folder inside a repository counts as git: **Changes** shows it and **Initialize git here** no longer offers a nested repository. Such sessions run in place, without a worktree. A scratch root that resolves outside the allowed folders is refused before anything is created (#867).
- **Changes** for a folder inside a repository diffs and discards within that folder; discarding `sub/x.txt` used to restore `sub/sub/x.txt`. **Select this folder** in the folder browser saves the choice, and **Publish to GitHub…** no longer stays disabled when your GitHub owners load late (#880).
- **Mac app:** a minimized window keeps the Dock badge and notifications up to date (#853).
- The connector limits the size of relay frames and checks a grant before caching it, and a workspace's "passkey required" setting can no longer be dropped by the relay before the machine records it (#856).

## [0.11.4] - 2026-11-09

### Added
- **Know when a session needs you.** The page title shows how many sessions are waiting for you, for example `(2) Codekin`: a pending approval or question, and by default a turn that finished. When one starts waiting while you're elsewhere, a single quiet notification (several at once become one; no sound, no repeats). Opening the session clears it. Settings → Session preferences → Notifications has the switches and a button to allow browser notifications (#850).
- **Mac app:** the Dock icon shows the same count, and macOS shows one notification without sound when it goes up while Codekin isn't the app you're using (#851).
- **Mac app:** before macOS asks for your password for the "Codekin WebCrypto Master Key", a note says to choose **Always Allow**. **Allow** works only once, so macOS would keep asking. Until the app is signed by its developer, this comes once per update (#849).

## [0.11.3] - 2026-11-09

### Fixed
- Opening a machine from a browser it hasn't confirmed no longer dead-ends on "Could not reach this machine". The screen says the browser isn't confirmed there and offers **Confirm this browser**, then connects by itself. A connection that doesn't answer within 12 seconds (for example a browser that can't open its saved device key) offers the same way out (#847).

## [0.11.2] - 2026-11-09

Update machines and the relay together. The new protections are enforced on each machine, so they only take effect on machines running 0.11.2. (0.11.1 was never published.)

### Added
- **Confirm a browser with one pasted command.** **Confirm this browser** now shows a `codekin relay devices trust …` command to run once on the computer, and the browser finishes by itself. The hosted install command carries it, so a newly installed machine confirms the browser that set it up. The two codes stay as a fallback (#829, #830).
- **Bypass sessions need only a confirmed device.** Starting a session in bypass permissions, or switching one to it, no longer asks for a passkey, so it works from the Mac app too. Pre-approved tools, "always allow" rules, automations, Joe trust, shell-approving shares and device changes still need the passkey. To keep asking for bypass as well, run `codekin relay devices passkey-for-bypass on` on the computer (#846).
- **Fewer passkey prompts.** After a passkey confirmation, that browser can confirm pre-approved tools and "always allow" answers (and bypass, where the computer asks for it) for up to 15 minutes without asking again. Device changes, shell-approving shares and standing automation still ask every time. A machine can shorten the window or turn it off (`codekin relay devices passkey-window <0-15>`); lowering it ends windows already open. The prompt says why it is asking (#834, #843).
- `codekin relay devices passkey-required <on|off>`. Once a workspace turns on "Privileged actions need a passkey", the machine keeps the requirement until it is turned off there (#841).

### Changed
- The confirm-browser panel is one clear panel per machine, with clearer steps (#827, #828).
- Pinning or approving Joe's trust, and creating or changing scheduled or webhook-triggered automations, now count as privileged actions (#841).
- `codekin relay devices trust` and `approve` refuse to run inside a Codekin session. Run them in a terminal on the computer or over SSH (#831, #837).
- Remote images are judged by the host the browser actually loads them from. The local server and the desktop app allow fewer image sources (#840).
- The connector keeps webhook replay history in `relay-webhook-deliveries.sqlite`, shared by every connector on the machine. The old JSON file is imported once (#835).

### Fixed
- The connector checks every message from the relay before acting on it, and a malformed message can no longer stop it (#832).
- Narrowing a share, or removing its member from the workspace, now takes effect on the machine. The share dialog says while the computer hasn't confirmed it yet (#833).
- An open session stops receiving output once the device that opened it is removed from the computer (#841).
- Pasting a trust command into Settings → Remote access works: the field no longer changes its case (#837).
- The machine limits how much grant checking a single request can cause (#836).
- The relay limits how many audit rows one user's traffic writes, and answers malformed request bodies with a 400 without logging them (#839).
- Settings can be closed from the home screen when a machine can be opened (#838).
- In the web app and the Mac app, an action the computer refuses (for example a bypass session that needs a passkey) now shows an error instead of doing nothing. The Mac app, which can't use passkeys, says what works instead (#844).
- In the Mac app, links to other sites in the chat open in your default browser (#845).
- `codekin relay devices list` no longer says signatures aren't checked (#841).

## [0.11.0] - 2026-11-08

Relays and machines should update together. A relay on 0.11.0 applies schema migrations 12–16 at start. Machines on older Codekin keep working unsigned, but only 0.11.0 or later can confirm browsers and enforce signed control (the relay's `intents` floor).

### Added
- **Signed remote control.** A computer paired with a relay can now refuse anything the relay sends unless a browser you confirmed on that computer signed it, so a compromised relay can't run commands on it (docs/RELAY-SIGNED-INTENTS-AND-E2E-SPEC.md).
  - **Confirming a browser:** choose **Confirm this browser** under Settings → Machines, type the code it shows on the computer, then type the computer's code back into the browser. Your first confirmed browser turns the protection on.
  - **Passkeys:** a passkey can add your other browsers, and can be required for privileged actions such as always-allow rules, bypass permissions and device changes.
  - **Shares:** sessions you share are signed for the other person's devices with **Allow** in the share dialog.
  - **Workspaces:** owners can **Require confirmed devices**, with an optional grace period.
  - **On the computer:** Settings → Remote access, and `codekin relay devices` / `codekin relay audit`, show the devices, the policy and a tamper-evident log.
  - **Replay protection** is kept in `relay-devices.json.replay.sqlite` beside the device list. On an existing installation the connector waits out a one-time ten-minute recovery window before it accepts signed actions (docs/OPERATIONS.md).
- **Relay activity audit:** the relay records session activity it forwards (prompts sent, approvals answered, sessions created or stopped, permission-mode changes, uploads) without their content, with filters in the audit API (#813).
- **GitHub webhooks through the relay:** a machine with no public URL can receive GitHub webhooks at a per-machine relay URL, managed under Settings → This machine → Webhooks. GitHub's signature is still checked on the machine, with a secret the relay never sees (#802, #805).
- **Connector version floors:** the relay refuses traffic to a connector below the floor for a capability a workspace requires, and shows the machine as **update required** instead of offline (#806).
- **Relay operations, all optional and off by default** (docs/RELAY-HARDENING.md):
  - `/api/health/live` and `/api/health/ready` probes; usage counts moved to the authenticated operator stats (#803).
  - Scrubbed error reporting to a Sentry-compatible endpoint with `RELAY_ERROR_DSN` (#807).
  - Per-workspace quotas from `RELAY_QUOTAS_FILE`, with traffic metering and throttling over a daily quota (#808, #810).
  - Abuse signals with an operator review queue, using thresholds from `RELAY_ABUSE_POLICY_FILE` (#811).
  - `RELAY_STAGING=1` staging mode and a staging gate suite (#809).
- **macOS Keychain:** the desktop app keeps the relay machine secret in the Keychain instead of `relay.json` (#812).

### Changed
- The web app bundles its fonts and needs no third-party origin. Remote images in transcripts, Joe messages and docs render as links instead of loading, and the server accepts CSP violation reports (#804).
- The self-hosting nginx examples ship security headers: a strict CSP, HSTS, COOP/CORP and related headers (#800).

### Fixed
- The relay validates every message from browsers and connectors before acting on it, and closes a malformed peer on its own while serving the rest (#815), and hardens metering, audit state and credential recovery (#816).
- Opening a session always lands at the latest messages. The chat remembered whether you were at the bottom of the *previous* session, so after you had scrolled up anywhere (or WebKit reported a stale scroll position) the next session opened at the very top, where the browser had parked it while the transcript was empty — most visibly in Safari and the desktop app. A newly opened transcript now starts at the bottom and holds there for a moment while code blocks and images settle, unless you scroll it yourself

## [0.10.5] - 2026-11-07

### Fixed
- In Safari and the desktop app, the chat no longer snaps back up to the latest response while an agent works. Every streamed update re-created each code block, inline code and link in the transcript (react-markdown's overrides were a new object on every render), and WebKit, which scrolls on a separate thread, answered the teardown of those nested scroll areas by snapping the chat to a stale position. The overrides are now stable and unchanged messages don't re-render. The chat also holds its auto-scroll while you scroll (trackpad momentum included) and never writes when already at the bottom (#794)

### Changed
- The desktop welcome screen no longer reads as a choice between running agents on this Mac and using the web app: the options are now **Start with this Mac** and **Start with Codekin on the web**, and the screen says you can use both from the Location menu (#791)

## [0.10.4] - 2026-11-07

### Changed
- The Dark and Light themes now use the codekin.ai colors: orange on cool ink and paper grays instead of gold on teal. Only the color tones changed, not their brightness, so contrast is the same, and tests now check Dark and Light against the same contrast floors as the other themes. Workflow event badges move from terracotta to a dusty rose so they don't read as the new orange. The other seven themes are unchanged. The logo in the sidebar, mobile bar and Settings matches the new icon (rings in the text color, dots in the theme's primary color), and the desktop app's loading screens and the server's 404 page use the same colors. Light's link color is a touch darker to reach 4.5:1 (#787)
- Bypass and Skip permissions are flagged more quietly: instead of a red-tinted composer, the composer's top-right corner turns red, and picking a risky mode from the composer menu shows a small note above the composer ("Got it" / "Switch to Default") instead of a browser confirm dialog. The Settings default-mode picker drops its confirm too. The "Bypass permissions background" setting is removed (#792)

### Fixed
- In the desktop app, a session followed to the bottom no longer drifts back up to the last response while an agent works. The chat only re-pinned to the bottom when a message arrived, but tool groups, the activity line and code highlighting also change its height; Chrome's scroll anchoring hid that, WebKit doesn't. The chat now stays pinned whenever its content resizes, unless you have scrolled up (#789)
- Filled orange buttons in Dark (such as **Changes**) had dark text at about 3.3:1 after the retint. Their fill is now a brighter orange: 5.4:1 or better (#793)

## [0.10.3] - 2026-11-07

### Added
- The desktop app now asks on first launch how you want to use it: **Run agents on this Mac**, or **Connect to Codekin on the web** (app.codekin.ai or your own relay). Choosing the web skips starting the local server until you pick This Mac from the Location menu, so a Mac that only opens relayed sessions never runs one. **Codekin → Welcome…** asks again; existing installs keep working as before (#786)

### Changed
- New icon everywhere, matching codekin.ai: ink rings with orange dots. The web app's favicon follows the system light/dark scheme and gains sharp 180/192/512 px home-screen icons. The desktop app has a proper macOS icon (the mark on a dark plate, every size up to 1024 px), used by the Dock, Finder and the `.dmg` installer, and a new menu bar icon (#785)

### Fixed
- In the desktop app, the session view no longer jumps back up to a random point in the transcript. WebKit reports the page hidden whenever the window is covered, hidden or on another Space, and each return rejoined the session, rebuilt the whole transcript and lost the scroll position. A return within 25 seconds no longer rejoins (nothing can have been missed), and when a rebuild does happen, a reader who had scrolled up stays where they were (#784)

## [0.10.2] - 2026-11-07

### Fixed
- The desktop app's server still couldn't start in 0.10.1 (`different Team IDs` from `better-sqlite3`). Under the hardened runtime, library validation also refuses an ad-hoc-signed addon, which has no Team ID to match. The bundled Node now has the `disable-library-validation` entitlement, as the official Node binary does, and CI checks for it. Confirmed on macOS 26.7.1 (#780)

## [0.10.1] - 2026-11-07

### Fixed
- The 0.10.0 desktop app couldn't start its server on a Mac (`dlopen … different Team IDs` from `better-sqlite3`). The SQLite module's prebuilt binary is signed with its publisher's Apple Team ID, and the app's bundled Node, signed ad-hoc under the hardened runtime, refuses to load code from another team. The app now ships the binary re-signed ad-hoc, as the binaries compiled at build time were before 0.10.0, and leaves out prebuilds for other platforms. The npm package is not affected (#777)

## [0.10.0] - 2026-11-07

**Upgrading:** check `node --version` first. On anything older than 22.14, upgrade Node (for example `nvm install 24`) before `npm install -g codekin@0.10.0`: npm only warns about the `engines` field, and the new SQLite module crashes on load on older Node. The desktop app bundles its own Node and isn't affected.

### Added
- **Hosted locations in the desktop app.** The app can now open app.codekin.ai or any self-hosted relay as well as this Mac: **Location** in the app menu and the menu bar icon switches between This Mac and saved relays, and **Add Location…** / **Manage Locations…** add, rename and remove them. Each relay gets its own window storage (macOS 14+), so sign-ins never mix, and the Mac's own server keeps running while a relay is on screen. The last location reopens at launch (#775)
- **Desktop sign-in through the browser.** The app signs in to a relay in your default browser, where GitHub, passkeys and your password manager already are, and the browser hands the sign-in back to the app. The relay asks you to confirm first ("The Codekin desktop app is asking to sign in…"), the one-time code lasts 60 seconds, and PKCE means another program that catches it can't use it. Inside the app, passkey checks also go through the browser; authenticator-app codes work in the app (#774, #775)
- **Settings → Devices → Desktop apps** on hosted Codekin lists the apps signed in to your account, each with its own sign-out. "Sign out everywhere" also cancels sign-ins still on their way to an app (#774)
- `GET /api/relay/info` identifies a Codekin relay (`{ app, version, name }`) so the app can check an address before saving it. Self-hosted relays can set `RELAY_NAME` for the name the app suggests (#774)

**Self-hosted relays:** the new routes are all under `/api/`, so the documented nginx config needs no change. The control-plane database migrates itself on first start (migration 6).

### Changed
- **Breaking: Codekin now needs Node.js 22.14 or later** (24 LTS recommended). Node 20 has been end of life since 2026-04-30, and Codekin already depended on packages that need Node 22. `package.json` now declares `engines`, `install.sh` installs the current LTS when it finds an older Node, and CI tests Node 22, 24 and 26 (#771)
- `better-sqlite3` upgraded to 13, which ships prebuilt binaries for macOS, Linux and Windows inside the package. `npm install -g codekin` no longer compiles SQLite from source, so it works on Node 26 without Python or a C++ toolchain, and it isn't affected by npm 11's install-script blocking (#771)

### Fixed
- The Claude model picker no longer shrinks to a single model. Model discovery ran its probes in the server's working directory, so each one loaded that repository's `CLAUDE.md`, MCP servers and project hooks; a slow `Stop` hook there outlasted the 30-second probe timeout, and models whose probe timed out were dropped from the list for 24 hours. Probes now run in an empty temporary directory, and the server log names the models whose probes failed (#772)
- Sessions started by a Codekin server that was itself launched from a Claude Code session (for example, an agent running `pm2 restart`) no longer inherit that session's identity. Variables such as `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_CODE_EXECPATH` and `CLAUDE_PROJECT_DIR` are now removed before Claude, Codex, OpenCode or Grok is started; user configuration such as `CLAUDE_CODE_OAUTH_TOKEN` still passes through (#772)

## [0.9.10] - 2026-11-07

### Fixed
- Codekin run with `codekin start` or as a service, without `CORS_ORIGIN` set, now keeps its live connection. Since 0.6.4 the server closed the WebSocket of its own page (`4003 Origin not allowed`), because the default `CORS_ORIGIN` is the Vite dev server, so the UI never received session updates or agent status. Pages served by the server itself are now accepted when it's reached through `localhost` or an IP address; deployments on a domain name still set `CORS_ORIGIN`
- The update check no longer fails with an unhandled `ENOENT` on npm installs: it read `server/package.json`, which isn't in the npm package, instead of Codekin's own version
- Joe's Codekin tools work again under Codex after Node or Codekin moves (for example a Node upgrade, an npm reinstall, or the planned desktop app at a new location). The `[mcp_servers.codekin]` section in `~/.codex/config.toml` was written once and never updated, so it could keep pointing at a Node binary that no longer exists. Its `command` and `args` are now kept current on start; the rest of the file, including other keys in that section, is left as is

### Added
- Settings → Permissions → **Composer appearance** chooses whether the composer turns red in Bypass and Skip permissions modes (red by default); the warning label and confirmation stay either way (#751, #753)
- First internal build of the **Codekin desktop app** for Apple Silicon Macs, attached to this release as an unsigned prerelease `.dmg`. It bundles the server and its own Node runtime, pairs with app.codekin.ai from Settings, runs from the menu bar, and updates itself. See `desktop/README.md` (#755–#765)
- **Settings → Remote access** pairs this machine with app.codekin.ai (or a self-hosted relay) from the browser: confirm a short code on the relay and the machine comes online, no `codekin relay login` in a terminal needed. The page also shows the connection state and can unpair the machine. `codekin relay login` now runs the same code
- Hidden `codekin app-server` command for the planned desktop app: sets up a credential on first launch, attaches to a running Codekin server that accepts it, or starts the server in-process, reporting the outcome as event lines and handing the token to the parent over a private file descriptor
- `GET /api/ping` answers `{ "app": "codekin", "version": "…" }` without a token, so launchers such as the planned desktop app can tell a Codekin server that uses a different token apart from another program on the port

### Changed
- Only one Codekin server can use a data directory at a time. The server locks `DATA_DIR` and `~/.codekin` at startup, before opening any state, and a second server (even on another port) exits with `Another Codekin server is using …`. The lock lives in `.codekin-owner.sqlite` and is released automatically when the server exits or crashes
- An older Codekin now refuses to start against data last written by a newer one, instead of running on top of it
- `codekin setup`, `codekin start` and the service units now share one launcher module (`bin/lib/launch.mjs`); behaviour is unchanged
- The server now exits with status 1 when it can't bind its port (for example when it is already in use), instead of logging the error and staying up without serving anything

## [0.9.9] - 2026-11-06

### Added
- Per-session reasoning effort for Claude and Codex sessions (#743)
- The composer lets you choose which permission modes are enabled, cycles through them with Shift+Tab, and tints by mode (#741)
- On macOS, the repositories path can be picked with the native folder dialog (#740)

## [0.9.8] - 2026-11-04

### Fixed
- Approval prompts no longer disappear when a phone locks or switches apps. Pending prompts used to be denied 10 seconds after the last viewer disconnected; in your own sessions they now stay pending and show again when you come back. Unattended automation sessions (webhook, workflow, stepflow, orchestrator) still auto-deny (#738)
- If an approval timed out while nobody was watching, the next device to open the session gets a "While you were away" notice instead of only a line in the transcript (#738)

## [0.9.7] - 2026-11-03

### Fixed
- A phone that just claimed a device link can now add a passkey on an account that has two-factor authentication. Before, **Enable biometric sign-in** always failed there, because the device-link sign-in did not count as a recent second-factor check (#736)
- Passkey setup says why it failed (needs a fresh check, sign-in ended, wrong address, unsupported device) instead of "That did not work". A passkey the device already holds, for example one synced through iCloud Keychain, no longer counts as a failure (#736)

## [0.9.6] - 2026-11-03

### Changed
- Running sessions in the sidebar no longer get a green background tint, which competed with the active-session highlight. The pulsing status dot still marks them (#732)

### Fixed
- The **New** session popover no longer runs off the left edge of the window when the sidebar is narrow (#734)
- Text typed right after starting a new session is no longer lost when the session comes up (#733)
- On mobile, unlocking the phone in a relay session no longer shows "Connection lost" and stalls for seconds; a dead relay socket is detected on resume and reconnected quickly (#731)
- A dead Codex login (401 on connect) is now reported once with a `codex login` hint, instead of being retried as a transient error (#729)

### Security
- `npm audit fix` clears new advisories in undici, vite, zod and launch-editor (#730)

## [0.9.5] - 2026-10-20

### Changed
- Workspace admins can no longer transfer a machine to another member. A locked machine gets an **Unlock** button instead, for when its owner rejoins; anyone else pairs their own install as a new machine (#727)
- The input box gets focus when you return to the window (#723)

### Fixed
- When an answer to a prompt goes nowhere (already answered, expired, or the agent has stopped), the spinner stops and only you see why, not every viewer (#726)
- Grok naming and handoff prompts no longer fail with ENXIO; they're passed through a temp file (#722)

### Security
- Hosted relay: transferring a member's machine revoked nothing, so an admin could take over a live machine; machine transfer is now gone (#724, #727)
- Hosted relay: opening a device link asks before switching the browser to the link creator's account, and every pairing screen, the install command, `install.sh` and the CLI name the account the machine joins (#724)
- A failed `join_session` no longer leaves the socket acting on its previous session, which let a shared user's frames land in a session other than the one checked (#724)
- People a session is shared with can answer only a specific, open prompt with the permission it needs. Answers without a valid request id are refused, and "always allow" rules and plan approval stay with the owner. Answering questions needs "send prompts", and OpenCode shell prompts need shell approval (#725)
- Answers to prompts that are already settled are dropped instead of reaching the agent as a message (#725)

## [0.9.4] - 2026-10-18

### Added
- PDF files can be attached to messages (#708)

### Changed
- The sidebar orders sessions by latest activity, and live sessions stand out with a status label and a row highlight (#710, #712, #715, #716, #717, #718, #719)

### Fixed
- New Claude sessions no longer inherit a Codex model, and reloading a session no longer syncs another harness's model onto it (#713, #714)
- The relay drops unresponsive browser sockets so they stop holding stream slots (#709)

### Security
- `env` and `find -exec` can no longer slip arbitrary commands past "Always allow" patterns (#707)
- WebSocket frames are capped at 4 MiB, and only the proxy-appended `X-Forwarded-For` entry is trusted, so clients can't spoof their address (#720)
- Dependency advisories fixed: proxy-addr, MCP SDK, dompurify, source-map-js and hono (#711)

## [0.9.3] - 2026-09-30

### Added
- GPT-6.1 Sol appears in the Codex model picker while older Codex app-server catalogs have yet to list it. An app-server entry takes precedence when available (#705)

## [0.9.2] - 2026-09-30

### Added
- **Grok Build as a coding agent** — xAI's Grok Build joins Claude Code, Codex and OpenCode. Codekin drives `grok agent` over ACP with streamed turns, approvals through Codekin's own prompts (Grok's all-commands "always allow" is never used), plan mode, model switching and resume. Grok appears in the new-session and repo pickers, the "Hand off to" list, the connection popup, the environment checklist and the installer. Agent Joe, Joe's child sessions, workflows and loops don't run on Grok yet (#697, #699, #700, #701)
- **Work with Agent Joe from any repo session** — start a message with `@Joe` or use **Ask Joe**. The composer shows who will receive it, Joe answers in the same conversation, and it posts task cards there when work is accepted, needs a decision, is blocked or is ready for review. A decision answered in the chat or in Tasks resolves in both places. **Hand over to Joe** and **Take back control** in the session menu make it explicit who drives a session (#702)
- **Tasks** — a durable task list per repo that follows each child session's lifecycle, in a sidebar view that replaces the Joe chat: decisions, reviews, running, queued and to-do work across repos, a per-repo overview and **New task**. A task only shows as running once an attempt actually starts. Joe's transcript remains as a read-only activity log (#692, #693, #702)
- **Repo maintenance** — explicitly put Joe in charge of a repo with a reviewable plan of responsibilities, each linked to the automations that check it and a response policy (notify, propose work, investigate or implement). Health comes from real check evidence, and missing, stale or failing checks never show as healthy. A maintenance view at `/maintenance/<repo>`, a status line under each maintained repo, pause/resume that keeps every automation's own settings, and "Run independently" to release an automation (#696, #703)
- **Joe manages repo automations** — typed tools to list, create, update, disable, remove, validate and inspect repo automations and their health and trigger history, backed by the same service as the Automations view. Changes are revisioned, retries apply once, and every change is recorded with its reason and origin (#698)
- **Joe session control** — follow up, stop, resume, close and list child sessions (#691)
- **Branch review** — review everything a branch changes since its merge base (#674), files with uncommitted edits marked in the task view (#675), a read-only pull request card with CI checks and review state (#676), and review comments anchored to diff lines, sent to the agent as one batch (#677)

### Changed
- **New sessions start in their own git worktree by default** (#668). An isolated session never falls back to the shared checkout (#672), worktrees are created and removed without destroying work (#669), and archiving keeps the worktree until you remove it (#673). Workflow runs also use a fresh worktree (#689)
- **Redesigned Changes panel** — a pinned, filterable file list grouped by folder, one file's diff at a time with `J`/`K`, an inline discard confirmation that names new files, and layouts for narrow panels and phones (#685, #687). The Changes button shows whenever a session has something to review (#679)
- UI preferences are stored on the server instead of in the browser (#670), and the hosted app remembers your workspace and machine per user (#671)
- Joe needs an explicit harness choice, and its child sessions inherit its harness, model and permission mode (#684, #695). Joe's composer has the same permission picker as sessions, with a read-only inspection allowlist (#694)
- Loop engine decision, evaluation and intervention paths are split into separate modules (#686)

### Fixed
- Joe's child lifecycle is truthful: stopping a child cancels it, answering unblocks it, and completion is verified against the pushed commit (#688)
- Codex shell commands now match saved approvals, and compound commands are approved segment by segment — stricter for Claude sessions too: `cat x | wc -l` needs both commands approved (#694)
- Joe's scoped token was rejected by the workflows, runs, loops and deployments APIs (#698)

### Security
- WebSocket broadcasts (including approval prompts) reach only authenticated connections, the server binds to `127.0.0.1` by default (set `BIND_HOST=0.0.0.0` to expose the port directly), and the access token is passed as `#token=` so it stays out of logs (#690)
- Dependency advisories fixed: fast-uri, qs (#667), undici, vitest and ip-address (#683)

## [0.9.1] - 2026-09-28

### Changed
- **Settings is easier to read** — every page uses the same layout: titled blocks with a one-line description, and each setting as a row with its explanation on the left and the control on the right. Larger type across the page, one button size, higher-contrast help text, two-factor status shown row by row with a warning when no recovery codes are left, and Sessions and Webhooks split into focused blocks (#663, #664)
- Settings opens as a page of its own, without the session sidebar (#657)
- The Permissions page loads every repo's approval rules in one request and groups them by repo and tool, with revoke at each level (#659)
- "Share this session" moved into the session row's menu in the sidebar (#660)
- README and npm package description follow the codekin.ai messaging: "A workbench for serious AI coding", why teams choose Codekin, features grouped as interactive workbench / orchestration & automation / open platform, and use cases

### Added
- **Guide to hosting your own Codekin web app** (`docs/SELF-HOSTED-RELAY.md`): the relay and web app run on any server under your own domain, GitHub OAuth app and database; app.codekin.ai is one instance. The README and getting-started guide now describe remote access that way, and the relay runbook reflects workspaces, invitations and 2FA

### Fixed
- Select menus show an inset chevron instead of the native one flush against the border (#662)

## [0.9.0] - 2026-09-28

### Added
- **Workspaces** in the hosted app — machines, session shares and the audit log now belong to a workspace, and every role is per workspace (owner, admin, member, viewer). Switch between workspaces, create one (when permitted), and manage members: change roles, suspend, remove, or leave. Owners and admins see every machine in the workspace and can transfer or remove it, but only open sessions shared with them; a removed member's machines are locked until transferred. The single organization of earlier releases becomes the first workspace, with existing roles carried over (#645, #646)
- **Workspace invitations** — owners and admins invite people by GitHub username or email address with a single-use link that expires after 7 days. The invitee accepts by signing in with GitHub, which checks the invited account (or a GitHub-verified email) — and also admits new accounts, so access no longer needs a server-side allowlist change (#647)
- **Two-factor authentication** — authenticator apps (TOTP), passkeys and single-use recovery codes. Required for workspace owners and admins, and for everyone in a workspace that turns on "Require two-factor authentication". Sensitive actions — adding a passkey, linking a device, granting admin, deleting a workspace — ask for a fresh check first. Operators can reset a locked-out account with `relay-admin-cli reset-mfa` (#648, #649)
- **Settings as a full page** — Settings moves from a dialog to `/settings/<section>`, grouped into Account (profile, security, appearance), Workspace (general, members, machines), This machine (connection, sessions, permissions, webhooks) and, for the operator, Platform (accounts). Sections can be linked directly, and on phones Settings is a list with one section per page. Opening Settings no longer leaves the session you are in (#651, #652, #654)
- **Platform accounts page** for the operator: every account's status and who may create workspaces (#654)

### Changed
- Theme palettes are more distinct from one another, and Matrix is softer on the eyes (#653)
- Relay sessions end 30 days after sign-in even when active, and REST requests that change data must come from the app's own origin (#644)

### Security
- Hosted access audit (#643) and fixes: signing out closes that session's live connections, "sign out everywhere" also cancels pending device links, invalid share expiry dates no longer mean "never", viewers are read-only, and passkey sign-in no longer reveals whether an account is disabled (#644)
- Hosted session isolation: proxied paths are canonicalized and grantees are held to exact routes, events from other sessions are no longer relayed to a session's grantees, and share changes, machine audit logs and machine removal re-check current authority (#655)

## [0.8.1] - 2026-09-27

### Added
- **Color themes** — the dark/light toggle becomes a theme selector with nine themes: Dark and Light (unchanged) plus Midnight, Paper, High Contrast, Solarized Light, Dracula, Gruvbox and Matrix. Pick one from the Settings grid, the sidebar palette menu or the command palette. Themes change color only, and every added theme is tested against contrast floors. The saved theme now applies before first paint, removing the dark flash light-mode users saw on load (#638, #640)
- **Hosted access at [app.codekin.ai](https://app.codekin.ai)** — reach the agents on your own computer from any browser, phone or tablet through an authenticated relay: frontend transport abstraction (#544), control plane with GitHub sign-in (#545), machine pairing and the relay connector (#546), the REST API (#547) and session streaming (#549) over the relay, session sharing with ACLs and an audit log (#550), and relay hardening — backpressure, rate limits, retention (#552)
- **Hosted setup and accounts** — open straight into the workspace (#558), restore the connection on reload and manage machines from Settings (#562, #563, #564), a one-line install-and-pair command (#596), a persistent embedded connector and an installer that works with any supported agent (#635), a focused first-run setup with resumable machine setup and safe return after sign-in (#636), sign out everywhere (#586), owner/admin user management (#567), and cloning a repo the machine doesn't have yet (#569)
- **Device linking and passkeys** — bring a phone onto the hosted app by scanning a QR code, then sign in with Face ID or a fingerprint via WebAuthn passkeys (#573)
- **Cross-harness session handoff** — switch a session to another agent (Claude Code, Codex, OpenCode) and carry its context across (#548)
- **Loops 2.0** — a durable engine core replaces v1 (#620); a control plane with a plan stage, setup wizard, run workspace and operations home (#621); an evaluator platform with remote CI and a completion scorecard (#622); parallel workstreams, checkpoint forks, lessons and version stats (#623); and model-based reflection (#624). Goal runs emit events on the shared push channel (#578)
- **Automations view** — workflows, loops and Agent Joe's runs in one place with a needs-attention banner (#582), backed by a single run database and a merged All-runs feed (#581, #585, #591), a trigger log explaining why runs did or didn't fire (#618), and live workflow events in the UI (#576)
- **Trigger engine** — pre-dispatch gates, a trigger ledger and a heartbeat (#602), a repo activity index that gates dispatch by tier (#603), and durable at-least-once signals (#605) that accepted PR webhook events now ride (#614)
- **Deployment and host monitoring** — a deployment registry with deterministic probes and breach signals to Joe (#606), auto-diagnosed incident response and security probes (#607), an error-rate log probe (#612), a learned p95 latency baseline and TLS protocol floor (#616), host probes with propose-tier maintenance, a weekly digest and a startup greeting (#608), `npm audit` on dependency changes (#617), and a Deployments tab in Automations (#610)
- **Agent Joe** — a first-party Codekin MCP server (#587), also registered for OpenCode and Codex (#619); Joe runs on any supported agent with a persisted choice and `AGENTS.md` (#604), picks its model from the composer (#599), hears loop run events (#588), and handles prompts according to their trust level (#590)
- **Composer and sidebar** — one control for agent and model (#559, #560), the agent marked on every session row (#561), two-line session rows (#565), agent availability in every provider picker (#592), and the connection target in the connections popover (#568)
- **First-run environment checklist** on the landing screen (#593)
- Point-release model discovery: Fable 5.1, Opus 5.5 and GPT-6 (#631)
- Background AI utilities such as session naming no longer depend on a single hardcoded vendor (#597)

### Changed
- One harness registry on the server, with one definition per agent (#595)
- A shared run-status vocabulary with stop-verb aliases (#580), and one frontmatter splitter with YAML-first workflow parsing (#579)
- The monitor poll and outbox flusher run on the engine's dispatch tick (#615)
- The OpenCode SSE event dispatcher is split into focused handlers (#629)
- The server's TypeScript target matches the app's (#540)

### Fixed
- New sessions start on the selected model, and the light-mode thinking badge is easier to read (#537)
- Codex sessions whose thread has no rollout yet can be recovered (#551)
- Goal runs work headless: allowlist, blocked status, restart recovery and open kinds (#574)
- Agent Joe no longer loops on a stale resume, and a stdin `EPIPE` no longer kills the server (#594); notifications are never injected mid-turn (#589); the outbox/manager module-init cycle is broken (#628); the monitor lists newest-first deterministically (#613)
- Local repositories are discovered without the GitHub CLI, and the landing screen reports readiness truthfully (#634)
- The hosted UI reaches workflows, loops, the run read model (#598) and the Deployments tab (#625); hosted workspace layout and connector diagnostics (#554); connector overrides are read from env files (#555)
- Deployment probes tolerate pm2 warning banners printed before its JSON (#609)

### Security
- Attachment paths are confined to the upload directory and webhook config mode is hardened (#538); model refresh is rate-limited and upload/date validation tightened (#542)
- Relay authorization: machine ownership enforced with live revocation (#557), authorization bound to immutable GitHub ids with live sockets revoked (#566), hosted access revoked immediately (#577), and stored sessions destroyed on revocation with the pending gate closed (#583)
- Dependency fixes: critical/high CVEs in the workflows lock file (#627), and multer 2.4.0 (#630)

## [0.8.0] - 2026-08-05

### Added
- **Goal Runs** — a durable, auditable act→verify→continue loop that wraps a coding session, surfaced as the "Loop Runs" page at `/loops`. A run drives a maker agent against a goal until a *deterministic* verifier (the loop's own verify commands, checked by exit code) passes, under turn and cost budgets, with readonly path constraints, a no-change nudge and debounced verification. Every turn is recorded in a per-run evidence ledger in `~/.codekin/goal-runs.db`. Includes `/api/goal-runs` (templates, runs, ledger, start, abort) and three shipped loop templates: CI Autorepair, Coverage Increase, Dependency Upgrade (#517)
- **Maker–checker review pass** — when a loop spec names a `checker` provider, a passing verifier hands the diff to a second provider on its own review branch, so no model grades its own work; `approve` finalizes, `request_changes` feeds notes back to the maker, and an unparseable or escalated verdict routes to `awaiting_human` (#517)
- **Deterministic finalization** — on success Codekin commits the verified tree, pushes the branch and opens a PR itself (recovering an already-open one) instead of trusting the agent's prose, recording the PR URL on the run (#517)
- **Claude Opus 5 and Sonnet 5** — correct 5th-gen model IDs are probed (the generation uses dateless single-number IDs), both models are in the fallback lists, and new sessions default to Opus 5 (#520)
- `POST /api/claude/models/refresh` to force model rediscovery without restarting the server (#521)

### Changed
- **Design system overhaul** (#522, #523, #526, #527, #528, #529, #530, #531, #532, #533, #534) — the visual layer is now token-driven end to end:
  - **Five named type steps** (`text-micro` / `meta` / `body` / `title` / `head`) replace every hardcoded pixel size in `src/components`; the only exception is the 16px mobile composer textarea, which prevents iOS zoom-on-focus
  - **Three surfaces** (page / `bg-surface` / `bg-surface-raised`) with a single `shadow-floating` and two radii (`rounded-control`, `rounded-floating`); the hardcoded sidebar background is gone
  - **Semantic tokens as the only public API** — raw neutral steps and default Tailwind palette classes are migrated to `bg-page`/`text-ink*`/`border-edge*` and the intent families, enforced by a new ESLint guard on `src/components`
  - **Density as one token** — `--row-h` / `--row-pad` / `--icon-size` / `--tap-min` with a `data-density="touch"` scope, replacing per-element `isMobile` sizing ternaries
  - **Quieter transcript** — hanging timestamp gutter shared by every turn, consecutive tool calls collapsed into one summarised rail, real surfaces for user turns, and a centred `--measure` column (84ch) that the composer shares
  - **Composer** — sizes to its content from a two-line minimum, drops the drag handle and its stored heights, becomes a card in the transcript column rather than a full-bleed band, and collapses session state to icons that expand on hover or focus; the token/cost indicator is gone
  - **Sidebar** — one labelled New button plus per-repo new-session, repos as uppercase section labels with sessions flush beneath, per-row overflow menus that are reachable on touch, keyboard-navigable rows, three status treatments, and a resizable repo drawer that owns Docs / Archive / Approvals in a single scroll region
  - **Settings** — archive retention and default permission mode become app-wide, with a skip-permissions warning and a global approved-pattern revoke-all
- **Accessibility** — passive text steps lifted past WCAG AA in every scope (`ink-muted` 6.78:1, `ink-faint` 4.63:1 in dark chrome; light mode 9.78 / 7.28), the light ramp spread so surfaces and borders actually separate, worktree state carried by the glyph rather than by colour alone, and a legible Send fill in both polarities (#527, #532, #533)
- Model probing is capped at 4 concurrent spawns (was 15) to stop tripping rate limits (#521)
- "Remove repo" is now "Close sessions" — it archives the repo's sessions and never touches the repo (#534)

### Fixed
- Model discovery no longer evicts live models on a flaky probe — failures are classified by the CLI's result JSON (404/403 means the model is really gone, anything else is transient), retried once, and last-known-good models carry over (#521)
- OpenCode reasoning no longer leaks into response text, including literal `<think>` tags and parts misclassified by the wrong REST endpoint (#514, #515, #516)
- The default permission mode is read at session-creation time, so changing it in Settings applies without a reload (#523)
- Picking a provider in the sidebar's two-step New menu now actually creates the session with that provider (#526)
- The repo drawer opened with no width; it now has a persisted, drag-resizable width and takes over the viewport on mobile (#534)
- Light mode no longer paints a hover fill on every sidebar button, which drew a second box inside an already highlighted row (#534)

### Security
- Validate every effective target path in `discard_changes`, including client-supplied `statuses` keys, before any git or fs call — prevents authenticated arbitrary file deletion (#519)
- Dependency upgrades past new advisories: multer 2.2.0, body-parser 2.3.0, undici ^7.28.0, brace-expansion ^5.0.8, postcss ^8.5.23 (both trees), vite 8.1.5, dompurify 3.4.12, @babel/core 7.29.7

### Tests
- Cover `orchestrator-learning` (1% → ~96% lines) and `orchestrator-memory-router` (28% → 100%) (#518)

## [0.7.0] - 2026-06-13

### Added
- **OpenAI Codex provider** — Integrate `codex app-server` (JSON-RPC 2.0 over stdio) as a third coding-agent backend behind the existing `CodingProcess` interface, unlocking ChatGPT-subscription-gated OpenAI models for sessions and workflows. Includes a `CodexProcess` adapter (handshake, event mapping, command/file-change approvals, thread resume across restarts, permission-mode → approvalPolicy/sandbox mapping), model discovery at `/api/codex/models`, startup binary/auth detection, and a frontend provider option with `codex login` guidance (#499)
- **Claude Fable 5 model support** (#492)
- **Dynamic Claude model discovery** — probe candidate model IDs at runtime instead of relying on static aliases, with Anthropic API and CLI alias probing, adding Opus 4.8 support (#479, #480)
- **Agent Joe resilience suite** — realtime blocked-child notifications (#498), persistent notification outbox with replay when the orchestrator returns (#501), pausable child timeouts with broader allowlist and worktree status in spawn responses (#503), ground-truth child completion verification instead of transcript sniffing (#504), and template fixes with a child transcript endpoint and org-aware repo discovery (#505)
- **OpenCode native integration** — use OpenCode's native agents, permissions, commands, and system context (#494)
- **OpenCode runtime improvements** — abort, compact, usage reporting, recovery, and subagents (#496)
- **OpenCode resilience** — resume hydration, restart recovery, mid-turn queueing, diff detection, and version check (#500)
- Compact, provider-aware new-session dropdown replacing the per-provider buttons (#509)

### Changed
- Apply UI style audit recommendations across prose, contrast, and palette (#508)
- Make coverage configuration honest (`coverage.all`) and start covering React components (#487)

### Fixed
- Dark-mode form controls and gold-button contrast (#510)
- Make todo panel updates reliable and close the panel when work stops
- Plan-mode permission lifecycle, read-only auto-approval, and skills refresh (#502)
- Harden OpenCode turn lifecycle per integration audit (#493)
- Canonicalize WebSocket `workingDir` (#488)
- Surface and resume archived sessions across repo clone paths (#482)
- Group webhook/stepflow sessions under canonical owner-namespaced repo (#481)
- Group nested worktrees under canonical main repo in sidebar (#476)
- Start new sessions on the latest model and surface reconnect notices (#483)
- Make session auto-naming resilient to rate limits and chatty replies (#484)
- Isolate session-naming `claude -p` from project context (#477)

### Security
- Validate identifiers in workflow query builder to prevent SQL injection (#490)
- Server-side magic-byte validation for uploads (M2) (#475)
- Security quick-wins (M3/M4) (#474)

### Documentation
- Add UI style & color scheme audit report (#507)
- Fix accuracy drift surfaced by docs audit (#489)
- Refresh docs — env vars and WORKFLOWS (#474)

## [0.6.5] - 2026-05-14

### Added
- Enforce single-branch report commit for AI workflows (#472)
- Add ecosystem.config.cjs.example with interpreter pin (#471)
- Notify parent session immediately when orchestrator child terminates (#462, #463)

### Changed
- Default to quiet mode — no boot-time Claude spawns or 15-minute monitor (#467)

### Fixed
- Only trip circuit breaker on `overageStatus=rejected` (#470)
- Make rate-limit notification text honest about backoff vs quota (#469)
- Cap headless session lifetime and circuit-break on rate limits (#468)
- Roll back dedup key on `startRun` failure; harden GitHub slug parser (#465)
- Fork audit branches from `origin/main` and restore main checkout (#457, #461)

### Security
- Sanitize commit-event prompt input, remove duplicate report write (#455)
- Validate commit-event repoPath, `set_permission_mode` WS check, dep alignment (#454)
- Canonicalize clone destination to prevent symlink escape (C1) (#453)
- Validate `permissionMode` at runtime on session creation (#452)
- Cron DoS, path traversal, dedup scoping, PATCH validation (#449)

### Chores
- Repo-health cleanup: orphaned dist, WS docs, tsconfig (#451)
- Bump marked from 17 to 18.0.2 (#450)
- Bump @multiplier-labs/stepflow to 0.3.4 (#445)
- Add `isWorkflowReportsBranch` to workflow-loader mock (#448)
- Add code-review and security audit reports for 2026-04-30 (#456)

## [0.6.4] - 2026-04-28

### Added
- Workflow engine restart resume and orphan session handling (#437)
- Unified ProcessCoordinator for session lifecycle (#404)
- Auto-setup GitHub webhook for PR Review workflows (#391)
- Add Claude Opus 4.7 to available models (#421)

### Fixed
- Single output path per audit + fresh branch per run (#441)
- Silence passive-repo alert for repos with no enabled workflows (#436)
- WS rate-limit bypass, gh call timeouts, and prompt-timeout docs alignment (#435)
- hooksPath resolution and CORS PATCH method (#432)
- Nested reports path, narrow CSP connect-src, and API docs drift (#426)
- Canonicalize repos_path and namespace local repo storage by owner (#425)
- Validate repoPath and cron expression on workflow/orchestrator routes (#423)
- Add hard key caps to auth and webhook rate-limiter maps (#418)
- Prevent JSON injection in commit-event-hook.sh (#417)
- Prevent symlink bypass in spawn route (#419)
- Harden docs browser root scope and persist canonical paths (#409)
- Widen Edit Workflow modal to prevent day label clipping (#408)
- Prevent spurious reconfigure when model is first assigned to a new session (#407)
- Polish Edit Workflow modal layout (#401, #403, #405)
- Streamline Edit Workflow modal layout (#401)
- Address GPT review feedback on report commit robustness (#400)
- Unify workflow report commit/push across MD and Stepflow systems (#398)
- Add API rate limiter map cap and attachment file size limit (#397)
- Harden path traversal, trust proxy, and image src allowlist (#394)
- Improve Edit Workflow modal layout with two-column design (#393)
- Roll window at boundary, not after (W5) (#438)
- Guard realpathSync in clone route (W4) (#438)
- Require Origin header in production WS handshake (W3) (#438)
- Clean up hooks for fully-removed repos (W2) (#438)
- Reject cron step value of 0 (W1) (#438)

### Security
- Harden settings repos-path and rate-limit child spawn (#431)

### Refactoring
- Decompose App.tsx into focused hooks (#416)
- Split orchestrator-routes.ts into focused sub-routers (#415)

### Tests
- Cover server coverage gaps: stepflow-prompt, session-persistence, version-check, webhook-handler-base, tool-labels, orchestrator-learning-router, orchestrator-routes, webhook-routes, commit-event-handler, error-page (#440)
- Cover auth, docs, session, workflow, and commit-event route handlers (#427, #428)

### Documentation
- Document H1 + M5 security error responses (#433)
- Address 2026-04-22 docs-audit findings (#429)
- Cleanup docs for Apr 15 audit — add PR review, cross-references, roadmap restructure (#414)
- Document WebSocket rate limiting and workflow restart-resume (#439)
- Session initiation audit report (#399)

### Chores
- Enforce strict @typescript-eslint/no-unsafe-* rules across codebase (#410, #411)
- Align server TS version and widen ESLint server glob (#430)
- Remove three unused exports (#434)
- Remove leftover blank line from debug lifecycle log cleanup (#420)
- Bump dompurify to 3.4.0 and better-sqlite3 to 12.9.0 (#424)

## [0.6.3] - 2026-04-14

### Fixed
- Resolve duplicate model messages and mixed thinking text for OpenCode sessions (#385)
- Persist OpenCode model selection across sessions (#384)
- Only show model info once per session instead of every turn (#383)
- Show 'Session started' immediately instead of empty chat on startup (#386)
- Prevent model/session message cascade on OpenCode session start (#387, #388, #389)
- Separate reasoning from text in OpenCode streaming for Kimi (#388)

## [0.6.2] - 2026-04-12

### Added
- Provider selection and searchable model picker in workflows (#375)
- GitHub webhook integration health checks and setup wizard (#373)

### Fixed
- Resolve deadlock preventing Claude session start (#382)
- Overhaul session lifecycle to fix crashes, message loss, and duplicate notifications (#381)
- Prevent message loss when Claude process exits before system_init (#380)
- Prevent session restart loops from process lifecycle races (#379)
- Preserve user input for session naming (#378)
- Persist OpenCode provider when saving workflow config (#377)
- Probe OpenCode availability on startup for accurate connection status (#376)
- Tighten retry regex patterns and dedupe model dropdown entries (#372)
- Set NODE_ENV=test in vitest config to prevent act-is-not-a-function failures (#371)

## [0.6.1] - 2026-04-11

### Added
- **Connection status popup** — Real-time provider health indicators with disable/enable toggles (#346)
- **PR Review workflow** — Add PR Review as event-driven workflow kind in Workflows UI (#334)
- Show disconnected message for OpenCode sessions (#345)
- Model picker with search, recents, and keyboard navigation (#368)

### Fixed
- Resolve ESLint template literal error in claude-process (#369)
- Address 5 small issues from audit reports (#366)
- Validate model when switching between claude and opencode sessions (#363)
- Add missing _isStarting property to restored sessions (#361)
- Prevent symlink-based path traversal in docs and reports endpoints (#358)
- Address 4 server correctness bugs found in code review (#359)
- Restore `wss:`/`ws:` in CSP connect-src to unbreak WebSocket connections (#356)
- Harden server security: auth token in headers only, rate limiting, CSP, WebSocket origin validation (#355)
- Strip GIT_* env vars from OpenCode server to fix worktree git operations (#353)
- Prevent stdio buffer deadlock in OpenCode server spawn (#352)
- Harden session restart logic to reduce spurious restarts and context loss (#351)
- Suppress spurious restart message during graceful shutdown (#350)
- Prevent false session resets from aggressive zombie detection and leave grace period (#349)
- Provider disabled overlay and input bar UX improvements (#348)
- Disable input and show message when provider is disabled (#347)
- Use FilePartInput format for image attachments in OpenCode sessions (#343)
- Strip user echo, handle reasoning deltas, and support text file attachments in OpenCode (#342)
- Make model dropdown scrollable with max 10 visible items (#341)
- Include provider field in serialized session info (#340)
- Prevent duplicate OpenCode messages and support image attachments (#339)
- Remove realpathSync fallback to prevent symlink path traversal (#337)

### Refactoring
- Migrate to open-source @multiplier-labs/stepflow (#333)

### Documentation
- Update changelog and README to feature OpenCode support (#357)

## [0.6.0] - 2026-04-10

### Features
- **OpenCode multi-provider support** — Use any LLM provider (Claude, OpenAI, etc.) via [OpenCode](https://github.com/nicepkg/opencode) as an alternative backend, with full streaming, tool events, plan mode, and permission control (#322)
- **Provider selector** — Choose between Claude Code and OpenCode per session, with dynamic model list fetching from configured providers
- **Pull request webhook handler** — Automated PR code review via GitHub webhook integration (#321)
- **Expanded agent permissions** — Curated tool allowlist for Agent Joe child sessions (#320)

### Fixes
- Wire provider through REST endpoints, workflows, and sidebar UI (#323)
- Address Apr 10 security and code review findings (#327)
- Resolve lint errors failing CI (#330)

### Refactoring
- Complexity quick wins — remove deprecated constructor, deduplicate methods, extract helpers (#331)

### Tests
- Add coverage for session-lifecycle, orchestrator-children, and prompt-router (#328)

## [0.5.5] - 2026-04-10

### Fixes
- Enforce report file output in CLAUDE.md instructions (#317)
- Respect permission mode for file tool auto-approval in hook (#316)
- Strip uninformative agent noise lines from chat display (#313)
- Address three security audit findings (M1, M2, W-2/L4) (#311)
- Strip GIT_* env vars when spawning Claude CLI processes (#307)
- Prevent branch deletion on caller-supplied names, use show-ref for detection
- Prevent worktree restart death loops with CWD validation (#305)
- Prevent broken worktree directories from causing infinite restart loops (#304)
- Preserve claudeSessionId on spawn failures (ENOENT) (#302)
- Resolve session restart race conditions and worktree index corruption (#301)
- Security, reliability, and housekeeping fixes (#298)

### Refactoring
- Extract session lifecycle into session-lifecycle.ts (#308)
- Extract PromptRouter from SessionManager (#303)

### Tests
- Add unit tests for session restart and worktree fixes (#306)

### Chores
- Housekeeping — fix contradictory comments, prune stale branches (#315)
- Remove dead orchestrator API functions and fix CORS_ORIGIN doc (#312)

### Documentation
- Fix stale paths, env vars, and remove non-existent endpoints (#300)

## [0.5.4] - 2026-04-06

### Features
- Support subscription/OAuth auth in addition to API key auth (#283)

### Fixes
- Fall back to fresh session when `--resume` hangs with zero output (#292)
- Stabilize Claude process lifecycle to prevent restart loops (#290)
- Resolve restart loop caused by race condition in `startClaude()` (#288)
- Exempt agent/orchestrator sessions from idle reaper and stale pruner
- Unblock standalone CLI sessions when `CODEKIN_SESSION_ID` is missing (#283)
- Remove dead export, fix docs drift, add logging to silent catches (#294)
- Address code review findings and stale docs (April 5 audit)

### Security
- Address 3 security audit warnings (W-01, W-02, W-03)
- Address 5 code review findings (W-02, W-03, W-04, W-09, I-09) (#282)

### Documentation
- Update API reference, orchestrator spec, and protocol docs

## [0.5.3] - 2026-04-03

### Fixes
- Overhaul approvals architecture for parity with native CLI (#280)
- Route ExitPlanMode through server's `requestToolApproval()` for correct PlanManager state transitions
- Make git push patternable so "Always Allow" creates a `git push *` pattern
- Unify approval timeout to 300s (5 min) for all session types
- Deny with clear error when `CODEKIN_SESSION_ID` is missing instead of silently hanging
- Pass ExitPlanMode rejection reason through to hook response

## [0.5.2] - 2026-04-03

### Features
- Add `--dangerously-skip-permissions` as a permission mode setting for sandboxed environments (#277)

### Fixes
- Resolve Agent Joe passivity issue (#273)
- Improve long session stability and resource management (#272)
- Pass `CODEKIN_SKIP_PERMISSIONS` env to hooks for dangerouslySkipPermissions mode
- Address security and code review findings
- Resolve 3 ESLint errors breaking CI

### Security
- Upgrade lodash to 4.18.1 to resolve high-severity audit vulnerabilities

### Refactoring
- Reduce code complexity across 6 high-priority areas (#267)

### Documentation
- Fix documentation issues from weekly audit

### Chores
- Upgrade TypeScript 6, Vite 8, ESLint 10, jsdom 29
- Improve dependency health per 2026-03-31 audit
- Improve code coverage across server and frontend modules (#265)
- Add repo health, security audit, and code commenting reports

## [0.5.1] - 2026-03-28

### Features
- Add actor allowlist filter for webhook events (#261)

### Fixes
- Fix archived sessions not showing worktree-based manual sessions (#264)
- Add context size management to GPT and Gemini review tools (#262)
- Enforce plan mode gating via hook + PlanManager state machine (#258)
- Use deny-with-message pattern for ExitPlanMode hook approval (#255)
- Improve orchestrator empty state layout (#254)
- Resolve listener leak, type-unsafe mutations, and wrong path in orchestrator (#253)
- Show stall warning only once until new user input (#252)
- Suppress repetitive orchestrator noise in chat (#251)
- Remove stall timer warning from orchestrator chat (#256)

### Refactoring
- Replace distributed plan mode flags with PlanManager state machine (#257)

### Documentation
- Improve code comments per comment assessment audit (#260)

## [0.5.0] - 2026-03-23

### Features
- **Agent Joe orchestrator** — AI agent that spawns and manages up to 5 concurrent child sessions, with dedicated chat UI, welcome screen, resizable input, color-coded sidebar status icons with tooltips, and configurable agent name
- **Git worktree support** — isolate sessions in dedicated worktree directories with mid-session creation, worktree name indicator in input toolbar, auto-enable setting, and full session context preservation across migrations
- **Permission mode selector** — dropdown in input bar to choose between permission modes
- **Per-session allowed tools** — pre-approve specific CLI tools for individual sessions; curl pre-approved for Agent Joe and child sessions
- **Upgrade notifications** — in-app banner when a newer npm version is available, plus `codekin upgrade` CLI command
- **Configurable message queueing** — optional queued message system as a setting (off by default)
- **Sidebar session status tooltips** — hover tooltips on session status indicators
- **Settings view improvements** — reorganized layout with better consistency
- **Session lifecycle hooks** — orchestrator approval endpoints for child session management
- **Dual-write approvals** — approval rules written to both Codekin and native `settings.local.json` for Claude CLI compatibility

### Fixes
- Fix ExitPlanMode double-approval, timeout-denial, and stuck-state bugs
- Fix AskUserQuestion handling: route through PreToolUse hook, properly extract questions/options, format answers correctly
- Save exact commands when "Always Allow" clicked for non-patternable commands
- Prevent restart cascade from stale session ID reuse
- Prevent session restore restart loop after server restart
- Fix Agent Joe child sessions not appearing in sidebar
- Prevent double-gating race in orchestrator respond endpoint
- Don't mark child session completed while tool approvals are pending
- Use `--resume` instead of `--session-id` when restarting Claude sessions
- Inject conversation context when Claude restarts after crash
- Key approval rules by repo root, not worktree path
- Clean up worktrees on session delete; prevent new sessions from inheriting worktree paths
- Strip inherited `GIT_*` env vars from child git processes
- Harden worktree creation against stale dirs and subdirectory cwd
- Fix SPA fallback with styled 404/500 error pages
- Fall back to control_request when permission hook can't reach server
- Fix sidebar menu highlight contrast and consistency
- Anchor skills popup to right edge to prevent viewport overflow
- Prevent CLI error messages from becoming session names
- Format API error messages instead of showing raw JSON
- Use gray color for orchestrator approval/denial messages
- Increase font size for AskUserQuestion prompts
- Polish orchestrator chat view (resizable input, remove clutter)

### Security
- Harden SQLite file permissions and shell JSON escaping
- Fix symlink traversal in browse-dirs path check
- Harden orchestrator path guards and sanitize branchName input
- Update flatted to resolve high-severity prototype pollution vulnerability
- Address critical and major findings from code review audits
- Fix SIGKILL timer leak, stale closure, silent approval escalation, unbounded file reads

### Refactoring
- Rename Shepherd to Agent Joe / orchestrator throughout codebase
- Extract DiffManager class and break up App.tsx into focused components
- Make prompt queue session-scoped
- Replace AI SDK with `claude -p` for session naming (removes AI SDK dependency)
- Extract DiffManager and RestartScheduler from SessionManager
- Reorganize input bar footer layout

### Documentation
- Add Shepherd/orchestrator session spec
- Implement comment audit improvements across 11 files
- Remove stale AI SDK references from docs

### Chores
- Add comprehensive diff-parser tests (coverage from ~1% to 98%)
- Fix code coverage gaps from March 16 coverage audit
- Add automated repo health and code review reports

## [0.4.1] - 2026-03-16

### Fixes
- Implement critical and warning findings from code review audit

### Chores
- Improve code coverage for diff-parser, approval-manager, usePromptState, ccApi

## [0.4.0] - 2026-03-14

### Features
- Add commit-review event dispatcher for event-driven workflow triggers
- Add commit-review workflow definition and UI kind
- Add cross-repo auto-approval inference
- Implement diff viewer sidebar for browsing session file changes
- Add inline slash command autocomplete and fix command routing
- Add configurable repos path setting for locally cloned repositories
- Add Code Review button to chat area when files are modified
- Implement approval system fixes (prompt queue, requestId matching, pattern-first storage, hook denial surfacing)
- Add repositories path setting to empty state view
- Add folder picker with path validation for repos path setting

### Fixes
- Fix file uploads: add markdown support, increase size limit, improve errors
- Use `path.extname()` for safer file extension extraction
- Upload files immediately when message is withheld
- Chunk git path args in discard to avoid E2BIG on large repos
- Fix missing approval prompts for WebSearch, WebFetch, and other tools
- Fix AskUserQuestion handling: fallback for malformed input, preserve option values
- Fix stale cron schedules and decouple commit-event auth
- Fix security issues from code review audit
- Fix Code Review button contrast in light mode
- Improve diff panel UX: global scroll, darker bg, lighter light-mode diffs
- Fix task popup overlapping diff view button and rename to Diff view
- Update DiffToolbar background color

### Security
- Fix security and correctness issues from GPT review
- Implement repo health audit fixes

### Documentation
- Add documentation from code comment audit
- Add approvals system fix spec

### Chores
- Remove obsolete `.codekin/outputs/` directory
- Remove orphan components `SessionList.tsx` and `SessionListPanel.tsx`

## [0.3.7] - 2026-03-11

### Features
- Add weekly Claude Code usage limit percentage to sidebar
- Add codekin.ai website link to README
- Add missing features to README and screenshot

### Fixes
- Fix webhook/stepflow sessions creating duplicate repo entries in sidebar
- Fix docs browser auth, suppress duplicate model messages, and auto-focus repo search
- Fix security and robustness issues from code review audit
- Reduce frontend complexity per complexity report findings
- Remove usage limit feature (`rate_limit_event` lacks usage percentage)
- Adjust sidebar bottom toolbar for mobile responsiveness
- Fix missing imports for `execFile` and `homedir` in session-manager

### Chores
- Implement repo health audit improvements
- Remove `GH_ORG` from README config table
- Gitignore PM2 ecosystem config and rename log path to codekin

## [0.3.6] - 2026-03-10

### Features
- Auto-detect GitHub orgs from `gh` CLI when `GH_ORG` is not configured
- Add GitHub org auto-detection to the setup/config wizard UI

### Fixes
- Remove GitHub org prompt from setup wizard (the org is now auto-detected)

## [0.3.5] - 2026-03-10

### Fixes
- Inject `PATH` and `HOME` into launchd plist for macOS service (gh CLI access)

## [0.3.4] - 2026-03-10

### Fixes
- Show helpful message when GitHub CLI (`gh`) is not installed

### Chores
- Add `codekin uninstall` command
- Add `codekin config` command to update API keys
- Add GitHub CLI auth check to installer
- Suppress npm deprecation warnings during install
- Add config and uninstall commands to README usage section

## [0.3.3] - 2026-03-10

### Chores
- Replace `react-syntax-highlighter` with shared `highlight.js` instance (bundle size reduction)
- Upgrade: express 4→5, multer 1→2, `@types/node` 24→25, drop `@types/dompurify`
- Fix `no-floating-promises` ESLint violations across frontend and server
- Add server `@types/*` to root devDependencies for CI build

## [0.3.2] - 2026-03-10

### Fixes
- Fix installer breaking when piped through `curl | bash`
- Shorten auth token from 64 to 22 characters
- Add server runtime deps to root `package.json` for global install
- Update install URL to `codekin.ai/install.sh` in README

## [0.3.1] - 2026-03-09

### Features
- Add image display support for tool results in chat

### Fixes
- Fix external images not rendering due to CSP
- Fix images hidden inside collapsed tool activity section
- Fix queued messages losing attached files on execute
- Persist images to session history for replay on session switch
- Read auth token from URL query parameter on initial load
- Add missing `image` variant to server `WsServerMessage` type
- Add mobile-responsive layout with sidebar drawer, top bar, and adaptive modals
- Improve mobile header alignment with fixed height and uniform button sizing
- Fix mobile layout issues: scrollbar, input height, sidebar close
- Fix mobile UX: prevent keyboard popup on approval dialogs, enlarge tap targets
- Fix mobile menu not closing when tapping content area
- Bump mobile icon sizes to 24px per Material Design standard
- Darken sidebar background and text for repo names, icons, and AI Workflows button
- Soften dark mode contrast: darker input bar, uniform text color

## [0.3.0] - 2026-03-09

### Features
- Docs browser: in-app markdown docs viewer with inline file picker,
  keyboard navigation, inverted header, and star/favourite persistence
- Workflow model selection: optional `model` frontmatter field; model badge in workflow list
- GitHub Webhooks section in Settings panel
- Repository Health built-in workflow type
- Custom TimePicker component replacing native browser time input; bi-weekly frequency toggle

### Fixes
- Fix workflow panel contrast in light mode
- Fix docs icon toggle (clicking again closes the picker)
- Fix sidebar timestamp vertical alignment
- Fix docs file picker not appearing on sidebar icon click
- Fix docs API: switch from path params to query params
- Fix sidebar session name bold and workflow list alignment
- Fix sidebar repo ordering (alphabetical)
- Fix workflow validate_repo failing when REPOS_ROOT is a symlink
- Fix Settings font sizes and light mode contrast
- Remove tracked dist/ files causing stale asset references
- Fix CI: restore better-sqlite3 as root devDependency
- Add missing auth variant to server WsClientMessage type

### Security
- Implement critical code review audit findings (H1–H3, M1–M6, L1–L4)
- Implement critical dependency audit findings

### Refactoring
- Reduce complexity across 7 modules per complexity audit
- Refine SessionManager split; complete delegation to extracted modules
- Improve Settings modal layout with section cards

### Documentation
- Add JSDoc and inline comments per comment audit
- Add docs browser implementation spec

### Chores
- Add 50 new tests from coverage audit
- Bump version to 0.3.0

## [0.2.2] - 2026-03-08

### Features
- Redesign workflow view: unified cards, multi-step wizard, cleaner edit
- Group workflow list by repo with compact rows and hover actions
- Sidebar: add Active sessions label and session count on collapsed repos
- Extract shared RepoList component with search filtering
- Wire up dynamic workflow kinds: API endpoint, frontend fetching, and repo registration
- Add repo workflow discovery and kind listing APIs
- Commit workflow reports to dedicated branch and push to remote

### Fixes
- Fix empty repo list in AddWorkflowModal by passing auth token to useRepos
- Show error message in AddWorkflowModal when repo fetch fails
- Fix shell injection in workflow-loader and move better-sqlite3 to deps
- Improve contrast of remote badge in RepoList
- Increase contrast on repo group boxes in workflow list

### Security
- Harden server: SSRF protection, input validation, security headers
- Add auth check to hook-notify endpoint

### Documentation
- Document custom repo workflow definitions in WORKFLOWS.md

### Chores
- Remove session name field from new-session dropdown
- Remove manual refresh button from workflows view
- Add workflow-loader tests covering MD parsing, step handlers, and cleanup

## [0.2.1] - 2026-03-08

### Fixes
- Fix silent errors on workflow trigger/cancel actions
- Fix workflow loader not finding MD definitions when running from dist/

### Chores
- Remove local deploy/ops scripts from repo

## [0.2.0] - 2026-03-08

### Chores
- First open source release
- Bump version to 0.2.0

## [0.1.8] - 2026-03-08

### Chores
- Initial release

## [0.1.7] - 2026-03-08

### Added

- Initial public release
- Multi-session support with WebSocket streaming
- Slash-command skills (`/validate-gemini`, `/validate-gpt`)
- Session auto-naming via Groq (Llama 4 Scout)
- File upload support
- React frontend with TailwindCSS 4
- npm package with `codekin` CLI entry point
