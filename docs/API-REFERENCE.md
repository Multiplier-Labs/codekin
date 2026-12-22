# Codekin REST API Reference

All endpoints are served by the WebSocket server (default port 32352) and proxied through nginx at `/cc`.

## Authentication

All endpoints (except raw webhook receivers) require a Bearer token in the `Authorization` header:

```
Authorization: Bearer <token>
```

The token is set via the `AUTH_TOKEN` environment variable or `--auth-file` CLI argument. Hook endpoints (`/api/hook-decision`, `/api/hook-notify`) also accept session-scoped tokens.

Unauthenticated requests return `401 Unauthorized`.

The execution API (`/api/execution/v1`, off by default) is the exception. It uses its own per-application client tokens and does not accept the admin token. See [Execution API](EXECUTION-API.md).

---

## WebSocket Server Hardening

The WebSocket endpoint at `/cc-ws` enforces several transport-level checks before any application message is processed. These are implemented in `server/ws-origin-check.ts`, `server/ws-rate-limit.ts`, and inline in `server/ws-server.ts`.

### Origin validation (`server/ws-origin-check.ts`)

Every incoming WS handshake is checked against the configured frontend origin to mitigate cross-site WebSocket hijacking.

- **Production** (`NODE_ENV=production`): the request is rejected unless the `Origin` header is present and exactly equal to `CORS_ORIGIN`. Browsers always send `Origin` on WebSocket handshakes, so a missing header in production indicates a non-browser client and is also rejected.
- **Development**: a missing `Origin` is allowed (CLI tools, local scripts), but a present-but-mismatched `Origin` is still rejected.

Rejected handshakes are closed with WebSocket code `4003` ("Origin not allowed").

**Configuration:**

| Env var | Default | Notes |
|---|---|---|
| `CORS_ORIGIN` | `http://localhost:5173` | Production startup logs an error and refuses to default if `CORS_ORIGIN` is unset or contains `localhost`. Set it to the deployed frontend origin (e.g. `https://codekin.example.com`). |

### Per-IP connection rate limit (`server/ws-server.ts`)

Connection establishment is rate-limited per client IP, before authentication, to bound resource use under handshake floods. Limits are currently compile-time constants in `server/ws-server.ts`:

| Constant | Value | Meaning |
|---|---|---|
| `WS_RATE_WINDOW_MS` | `60_000` | Rolling window (1 minute) used for per-IP connection counting. |
| `WS_RATE_MAX_CONNECTIONS` | `30` | Maximum new WebSocket connections per IP per window. |
| `WS_RATE_MAP_MAX_SIZE` | `10_000` | Maximum tracked IPs; further new IPs are rejected to prevent unbounded memory growth. |
| `WS_AUTH_TIMEOUT_MS` | `5_000` | Time an unauthenticated connection is held open waiting for an `auth` message before being closed. |

When `TRUST_PROXY` is enabled, the last entry of the `X-Forwarded-For` header (the one appended by the single trusted proxy) is used as the client IP; otherwise `req.socket.remoteAddress` is used. Connections that exceed the per-IP cap are closed with code `4029` ("Too many connections"); auth-timeouts close with `4001` ("Auth timeout"). Client frames larger than 4 MiB are rejected before parsing — even before auth — and the connection is closed with code `1009` ("Max payload size exceeded").

### Per-connection message rate limit (`server/ws-rate-limit.ts`)

Each authenticated WebSocket connection runs a `createMessageRateLimiter(limit, windowMs)` that increments on **every** observed frame, before JSON parsing. This prevents a flood of malformed frames from bypassing the limit.

Behaviour on overflow:

- The first frame in a window that exceeds `limit` triggers a single `system_message` warning to the client; subsequent dropped frames in the same window are silently discarded.
- Sustained traffic past `2 × limit` causes the server to close the connection with code `4029` ("Message rate limit exceeded").

Defaults are passed at the call site in `server/ws-server.ts`:

| Parameter | Value | Meaning |
|---|---|---|
| `limit` | `60` | Maximum messages per window per connection. |
| `windowMs` | `1000` | Window size in milliseconds (so 60 messages/second). |

These values are not currently env-var configurable; adjust the call to `createMessageRateLimiter(...)` in `ws-server.ts` if you need different thresholds.

---

## Models

Endpoints that accept a `model` field (e.g. session creation via WebSocket, workflow config, orchestrator children) accept the following Claude model identifiers:

| Identifier | Label |
|---|---|
| `claude-opus-5-6` | Opus 5.6 |
| `claude-sonnet-5-6` | Sonnet 5.6 |
| `claude-opus-5-5` | Opus 5.5 |
| `claude-fable-5-2` | Fable 5.2 |
| `claude-fable-5-1` | Fable 5.1 |
| `claude-opus-5` | Opus 5 |
| `claude-sonnet-5` | Sonnet 5 |
| `claude-fable-5` | Fable 5 |
| `claude-opus-4-8` | Opus 4.8 |
| `claude-opus-4-7` | Opus 4.7 |
| `claude-opus-4-6` | Opus 4.6 |
| `claude-sonnet-4-6` | Sonnet 4.6 |
| `claude-haiku-4-5-20251001` | Haiku 4.5 |

When `model` is omitted, the server default is used.

This table is the **static fallback** list (`FALLBACK_MODELS` in `server/anthropic-models.ts`, mirrored by `CLAUDE_MODELS` in `src/types.ts`), used until dynamic discovery completes or when discovery fails. The live set is whatever `GET /api/claude/models` returns, so newly released models can appear without a code change.

### `GET /api/claude/models`

Return the discovered Claude model list. Results are cached, so a cache hit is cheap. Falls back to the static table above when discovery has not completed or has failed.

**Response:** `{ "models": [{ "id": "claude-opus-5-5", "label": "Opus 5.5" }, ...] }`

### `POST /api/claude/models/refresh`

Force model rediscovery, bypassing the cache TTL.

Deliberately `POST`-only and never called automatically: with CLI alias probing this spawns one `claude` process per candidate ID, costing roughly $0.04 per live model. Intended for manual invocation when a newly released model has not appeared yet.

A candidate the installed CLI is too old to run is rejected by the API with a `400` naming the version required. It is dropped from the list (not retried as a transient failure) and the required version is logged as `[model-probe] <id> needs a newer Claude CLI — …`. If a released model is missing, check that log line before anything else: the fix is `claude update`, not a refresh.

**Rate-limited.** A completed refresh starts a 5-minute cooldown; calls during it return `429` with a `Retry-After` header rather than probing again. The cooldown is global, not per-token, because the cost is. Requests arriving while a probe is already in flight are *not* rejected — they await the same probe, so they cost nothing extra.

**Response:** `{ "models": [{ "id": "...", "label": "..." }, ...] }`

**429 response:** `{ "error": "Model refresh is rate-limited; retry in 90s", "retryAfterSeconds": 90 }`

### `GET /api/codex/models`

Return the model list reported by the Codex app-server's `model/list` method. Cached for 10 minutes. Returns an empty `models` array when the Codex CLI is unavailable or not authenticated.

**Response:** `{ "models": [{ "id": "gpt-6-astra", "name": "...", "description": "...", "isDefault": true }, ...] }`

### `GET /api/grok/models`

Return the models the Grok Build CLI reports in its ACP `initialize` response (`grok agent stdio`), each with `id`, `name`, `description`, `isDefault`, and `contextTokens` when known. Cached for 10 minutes. Returns an empty `models` array when the Grok CLI is unavailable or the handshake fails.

### `GET /api/gemini/models`

Return the models Gemini CLI offers, read from the `models` state of an ACP `session/new` (`gemini --acp`), each with `id`, `name`, `description` and `isDefault`. `auto` lets Gemini route between its own models. Cached for 10 minutes. Returns an empty `models` array when Gemini CLI is missing, too old, or can't sign in.

### `GET /api/opencode/models`

Return the models configured on the running OpenCode server, plus the per-provider default model IDs.

**Query params:** `workingDir` (optional, defaults to the user's home directory)

`workingDir` is resolved via `realpath` and then **bounds-checked**: it must equal — or be a descendant of — the user's home directory or the configured `REPOS_ROOT`. This mirrors the boundary enforced by `/api/browse-dirs` and `/api/sessions/create`. A path that cannot be resolved returns `400`; a path outside the allowed roots returns `403`.

**Response:** `{ "models": [{ "id": "...", "name": "...", "providerID": "...", "providerName": "..." }, ...], "defaults": { "<providerID>": "<modelID>" } }`

### `GET /api/opencode/commands`

Return the slash commands, MCP prompts, and skills exposed by the running OpenCode server for the given directory. Backs OpenCode inline slash-command autocomplete.

**Query params:** `workingDir` (optional, defaults to the user's home directory) — resolved and bounds-checked exactly as for `/api/opencode/models`.

**Response:** `{ "commands": [{ "name": "...", "description": "...", "agent": "...", "model": "...", "source": "command" | "mcp" | "skill", "template": "..." }, ...] }`

---

## Auth & Health

### `POST /auth-verify`

Verify whether a token is valid. Does not require auth itself.

**Request body:** `{ "token": "..." }` (or token in Authorization header)
**Response:** `{ "valid": true }` or `{ "valid": false }`

### `GET /api/ping`

Identifies the server. Does not require auth.

Launchers (the desktop app, the CLI) use it to tell a Codekin server that uses a different token apart
from an unrelated program on the port; `/api/health` answers 401 to both. The response holds only the app
name and the package version, and is sent with `Cache-Control: no-store`. Releases up to and including
0.9.9 don't have this route.

**Response:** `{ "app": "codekin", "version": "1.0.0" }`

### `GET /api/health`

Server health check. Requires auth.

**Response:**
```json
{
  "status": "ok",
  "claudeAvailable": true,
  "claudeVersion": "1.0.0",
  "apiKeySet": true,
  "claudeSessions": 2,
  "totalSessions": 5
}
```

---

## Remote access (relay pairing)

All require auth and are local only: the hosted relay's connector never proxies `/api/relay/*`.

### `GET /api/relay/status`

The embedded relay connector's state: `{ paired, managed, state, machineId, relayUrl, detail? }`, where `state` is
one of `disabled`, `unpaired`, `unmanaged`, `connecting`, `connected`, `update_required` (connected, but the relay
refuses traffic until Codekin is updated; `detail` says why), `disconnected`, `replaced`, `auth_failed`, `stopped`.

### `GET /api/relay/pair` · `POST /api/relay/pair` · `DELETE /api/relay/pair`

Pair this machine with a hosted relay through the device-code flow. `POST` takes `{ "relayUrl"?: string }`
(default `https://app.codekin.ai`; must be `https://`) and returns
`{ "state": "pending", relayUrl, verificationUrl, userCode, expiresAt }`. The server polls the relay and writes
`~/.config/codekin/relay.json` (managed) once the code is approved; `GET` then returns
`{ "state": "complete", relayUrl, machineId, ownerLogin }` (or `denied` / `expired` / `failed`). `DELETE` cancels a
pending pairing. Errors: `409 already_paired`, `400 invalid_url`, `502 unreachable` / `rejected`.

### `POST /api/relay/unpair`

Removes the local credential: `{ "removed": boolean }`. The machine stays registered on the relay until it's
removed there (Settings → Machines).

---

## Sessions

### `GET /api/sessions/list`

List all active sessions.

**Response:** `{ "sessions": Session[] }`

### `POST /api/sessions/create`

Create a new session and auto-start Claude.

**Request body:** `{ "name": "...", "workingDir": "/path/to/repo" }`
**Response:** `{ "sessionId": "...", "session": Session }`

### `PATCH /api/sessions/:id/rename`

Rename a session.

**Request body:** `{ "name": "new name" }`
**Response:** `{ "success": true, "name": "new name" }`

### `DELETE /api/sessions/:id`

Delete a session and kill any running Claude process.

**Response:** `{ "success": true }` or `404`

---

## Session Archive

### `GET /api/sessions/archived`

List archived sessions (metadata only).

**Query params:** `workingDir` (optional) — filter by working directory
**Response:** `{ "sessions": ArchivedSession[] }`

### `GET /api/sessions/archived/:id`

Fetch a single archived session with full chat history.

**Response:** `ArchivedSession` or `404`

### `DELETE /api/sessions/archived/:id`

Permanently delete an archived session.

**Response:** `{ "success": true }` or `404`

---

## Settings

### `GET /api/settings/retention`

Get the session retention period.

**Response:** `{ "days": 30 }`

### `PUT /api/settings/retention`

Set the session retention period.

**Request body:** `{ "days": 30 }` (must be >= 1)
**Response:** `{ "days": 30 }`

### `POST /api/sessions/:id/git-init`

Run `git init` in a session's folder. The session keeps running; its `place` becomes `git: true`, and a `sessions_updated` broadcast tells clients.

**Response:** `{ "place": { "kind": "folder", "git": true } }`; `404` unknown session, `409` already a repository, inside one, or an org folder, `403` folder outside the allowed roots, `500` when `git init` fails.

### `POST /api/sessions/:id/attached`

Attach a folder to a running session, beside the folder it runs in. The session's own place, sidebar group and "always allow" rules don't change. The agent is told about the folder in a note prefixed to the next message. Claude gets it as `--add-dir` and Codex as a writable root; both restart between turns and keep the conversation. Grok and OpenCode reach the folder through their approval prompt. Reads in an attached folder are auto-approved like reads in the session's own folder. To attach a repository that isn't cloned yet, clone it first (`POST /api/clone`). For an org, prepare its folder first (`POST /api/orgs/:owner/folder`).

**Request body:** `{ "path": "/home/user/notes" }`. The path must be an existing folder under the home directory or the repositories root. It can't be the session's folder, or inside or around it, or overlap a folder already attached. A session can have at most 10 attached folders.
**Response:** `{ "attached": ["/home/user/notes"] }` (realpaths). `400` invalid path, `404` unknown session. Session info lists them as `attached: [{ "path", "place" }]`.

### `DELETE /api/sessions/:id/attached?path=<path>`

Detach a folder (the `path` as the session lists it). The agent is told to stop using it.

**Response:** `{ "attached": [] }`. `404` unknown session or folder not attached.

### `POST /api/sessions/:id/move`

Move a scratch session's folder into another folder, keeping its name, and continue the session there. This only works between turns. Claude's conversation storage is copied to the new folder's project directory, and Codex resumes its thread with the new working directory. Grok and OpenCode tie a conversation to its folder, so they start a new one in the moved folder. Its first message carries a handoff from the old transcript (Grok), or a summary of the session's recent history (OpenCode, or when no transcript is found). The agent is told about the move before the next message.

**Request body:** `{ "parent": "~/projects" }`. The parent must be an existing folder under the home directory or the repositories root, outside the scratch folders. The target (`<parent>/<folder name>`) must not exist yet.
**Response:** `{ "path": "/home/user/projects/brisk-otter", "place": { … } }`. `400` invalid parent or target already exists. `404` unknown session. `409` not a scratch folder, or a turn is running.

### `POST /api/sessions/:id/publish`

Publish a session's folder to GitHub with the machine's `gh` login. It runs `git init` if needed, commits everything as "Initial commit", then runs `gh repo create <owner>/<name> --private|--public --source . --remote origin --push`. The folder stays where it is. The agent is told about it before the next message.

**Request body:** `{ "owner": "acme-co", "name": "bank-csv", "visibility": "private" }`. `visibility` defaults to `private`.
**Response:** `{ "url": "https://github.com/acme-co/bank-csv", "place": { … } }`. `400` invalid owner or name. `404` unknown session. `409` org folder, inside another repository, or already on GitHub. `500` with git's or gh's message when a step fails (for example, git has no user name and email configured).

### `GET /api/settings/repos-path`

Get the configured repos discovery path (empty string = server default).

**Response:** `{ "path": "/home/user/repos" }`

### `PUT /api/settings/repos-path`

Set the repos discovery path. Empty string resets to server default.

The supplied path is expanded (`~` → home), canonicalized via `realpath`, and then **bounds-checked**: the resolved path must equal — or be a descendant of — the user's home directory or the configured `REPOS_ROOT`. This mirrors the boundary enforced by `/api/browse-dirs` and `/api/sessions/create` and blocks traversal (`../../etc`), absolute paths outside the allowed roots (e.g. `/etc`), and symlinks whose real target escapes the allowed roots.

**Request body:** `{ "path": "/home/user/repos" }`
**Response:** `{ "path": "/home/user/repos" }`, or `400` with `{ "error": "..." }` when:
- `path` is not a string — `"path must be a string"`
- the path does not exist or is not a directory — `"Path does not exist or is not a directory"`
- the path could not be canonicalized — `"Path could not be resolved"`
- the canonicalized path is outside the allowed roots — `"Path is outside allowed directories (must be under home or repos root)"`

### `GET /api/settings/worktree-prefix`

Get the worktree directory prefix.

**Response:** `{ "prefix": "wt" }`

### `PUT /api/settings/worktree-prefix`

Set the worktree directory prefix.

**Request body:** `{ "prefix": "wt" }`
**Response:** `{ "prefix": "wt" }`

### `GET /api/settings/queue-messages`

Get the message queueing setting.

**Response:** `{ "enabled": false }`

### `PUT /api/settings/queue-messages`

Enable or disable message queueing.

**Request body:** `{ "enabled": true }`
**Response:** `{ "enabled": true }`

### `GET /api/settings/agent-name`

Get the orchestrator agent display name.

**Response:** `{ "name": "Agent Joe" }`

### `PUT /api/settings/agent-name`

Set the orchestrator agent display name.

**Request body:** `{ "name": "Agent Joe" }`
**Response:** `{ "name": "Agent Joe" }`

### `GET /api/settings/prefs`

Get the UI preferences blob: theme, new-session defaults (worktree, permission mode,
provider, last model per provider), layout (sidebar, diff panel, repo drawer), starred
docs, recent models and queued drafts. The server stores it verbatim in the `settings`
table (`ui_prefs`) and does not interpret the values.

**Response:** `{ "prefs": { "theme": "dark", "useWorktree": true, ... } }`

### `PUT /api/settings/prefs`

Merge a partial update. Each key replaces the stored value; `null` removes the key.
Keys must be camelCase identifiers, and the stored blob is capped at 256 KB (413 if exceeded).

**Request body:** `{ "patch": { "sidebarWidth": 300, "activeSessionId": null } }`
**Response:** `{ "prefs": { ... } }`

### `GET /api/settings/timezone`

The user's timezone. Routines that don't pin their own zone follow it (see
[ROUTINES-SPEC.md](./ROUTINES-SPEC.md#timezone)). It is stored in the `settings` table
(`user_timezone`).

**Response:** `{ "timeZone": "Europe/Berlin" | null, "effective": "Europe/Berlin", "serverTimeZone": "UTC" }`.
`timeZone` is null until set; `effective` is what routines use (the stored zone, else the server's).

### `PUT /api/settings/timezone`

Store an IANA zone. With `onlyIfUnset: true` a stored zone wins; the web app sends this on
load to fill the setting in from the browser. A change reschedules every routine that follows
the setting.

**Request body:** `{ "timeZone": "Europe/Berlin", "onlyIfUnset": false }`
**Response:** the `GET` shape plus `"changed": boolean`. 400 for a zone the runtime does not know.

---

## Directory Browsing

### `GET /api/browse-dirs`

Browse directories on the server filesystem (for folder picker UI).

**Query params:** `path` (optional) — directory to list; defaults to home directory. Must resolve inside the home directory or `REPOS_ROOT` (`403` otherwise).
**Response:**

```json
{
  "path": "/home/user/projects",
  "dirs": ["notes", "site"],
  "gitDirs": ["site"],
  "git": false,
  "roots": ["/home/user", "/home/user/repos"],
  "home": "/home/user"
}
```

`dirs` lists non-hidden subfolders. `gitDirs` is the subset that are repository roots. `git` says whether `path` is inside a git work tree, its own or an enclosing repository's; then `repoRoot` is that work tree's root (equal to `path` at a repository root). `roots` are the allowed roots, so a picker can explain a refusal before asking.

### `POST /api/scratch`

Create a new, empty scratch folder for a session (`<scratch root>/<adjective-noun>`). The scratch root is the Settings value, else the `SCRATCH_ROOT` env var, else `~/codekin/scratch`, and must sit inside the home directory or `REPOS_ROOT`. Scratch folders are never deleted automatically.

**Response:** `{ "path": "/home/user/codekin/scratch/brisk-otter" }`

### `POST /api/orgs/:owner/folder`

Prepare the folder for an org session, `<repos root>/<owner>`, creating it (and the repositories root) on first use. The repositories root is the `repos_path` setting (`PUT /api/settings/repos-path`), else `REPOS_ROOT`. Clones of that owner's repositories land inside it (`<repos root>/<owner>/<name>`), and a session started there is an **org** session: its `place` is `{ "kind": "org", "git": false, "owner": "<owner>" }`. Any folder directly under the repositories root that is not in a repository is detected as an org. A session created there over WebSocket or `POST /api/sessions/create` gets the org instructions in its first message.

**Response:** `{ "path": "/home/user/repos/acme-co" }`; `400` for an invalid owner name, an owner folder that is a symlink or a file, or one inside a repository.

### `GET /api/settings/scratch-root` / `PUT /api/settings/scratch-root`

Read or set the scratch root. An empty `path` resets it to `SCRATCH_ROOT` or the default. The path may not exist yet, but whatever part exists must resolve inside the allowed roots and must not be a file (`400` otherwise).

**Request body (PUT):** `{ "path": "~/scratch" }`
**Response:** `{ "path": "/home/user/scratch", "effective": "/home/user/scratch" }`

---

## Approvals

### `GET /api/approvals`

Get auto-approval rules for a repo.

**Query params:** `path` (required) — repo working directory
**Response:** `{ "approvals": Approval[] }`

### `DELETE /api/approvals`

Remove one or more approval rules.

**Query params:** `path` (required) — repo working directory
**Request body:** Single: `{ "tool": "...", "command": "...", "pattern": "..." }` or bulk: `{ "items": [...] }`
**Response:** `{ "success": true, "removed": 1 }`

---

## Hook Endpoints

These are called by Claude CLI hooks (PreToolUse / PermissionRequest) running inside session processes. They accept either the master Bearer token or a session-scoped token.

### `POST /api/hook-decision`

PermissionRequest hook callback — route permission decisions through the UI.

**Request body:** `{ "sessionId": "...", "toolName": "Bash", "toolInput": { "command": "..." } }`
**Response:** `{ "allow": true }`

### `POST /api/hook-notify`

Surface hook denial notifications in the UI.

**Request body:** `{ "sessionId": "...", "notificationType": "denial", "message": "...", "toolName": "...", "toolInput": {} }`
**Response:** `{ "ok": true }`

### `POST /api/auth/validate`

Validate a session token.

**Request body:** `{ "sessionId": "..." }`
**Response:** `{ "valid": true }` or `{ "valid": false, "error": "..." }`

---

## File Upload & Repos

### `POST /api/upload`

Upload a file (images, markdown or PDF, max 20MB). Binary types are checked against their magic bytes.

**Content-Type:** `multipart/form-data`
**Form field:** `file`
**Response:** `{ "success": true, "path": "/tmp/uploads/..." }`

### `GET /api/repos`

List available repositories grouped by owner.

**Response:**
```json
{
  "groups": [{ "owner": "user", "repos": [...] }],
  "globalSkills": [...],
  "globalModules": [...],
  "reposPath": "/home/user/repos",
  "ghMissing": false
}
```

### `POST /api/clone`

Clone a GitHub repository.

**Request body:** `{ "owner": "org", "name": "repo" }`
**Response:** `{ "success": true, "path": "/home/user/repos/repo" }`

---

## Documentation Browser

### `GET /api/docs`

List markdown files in a repo.

**Query params:** `repo` (required) — repo path
**Response:** `{ "files": [{ "path": "README.md", "pinned": false }] }`

### `GET /api/docs/file`

Read a single markdown file.

**Query params:** `repo` (required), `file` (required) — file path relative to repo
**Response:** `{ "path": "README.md", "content": "# ..." }` or `404`

---

## Webhooks

### `GET /api/webhooks/events`

List recent webhook events.

**Response:** `{ "events": WebhookEvent[] }`

### `GET /api/webhooks/events/:id`

Get a single webhook event.

**Response:** `{ "event": WebhookEvent }` or `404`

### `GET /api/webhooks/config`

Get webhook configuration.

**Response:** `{ "config": { "enabled": true, "maxConcurrentSessions": 3, "logLinesToInclude": 200 } }`

### `POST /api/webhooks/github`

Raw GitHub webhook receiver. **No Bearer token** — uses HMAC signature verification via `x-hub-signature-256` header.

---

## Workflows

All workflow routes are mounted at the `/api/workflows/` prefix.

### `POST /api/workflows/commit-event`

Notify the workflow engine of a new commit (called by git post-commit hook).

**Request body:** `{ "repoPath": "...", "branch": "main", "commitHash": "abc123", "commitMessage": "...", "author": "..." }`
**Response:** `{ "accepted": true, ... }`

### `GET /api/workflows/kinds`

List available workflow kinds.

**Query params:** `repoPath` (optional) — filter by repo
**Response:** `{ "kinds": WorkflowKind[] }`

### `GET /api/workflows/runs`

List workflow runs.

**Query params:** `kind`, `status` (`queued`, `running`, `succeeded`, `failed`, `canceled`), `limit`, `offset`
**Response:** `{ "runs": Run[] }`

### `GET /api/workflows/runs/:runId`

Get a single workflow run.

**Response:** `{ "run": Run }` or `404`

### `POST /api/workflows/runs`

Trigger a new workflow run.

**Request body:** `{ "kind": "code-review", "input": {} }`
**Response:** `{ "run": Run }`

### `POST /api/workflows/runs/:runId/cancel`

Cancel a running workflow.

**Response:** `{ "success": true }` or `404`

### `GET /api/workflows/schedules`

List all workflow schedules.

**Response:** `{ "schedules": Schedule[] }`

### `PATCH /api/workflows/schedules/:id`

Update a schedule.

**Request body:** `{ "catchUp": "collapse" | "skip", "cronExpression": "...", "input": {}, "enabled": false }` (all fields optional). Schedules are generated from the repo automation config, so the next config change rewrites `cronExpression`, `input` and `enabled`; `catchUp` is kept.
**Response:** `{ "schedule": Schedule }`, `400` with `{ "error": "Invalid cron expression" }` when a provided `cronExpression` fails validation, or `404`.

### `POST /api/workflows/schedules/:id/trigger`

Manually trigger a scheduled workflow.

**Response:** `{ "run": Run }` or `404`

### `GET /api/workflows/config`

Get workflow engine configuration.

**Response:** `{ "config": WorkflowConfig }`

### `POST /api/workflows/config/repos`

Add a repo workflow configuration.

`repoPath` is resolved via `realpath` and must sit under the configured `REPOS_ROOT` — otherwise the request is rejected with `400`.

**Request body:** `{ "id": "...", "name": "...", "repoPath": "...", "cronExpression": "...", "enabled": true, "customPrompt": "...", "kind": "...", "model": "claude-opus-4-8" }` (see [Models](#models) for accepted identifiers)
**Response:** `{ "config": WorkflowConfig, "webhookSetup"?: WebhookSetupResult }`, or `400` with `{ "error": "..." }` when required fields are missing, `provider` is invalid, or `repoPath` is not an existing directory under the configured repos root.

### `PATCH /api/workflows/config/repos/:id`

Update a repo workflow configuration.

**Request body:** Partial `ReviewRepoConfig`. When `repoPath` is supplied, it must resolve to a directory under `REPOS_ROOT`.
**Response:** `{ "config": WorkflowConfig }`, `400` with `{ "error": "Invalid repoPath: ..." }` for an out-of-root `repoPath`, or `404`.

### `DELETE /api/workflows/config/repos/:id`

Remove a repo workflow configuration.

**Response:** `{ "config": WorkflowConfig }`

---

## Routines

Recurring agent tasks outside a repo: a prompt on a schedule, optionally followed by delayed
follow-up steps (see [ROUTINES-SPEC.md](./ROUTINES-SPEC.md)). Mounted at `/api/routines/`;
user token only (not Joe's). Errors: 400 validation (with the reason), 404 unknown id, 409 a
state conflict (already running, step not waiting) or a stale `expectedRevision` (with
`currentRevision`).

| Endpoint | Purpose |
| --- | --- |
| `GET /api/routines` | `{ routines }`, each with `timeZone` (effective) and `followsUserTimeZone` |
| `POST /api/routines` | Create from a routine definition (below); 201 `{ routine }` |
| `GET /api/routines/:id` | `{ routine }` |
| `PATCH /api/routines/:id` | `{ patch, expectedRevision? }`: partial definition, merged and revalidated; a new revision |
| `DELETE /api/routines/:id` | Hide the routine and cancel its waiting follow-ups; runs, revisions and its folder are kept |
| `GET /api/routines/:id/revisions` | Every definition it has had, newest first |
| `POST /api/routines/:id/trigger` | Run now (disabled routines too); 201 `{ run }` |
| `GET /api/routines/:id/runs?limit=` | `{ runs }`, newest first, each with its steps |
| `GET /api/routines/runs/:runId` | `{ run }` |
| `POST /api/routines/runs/:runId/steps/:stepId/run-now` | Start a waiting step now |
| `POST /api/routines/runs/:runId/steps/:stepId/skip` | Skip a waiting step; the run ends |
| `POST /api/routines/runs/:runId/cancel` | Stop a running step's agent and cancel the rest |

A routine definition (only `name`, `schedule.cron` and `steps` are required):

```json
{
  "name": "Weekly team survey",
  "enabled": true,
  "schedule": { "cron": "0 9 * * 1", "timezone": null },
  "catchUp": "collapse",
  "maxLateMinutes": 720,
  "harness": "claude",
  "model": "claude-opus-5-5",
  "steps": [
    { "id": "main", "prompt": "Pick two open async items and prepare a survey post for the team channel." },
    { "id": "follow-up", "after": "1d", "at": "09:00", "prompt": "Read the replies, summarise the decisions and record them." }
  ],
  "toolPolicy": { "allow": ["mcp__notes__*", "mcp__chat__get_conversation"] },
  "stepTimeoutMinutes": 30
}
```

Live updates ride the `workflow_event` WS message with `engine: "routine"`, `kind` set to the
routine id and `eventType` one of `routine_changed`, `run_started`, `step_started`,
`step_needs_you`, `step_resumed`, `step_succeeded`, `step_failed`, `step_skipped`,
`run_finished`, `fire_held`.

## Loops

Loops 2.0 — durable, event-sourced outcome loops (see [LOOPS.md](./LOOPS.md)
and [LOOPS-REWRITE-SPEC.md](./LOOPS-REWRITE-SPEC.md)). All routes are mounted
at the `/api/loops/` prefix and require the master Bearer token.

### `GET /api/loops/recipes`

List recipes visible to a repo (built-ins plus `{repo}/.codekin/loops/*.md`
overrides). Query: `repoPath` (optional).

**Response:** `{ "recipes": LoopRecipeInfo[] }`

### `GET /api/loops/branches?repoPath=<path>`

Local branches of a cloned repo plus the detected default — the wizard's
base-branch picker.

**Response:** `{ "branches": string[], "defaultBranch": string | null }`

### `POST /api/loops/recipes/validate`

Validate recipe markdown without saving it.

**Request:** `{ "content": string }`
**Response:** `{ "valid": true, "recipe": LoopRecipe }` or `{ "valid": false, "error": string }`

### `POST /api/loops/runs/preflight`

Resolve the exact effective run configuration (frozen recipe, resolved
provider, default branch, outcome) without starting anything.

**Request:** `{ "recipeId": string, "repo": string, "branch"?: string, "baseBranch"?: string, "goal"?: string, "overrides"?: { mode?, planRequired?, budgets?: { turns?, costUsd?, wallTimeMinutes?, noProgressAttempts? } } }`

Overrides are applied to the recipe before it freezes — the run records the
modified recipe under a recomputed content hash.

**Response:** `{ "effective": { recipe, repo, branch, baseBranch, goal, provider, model } }`

### `POST /api/loops/runs`

Start a run. `branch` defaults to `loop/<recipeId>-<timestamp>`; `goal`
defaults to the recipe's outcome prompt.

**Request:** same shape as preflight.
**Response:** `{ "run": LoopRun }`

### `GET /api/loops/runs`

List runs. Query: `state`, `repo`, `active=1`, `limit`.

**Response:** `{ "runs": LoopRun[] }`

### `GET /api/loops/runs/:id`

One run plus its stages, evaluations, the completion scorecard (every
criterion in the frozen recipe with its latest status and evidence),
interventions, artifact metadata, and the current event-sequence cursor.

**Response:** `{ "run": LoopRunDetail }`

### `GET /api/loops/runs/:id/events?after=<sequence>`

The append-only event log — the source of truth clients reconcile against
after a WS reconnect. Events carry `{ runId, sequence, type, at, actor,
stageId?, attemptId?, payload }`.

**Response:** `{ "events": LoopEvent[], "lastSequence": number }`

### `GET /api/loops/runs/:id/artifacts/:artifactId`

An artifact body (evaluator output, review text) as `text/plain`, with
`X-Artifact-Kind` / `X-Artifact-Label` headers.

### `POST /api/loops/runs/:id/pause` · `/resume` · `/cancel`

Pause after the current safe boundary / resume a paused run in its surviving
worktree / stop now (worktree kept). `409` when the run is not in an eligible
state.

### `POST /api/loops/runs/:id/steer`

Queue an operator instruction, delivered to the maker at the next safe
boundary. With `revisePlan`, the maker is asked to revise its plan first.

**Request:** `{ "instruction": string, "revisePlan"?: boolean }`

### `POST /api/loops/runs/:id/fork`

Fork a run into a new one starting from its current worktree state
(uncommitted work included). `409` when no recoverable worktree exists.

**Response:** `{ "run": LoopRun }`

### `GET /api/loops/lessons?recipeId=&status=`

Reflection suggestions (`suggested` / `approved` / `rejected`).

### `POST /api/loops/lessons/:lessonId/approve` · `/reject`

Resolve a suggested lesson; approved lessons join future runs' prompts.

### `GET /api/loops/recipes/:id/stats`

Run outcomes grouped by frozen recipe content hash — A/B comparison across
recipe versions.

**Response:** `{ "recipeId": string, "versions": [{ recipeHash, runs, succeeded, failed, canceled, avgTurns, avgCostUsd, firstRunAt, lastRunAt }] }`

### `POST /api/loops/runs/:id/interventions/:interventionId/resolve`

Resolve a pending intervention. `choice` must be one of the intervention's
offered options; `note` becomes guidance to the maker where applicable.

**Request:** `{ "choice": string, "note"?: string }`

---

## Orchestrator (Agent Joe)

Harness selection: `GET /api/orchestrator/status` includes `provider` (`claude`, `codex`, `opencode`, or `null` when not yet selected). `POST /api/orchestrator/start` accepts `{ "provider": "codex" }` to save a choice before starting; an omitted provider reuses the saved choice, or returns 409 if none exists. Invalid providers return 400. Joe runs on Claude Code, Codex or OpenCode; `grok` is rejected until Grok Build is verified for unattended use. Users pick the harness in the Tasks view's first-run setup and can switch it later in Joe's activity log (`/joe`).

`POST /api/orchestrator/children` and the `spawn_child` MCP tool accept optional `provider` and `model` overrides. Without a provider override, the child uses its parent's harness, then Joe's saved choice if the parent is not loaded. It inherits the parent's model only when the harness matches; otherwise it uses the selected harness's default. Spawning without any harness choice is rejected. The resolved provider/model are included in the child request and persisted run spec.


All orchestrator routes are mounted at the `/api/orchestrator/` prefix.

### Status & Lifecycle

#### `GET /api/orchestrator/status`

Get orchestrator session status and summary stats.

**Response:** `{ "status": "active" | "idle" | "restarting", "sessionId": "...", ... }`

#### `POST /api/orchestrator/start`

Ensure the orchestrator session is running. Starts it if not already active.

**Response:** `{ "sessionId": "...", "status": "active" }`

### Reports

#### `GET /api/orchestrator/reports`

List audit reports, newest first. Without `repo`, reports are listed across every managed repo: the orchestrator's repo memory, the configured workflow repos, and the repos of its child sessions. Every subdirectory of `.codekin/reports/` is a category (e.g. `incidents`, `product`).

When `repo` is supplied, it is resolved via `realpath` and must sit under the configured `REPOS_ROOT`; otherwise the request is rejected with `400`.

**Query params:** `repo` (optional, path under `REPOS_ROOT`), `since` (optional, YYYY-MM-DD; keeps reports dated on or after that day)
**Response:** `{ "reports": ReportMeta[] }`, or `400` with `{ "error": "..." }` when `repo` is not under the configured repos root or `since` is not a YYYY-MM-DD date.

#### `GET /api/orchestrator/reports/read`

Read the contents of a specific report file. The resolved path must sit under `REPOS_ROOT` and contain `/.codekin/reports/`, or under the Codekin data directory's `reports/` subfolder — otherwise the request returns `404`.

**Query params:** `path` (required) — absolute report file path
**Response:** `{ "report": ReportContent }` where `ReportContent` includes `filePath`, `category`, `date`, `repoPath`, `size`, `mtime`, and `content`. `400` when `path` is missing; `404` when the resolved path is outside the allowed roots or the file cannot be read.

### Child Sessions

#### `GET /api/orchestrator/children`

List child sessions spawned by the orchestrator. The list covers running children and ones that finished in the last hour. It also includes children interrupted by a server restart, which come back as `failed` with `"error": "interrupted by server restart"`.

`status` is one of `starting`, `running`, `blocked`, or a terminal value: `completed`, `unverified`, `failed`, `timed_out`, `canceled`. A child is `completed` only when `verification.state` is `verified` (an open or merged PR, or the pushed remote branch, points at the worktree's HEAD) or `not_applicable` (`commit-only`). If the PR or push is missing or cannot be checked, the child ends `unverified`. Stopping, archiving or deleting the session cancels the child immediately and frees its slot.

**Response:** `{ "children": ChildSession[] }`. Each child includes `verification: { state, commit, prUrl, detail, checkedAt } | null`.

#### `POST /api/orchestrator/children`

Spawn a new child session for a task. `repo` is resolved via `realpath` and must sit under `REPOS_ROOT`. `branchName` must match `^[a-zA-Z0-9][a-zA-Z0-9/_.-]*$`.

Because each spawn allocates a real Claude subprocess, this endpoint is additionally **rate-limited per client IP**: at most **20 spawn requests per 5-minute sliding window per IP**. The limiter is keyed on `req.ip` (which honours `X-Forwarded-For` when the server is configured with `TRUST_PROXY`) and runs *before* auth, so even unauthenticated floods are capped. It is applied on top of the global 300-requests-per-minute API limiter.

**Request body:** `{ "repo": "...", "task": "...", "branchName": "...", "useWorktree"?: boolean, "completionPolicy"?: "pr" | "merge" | "commit-only", "provider"?: "claude" | "codex" | "opencode", "model"?: "claude-opus-4-8", "allowedTools"?: string[], "timeoutMs"?: number }` (see [Models](#models) for accepted `model` identifiers). `merge` pushes the branch; it does not merge a PR. `timeoutMs` is the working-time budget (60000–14400000, default 30 minutes; time blocked on prompts does not count). `deployAfter: true` is rejected with `400`: children never deploy.
**Response:** `{ "child": ChildSession }`, `400` with `{ "error": "..." }` when required fields are missing, `branchName` / `allowedTools` fail validation, or `repo` is not an existing directory under the configured repos root, `429` with `{ "error": "Too Many Requests", "retryAfter": 300 }` when the per-IP spawn cap is exceeded (`retryAfter` is in seconds), or `503` when the child session cannot be spawned.

#### `GET /api/orchestrator/children/:id`

Get details for a specific child session. Children no longer in the live list are rebuilt from the run store as read-only history.

**Response:** `{ "child": ChildSession }` or `404`

#### Child control

These endpoints act only on children the orchestrator spawned. For any other session they return `404`. A request that doesn't fit the child's current state returns `409` with an explanation.

| Endpoint | Body | Effect |
| --- | --- | --- |
| `POST /api/orchestrator/children/:id/input` | `{ "text": "..." }` | Sends a follow-up instruction to an active child. `409` if the child is finished (use resume) or waiting on a prompt (answer it first). |
| `POST /api/orchestrator/children/:id/stop` | — | Stops an active child. It becomes `canceled`, and its worktree, branch and transcript are kept. |
| `POST /api/orchestrator/children/:id/resume` | `{ "instructions"?: "..." }` | Starts another supervised attempt on a finished child's session: same branch and worktree, a fresh working-time budget, and completion re-verified. `attempt` increments. Counts toward the 5-child limit. `409` if the session was deleted or its worktree removed. |
| `POST /api/orchestrator/children/:id/close` | `{ "mode"?: "archive" \| "delete", "cancel"?: boolean }` | `archive` (default) stops the child and keeps session, transcript, worktree and branch; it can be resumed. `delete` removes the session: a clean worktree is removed, and one with uncommitted or untracked files is kept. Branches are never deleted. Active children are refused unless `cancel: true`. |

**Close response:** `{ "child", "action": "archived" | "deleted", "worktree": { "path", "outcome": "kept" | "removal_started" | "none", "modified": string[], "untracked": string[] }, "branch" }`

### Tasks

Agent Joe's durable per-repo task list (design: [JOE-TASKS-SPEC.md](JOE-TASKS-SPEC.md)). Task status is `todo`, `in_progress`, `needs_decision`, `in_review`, `done` or `dismissed`. It follows the linked child automatically: running → `in_progress`, verified → `in_review`, unverified/failed/timed out → `needs_decision` (Retry / Dismiss), canceled → `todo`. Mutations push a `workflow_event` with `engine: "agent"` and `kind: "task"`.

Each task in a response also carries an `execution` substate: `running` while an attempt is active, `queued` after a start request or an answer until the attempt actually runs, otherwise `idle`. Tasks created from a repo session record `originSessionId` / `originRequestId`, and `GET /api/orchestrator/tasks?session=<id>` lists them. Tasks created under a maintenance responsibility carry `responsibilityId`; they need an enabled plan, respect the responsibility's task limit, cannot be created under a `notify` policy, and under `propose` only the user can start them.

Both the user and Joe can call these routes. Consent actions (`answer`, `start`, `accept`, `request-changes`) return `403` for Joe's session token.

| Method | Path | Body / query | Effect |
| --- | --- | --- | --- |
| GET | `/api/orchestrator/tasks` | `?repo=&status=` | `{ tasks: Task[], counts: Record<status, number> }`, newest update first |
| GET | `/api/orchestrator/tasks/:id` | — | `{ task, events: [{ actor, summary, createdAt }] }` |
| POST | `/api/orchestrator/tasks` | `{ repo, tasks: [{ title, detail?, acceptance?, priority? }], acceptance?, completionPolicy?, source?, sourceRef?, originSessionId?, responsibilityId?, delegate? }` | Creates 1–20 tasks in one repo. `delegate: true` notifies Joe to start them |
| PATCH | `/api/orchestrator/tasks/:id` | `{ title?, detail?, acceptance?, priority?, completionPolicy?, status?: "todo" \| "done" \| "dismissed", note? }` | Edits, reopens, completes or dismisses |
| POST | `/api/orchestrator/tasks/:id/decision` | `{ question, recommendation?, options?: string[] }` | Opens a decision → `needs_decision` |
| POST | `/api/orchestrator/tasks/:id/answer` | `{ answer }` | User answers → Joe is notified (`Dismiss` on a failed attempt dismisses the task) |
| POST | `/api/orchestrator/tasks/:id/start` | — | Asks Joe to start a `todo` task (or resume its stopped attempt) |
| POST | `/api/orchestrator/tasks/:id/accept` | — | `in_review` → `done` |
| POST | `/api/orchestrator/tasks/:id/request-changes` | `{ note }` | `in_review` → `in_progress`, and Joe is asked to resume the child |

`POST /api/orchestrator/children` also accepts `taskId`. The task must be open and in the same repo, and its `completionPolicy` is used when none is given.

### Joe in Repo Sessions

The user addresses Joe from a repo session with a leading `@Joe` or the composer's **Ask Joe** action (the WebSocket `ask_joe` message, or the REST route below). The request is recorded in the session transcript and reaches Joe as a durable Session Request carrying the repo, branch, request id, recent conversation and linked tasks. Joe's exchanges never go to the session's coding agent. Milestones on tasks started from a session (accepted, decision needed, blocked, ready for review) are posted back into that session as task cards.

Each session has a revisioned **controller**, `user` (default) or `joe`. While Joe controls a session, ordinary user messages are paused (`@Joe` still works). Taking back control bumps the revision, so instructions Joe queued under an older revision are refused.

| Method | Path | Who | Body | Effect |
| --- | --- | --- | --- | --- |
| POST | `/api/orchestrator/sessions/:id/ask-joe` | user | `{ text }` | Sends a Session Request to Joe |
| POST | `/api/orchestrator/sessions/:id/joe-reply` | Joe | `{ text, requestId?, taskId? }` | Posts Joe's reply into the session, attributed to Joe |
| GET | `/api/orchestrator/sessions/:id/context` | both | `?limit=` | The session's repo, branch and recent conversation |
| GET | `/api/orchestrator/sessions/:id/controller` | both | — | `{ controller: { owner, revision, taskId?, since } }` |
| POST | `/api/orchestrator/sessions/:id/handover` | both | `{ requestId?, taskId? }` | Hands the session to Joe. Joe may only take over with the `requestId` of an explicit `@Joe` request in that session |
| POST | `/api/orchestrator/sessions/:id/take-back` | user | — | Returns control to the user and bumps the revision |
| POST | `/api/orchestrator/sessions/:id/instruct` | Joe | `{ text, controllerRevision }` | Sends an instruction as controller; refused when the revision is stale |

Routes marked for one actor return `403` for the other.

### Repo Automations

Typed management of repo workflow automations, used by Joe's automation MCP tools (`list_workflows`, `create_repo_automation`, …) and backed by the same service as the Automations UI. Mounted at `/api/orchestrator/automations`; reachable with the user's token or Joe's scoped token.

Every change bumps the automation's `revision`. Updates and removals with a stale `expectedRevision` return `409` instead of overwriting. Joe's mutations must include an `idempotencyKey` (a retry applies once), a `reason`, and, for updates and removals, the `expectedRevision` it read. Every change is recorded with actor, reason, before/after, authorization and the originating session or task. Change fields accepted on mutations: `reason`, `authorization`, `originSessionId`, `taskId`, `idempotencyKey`, `expectedRevision`.

| Method | Path | Body / query | Effect |
| --- | --- | --- | --- |
| GET | `/api/orchestrator/automations/workflows` | `?repo=` | Effective workflow definitions: source (built-in, repo override, repo-only), file and content hash |
| GET | `/api/orchestrator/automations/workflows/:kind` | `?repo=` | One definition, including its prompt |
| POST | `/api/orchestrator/automations/workflows/validate` | `{ content }` or `{ repo, kind }` | Validates proposed content, or the file currently in the repo. `active` is true only when runs would load that definition now |
| GET | `/api/orchestrator/automations` | `?repo=` | `{ automations }` |
| POST | `/api/orchestrator/automations` | `{ repo, kind, cronExpression, name?, enabled?, customPrompt?, model?, provider?, …change fields }` | Creates an automation. Joe's duplicates are rejected |
| GET | `/api/orchestrator/automations/:id` | — | `{ automation }` |
| GET | `/api/orchestrator/automations/:id/health` | — | `healthy`, `starting` (no evidence yet), `held` (an activity hold is withholding coverage), `degraded` (overdue or failing), `unavailable` (scheduler stale, schedule or hook missing) or `disabled` |
| GET | `/api/orchestrator/automations/:id/history` | `?limit=` | Trigger history: why the automation ran, was held, or did not run |
| PATCH | `/api/orchestrator/automations/:id` | `{ name?, kind?, cronExpression?, enabled?, customPrompt?, model?, provider?, …change fields }` | Updates configuration; schedules and commit hooks are re-synced. The response lists maintenance responsibilities affected by disabling it |
| POST | `/api/orchestrator/automations/:id/remove` | change fields | Removes future execution. Past runs are kept, and affected responsibilities are returned |
| POST | `/api/orchestrator/automations/:id/trigger` | — | Runs the automation now; returns `{ run, link }` |
| POST | `/api/orchestrator/automations/runs` | `{ kind, input? }` | Runs a workflow kind ad hoc (`trigger_workflow`) |
| GET | `/api/orchestrator/automations/changes` | `?repo=&automationId=&limit=` | Configuration change history |

`provider` accepts `claude`, `codex` or `opencode`. Runs record the definition source and hash they used.

### Maintenance

Explicit per-repo maintenance plans (design: [JOE-REPO-COLLABORATION-MAINTENANCE-SPEC.md](JOE-REPO-COLLABORATION-MAINTENANCE-SPEC.md)). A repo is maintained only after the user enables its plan; nothing is inferred from sessions, tasks, memory or existing automations. Each **responsibility** links to existing repo automations that provide its checks, and has a `scope`, a response `policy` (`notify`, `propose`, `investigate` or `implement`), `maxActiveTasks`, and `requiredDecision` (changes that always need a decision).

Plan state is `off`, `enabled` or `paused`. Health is derived from the linked automations' health, and missing, stale, held, disabled or failing checks never count as healthy. The plan label is one of *Joe maintaining*, *Maintenance starting*, *Maintenance needs attention*, *Maintenance paused* or *Not maintained*.

Mounted at `/api/orchestrator/maintenance`; reachable with the user's token or Joe's scoped token. Joe can propose responsibilities, remove its own proposals, pause, and record activity; only the user can enable, resume, turn off, or change accepted responsibilities (`403` otherwise). State changes accept `expectedRevision` and return `409` when it is stale.

| Method | Path | Body / query | Effect |
| --- | --- | --- | --- |
| GET | `/api/orchestrator/maintenance` | — | `{ repos }`: every repo with a plan, with state, health label and counts |
| GET | `/api/orchestrator/maintenance/plan` | `?repo=&limit=` | `{ plan, activity }`: responsibilities with their checks, and recent activity |
| POST | `/api/orchestrator/maintenance/enable` | `{ repo, expectedRevision?, adoptAutomationIds? }` | Enables the plan. Adopted automations are paused and resumed with the plan |
| POST | `/api/orchestrator/maintenance/pause` | `{ repo, expectedRevision? }` | Stops new governed checks and dispatch; running work continues |
| POST | `/api/orchestrator/maintenance/resume` | `{ repo, expectedRevision? }` | Resumes; adopted automations keep their own `enabled` settings |
| POST | `/api/orchestrator/maintenance/off` | `{ repo, expectedRevision? }` | Turns maintenance off; history is kept |
| POST | `/api/orchestrator/maintenance/responsibilities` | `{ repo, name, scope?, automationIds, policy, maxActiveTasks?, requiredDecision?, enabled? }` | Adds a responsibility (a proposal when Joe calls it) |
| PATCH | `/api/orchestrator/maintenance/responsibilities/:id` | any responsibility field | Updates a responsibility |
| POST | `/api/orchestrator/maintenance/responsibilities/:id/remove` | — | Removes a responsibility |
| POST | `/api/orchestrator/maintenance/release` | `{ automationId }` | Hands an adopted automation back to independent management ("Run independently") |
| POST | `/api/orchestrator/maintenance/activity` | `{ repo, kind: "finding" \| "check_ok" \| "action", summary, responsibilityId?, ref? }` | Joe records a triage outcome or action |

Pause and off act as a dispatch gate for adopted automations only; the automations' own `enabled` settings are never rewritten, and independent automations are unaffected. Each finished run of a linked automation is recorded once (by run id) as *Check completed*, *No changes* or *Check failed*, and Joe receives a Maintenance Check notification with the report, the policy and the limits.

### Session Management

#### `GET /api/orchestrator/sessions`

List all sessions visible to the orchestrator.

**Query params:** `view=summary` (optional) returns one compact row per session: `{ id, name, source, state: "working" | "idle" | "waiting_on_prompt" | "stopped" | "archived", pendingPrompts, provider, repo, branch, worktreePath, lastActivity, child: { status, attempt, verification } | null }`. Filter with `source=<source>` and `active=true` (excludes archived sessions).
**Response:** `{ "sessions": Session[] }`, or the summary rows.

#### `GET /api/orchestrator/sessions/pending-prompts`

Get sessions that have pending approval prompts.

**Response:** `{ "sessions": [{ "sessionId": "...", "prompts": Prompt[] }] }`

#### `POST /api/orchestrator/sessions/:id/respond`

Respond to a pending prompt in a session.

**Request body:** `{ "requestId"?: "...", "value": "..." | string[] }` — pass one answer per question for multi-question prompts.
**Response:** `{ "ok": true }`, `400` when `value` is missing, `404` when the session does not exist, or `409` when there is no pending prompt to respond to.

#### `DELETE /api/orchestrator/sessions/cleanup`

Delete **finished** automated sessions (sources: `workflow`, `webhook`, `stepflow`, `agent`). Sessions that are mid-turn, waiting on a prompt, or supervised as an active child are skipped and never stopped. Worktrees with uncommitted or untracked files are kept, and branches are always kept.

**Query params:** `dryRun=true` (optional): preview the selection without deleting anything.
**Response:** `{ "dryRun": boolean, "deleted": [{ "id", "name" }], "skipped": [{ "id", "name", "reason" }] }`

#### `DELETE /api/orchestrator/sessions/:id`

Delete a specific orchestrator-managed session.

**Response:** `{ "deleted": true }` or `404`

### Memory

#### `GET /api/orchestrator/memory`

Query the orchestrator's SQLite memory store (supports full-text search).

**Query params:** `q` (optional — FTS query), `type` (optional), `scope` (optional), `limit` (optional)
**Response:** `{ "items": MemoryItem[] }`

#### `POST /api/orchestrator/memory`

Create or update a memory item.

**Request body:** `{ "memory_type": "...", "title": "...", "content": "...", "scope": "...", "tags": [...] }`
**Response:** `{ "item": MemoryItem }`

#### `DELETE /api/orchestrator/memory/:id`

Delete a memory item.

**Response:** `{ "success": true }` or `404`

### Trust System

#### `GET /api/orchestrator/trust`

List all trust records.

**Response:** `{ "records": TrustRecord[] }`

#### `GET /api/orchestrator/trust/level`

Compute trust level for a specific action signature.

**Query params:** `action`, `category`, `severity`, `repo` (optional)
**Response:** `{ "level": "ask" | "notify_do" | "silent", "approvalCount": number }`

#### `POST /api/orchestrator/trust/approve`

Record a user approval for an action.

**Request body:** `{ "action": "...", "category": "...", "severity": "...", "repo": "..." }`
**Response:** `{ "record": TrustRecord }`

#### `POST /api/orchestrator/trust/reject`

Record a user rejection for an action (resets trust to ASK).

**Request body:** `{ "action": "...", "category": "...", "severity": "...", "repo": "..." }`
**Response:** `{ "record": TrustRecord }`

#### `POST /api/orchestrator/trust/pin`

Pin an action to a specific trust level (user override).

**Request body:** `{ "action": "...", "category": "...", "level": "ask" | "notify_do" | "silent" }`
**Response:** `{ "record": TrustRecord }`

#### `POST /api/orchestrator/trust/reset`

Reset all learned trust records back to ASK.

**Response:** `{ "success": true, "cleared": number }`

### Dashboard

#### `GET /api/orchestrator/dashboard`

Get summary statistics for the orchestrator dashboard.

**Response:**
```json
{
  "stats": {
    "managedRepos": 5,
    "pendingNotifications": 3,
    "activeChildren": 2,
    "totalChildren": 8,
    "trustRecords": 12,
    "autoApproved": 6,
    "memoryItems": 42
  }
}
```
