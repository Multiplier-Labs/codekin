# Product analytics

**Scope:** the hosted web app only: a relay (`server/relay`) and the app it serves (`npm run build:hosted`). This page is the tracking plan: every event that can be sent, when, and with what. The list in the code is `server/relay/analytics-events.ts`; a test fails if the two differ.

**Related:** [RELAY-HARDENING.md §2](RELAY-HARDENING.md#2-error-reporting) (error reporting, built the same way), [SELF-HOSTED-RELAY.md](SELF-HOSTED-RELAY.md), [OPERATIONS.md](OPERATIONS.md#hosted-relay).

---

## 1. Off unless configured

- **Optional.** Analytics is on only when the relay has both `RELAY_ANALYTICS_URL` and `RELAY_ANALYTICS_KEY`. Without them the relay makes no request, the web app sends nothing, and nothing is logged about it. Neither value is in the source or in a build: one build serves every relay.
- **The local app sends nothing, ever.** The local server (`codekin` from npm, `server/ws-server.ts`) and the desktop app have no analytics code path and no setting for one. The interface code they share with the hosted app calls `track()`, which does nothing unless the hosted shell has installed a sink (`src/lib/analytics.ts`, `src/hosted/analytics.ts`), and it installs one only when its relay says analytics is configured.
- **The desktop app as a window onto a relay.** When the desktop app opens a relay as a location, the page in that window is that relay's hosted web app. It behaves like the same page in a browser, and its events carry `surface: desktop`.
- **Never in the way.** No request waits for analytics, and no failure in it reaches a user. An outage of the analytics service costs events, not requests.

| Variable | Meaning |
|---|---|
| `RELAY_ANALYTICS_URL` | Base URL of a Trailmeter instance, e.g. `https://analytics.example.com`. Events go to `POST <url>/api/v1/batch`. |
| `RELAY_ANALYTICS_KEY` | A server key of that instance. It is a secret: it stays in the relay's environment, and is never sent to a browser or written to a log. |

Set both in the relay's env file and restart the relay. To turn analytics off, remove either one.

## 2. How an event travels

```
page ──POST /api/telemetry/events──▶ its own relay ──POST /api/v1/batch──▶ the configured instance
        (same origin, session cookie)                (server key)
```

- **The browser never contacts the analytics service.** There is no third-party script and no request to another origin. The Content-Security-Policy is unchanged (`script-src 'self'; connect-src 'self'`, [RELAY-HARDENING.md §3](RELAY-HARDENING.md#3-browser-security-headers)).
- **The visitor's IP address and user agent are not forwarded.** The relay builds each outgoing event itself, with no SDK, from three things: a name from the list below, the relay's own id for the user, and the listed properties. Request headers, cookies and bodies cannot ride along.
- **Two senders.** The relay records *facts* itself, after they happened (a sign-in, a pairing). The page reports *interface events* that the relay cannot see or that only the interface can describe (a screen, a choice in the composer).
- **The relay checks what the page sends** (`POST /api/telemetry/events`):
  - it needs a fully signed-in session (401 otherwise), and the origin guard makes it same-origin only;
  - it reads at most 20 events from a body of at most 8 KB, 30 requests at once and one a second per user after that;
  - it forwards only names from the page's list, and for each only the listed properties whose values are on the list. Anything else is dropped without an error;
  - the person is the session's user, whatever the body says;
  - when analytics is off it accepts the request and drops it. The page does not call it then: `GET /api/me` carries `analytics: true` only for a signed-in user of a relay with analytics configured, and says nothing about where events go.
- **Delivery.** The relay queues events in memory (1,000 at most; beyond that new ones are dropped), sends a batch every 5 seconds or at 50 events, and retries a batch that failed with a 429, a 5xx or a network error up to three times with the same event ids, so nothing is stored twice. Any other refusal drops the batch and logs one line, without the key, the URL or the response. At shutdown the queue gets one second to leave.

## 3. Identity

- An event's person is the relay's internal user id, a random UUID made when the account is created. It is never the GitHub id, login, name, email or avatar.
- No person properties are set.
- `pairing_started` from the connector's device-code flow happens before anyone has approved the machine; it is sent with no person.
- Nothing is stored in the browser for analytics: no cookie, no local storage, no device id. Signed out, the page sends nothing.

## 4. Events

Every event also carries `surface` (`web`; `desktop` in the desktop app's window onto a relay; `cli` when the request came from the connector on a machine) and `app_version` (the relay's Codekin version).

### Recorded by the relay

| Event | Sender | When | Properties |
|---|---|---|---|
| `user_signed_up` | relay | A GitHub sign-in created the account. | `invited`: boolean (admitted by an invitation rather than the allowlist) |
| `user_logged_in` | relay | A sign-in is complete: at once for a passkey, a device link, the desktop app's handoff or a GitHub sign-in with nothing more to do; otherwise when the second factor is given or enrolled. Not for a disabled account. | `method`: `github`, `passkey`, `device_link`, `desktop` |
| `user_logged_out` | relay | The user signed out. | `scope`: `session` (this session), `all` (everywhere) |
| `pairing_started` | relay | A pairing was created: the connector asked for a device code, or a signed-in user's page made an install command. | `flow`: `device_code`, `install_command` |
| `pairing_completed` | relay | A machine claimed its credential, which happens once per pairing. The person is the machine's owner. | none |
| `machine_removed` | relay | A paired machine was removed. Not when an unused install command is replaced. | `by`: `owner`, `workspace_admin` |
| `invitation_accepted` | relay | A sign-in joined a workspace through an invitation. Not when the person was already a member. | `role`: `owner`, `admin`, `member`, `viewer` |
| `workspace_created` | relay | A workspace was created. | none |

### Reported by the page

| Event | Sender | When | Properties |
|---|---|---|---|
| `screen_viewed` | page | The app shows another screen, while a machine is connected. | `route`: the route template, one of `/`, `/s/:id`, `/new`, `/tasks`, `/automations`, `/joe`, `/maintenance/:repo`, `/settings`, `/settings/<section>` with a section from `settings_changed` |
| `session_created` | page | The machine confirmed a session this page asked for. | `agent`: `claude`, `opencode`, `codex`, `grok`, `gemini`; `worktree`: boolean (the request asked for a worktree) |
| `prompt_sent` | page | The user sent a message to the coding agent from a composer, including the first message of a new session. Not for built-in commands, modules, or a message addressed to the orchestrator from inside a session. | `agent` as above or `unknown` while the session loads, `first_message` for the prompt that creates a session, `has_attachments`: boolean; `queued`: boolean (held until another session in the same place finishes) |
| `tool_approval_answered` | page | A tool approval was answered with one of the three standard choices, including the countdown's automatic Allow. Never for an answer to a question the agent asked. | `decision`: `allow`, `always_allow`, `deny` |
| `model_changed` | page | The user picked another model. | `agent`: as above (the model itself is not sent) |
| `agent_changed` | page | The user switched a session to another coding agent. | `agent`: the new one; `carry_context`: boolean |
| `permission_mode_changed` | page | The user changed a session's permission mode. | `mode`: `default`, `acceptEdits`, `plan`, `bypassPermissions`, `dangerouslySkipPermissions` |
| `workflow_run_started` | page | The user started a run by hand and the machine accepted it. Scheduled and webhook-triggered runs are not counted. | `kind`: `workflow`, `loop`, `routine` |
| `review_comments_sent` | page | Review comments from the Changes panel were sent to the agent. | `comment_count`: integer, 1 to 500 |
| `changes_discarded` | page | The user confirmed discarding changes in the Changes panel. | `target`: `all`, `file` |
| `canvas_item_opened` | page | The user opened a Canvas item from a transcript card or the item picker. Not when the Canvas opens by itself. | `kind`: `markdown`, `table`, `diagram`, `image`, `chart`, `html`, `mcp_app`, `preview` |
| `skill_used` | page | A message that starts with a skill's slash command was sent. | `source`: `custom` (a skill on the machine), `bundled` (one that ships with the agent) |
| `module_used` | page | A context module was sent to the agent. | none |
| `settings_changed` | page | The theme was changed (`appearance`), or the default permission mode or the modes offered in the composer (`permissions`). Other settings are not reported. | `section`: `profile`, `security`, `appearance`, `workspace`, `members`, `machines`, `connection`, `remote`, `sessions`, `permissions`, `webhooks`, `accounts` |

A fact is sent once: what the relay records, the page does not report.

## 5. Never sent

Properties are fixed words, booleans and small integers, and the relay drops anything else. In particular, none of this is ever sent:

- what people write or read: prompts, messages, answers to the agent's questions, review comments, tool input and output, file contents, diffs, Canvas content;
- names of anything of theirs: sessions, repositories, branches, files, folders, paths, machines, host names, workspaces, skills, modules, workflows;
- model names. Models are whatever each agent on a machine offers, so they are not a fixed list;
- GitHub ids, logins, names, emails, avatars, IP addresses, user agents;
- ids of sessions, machines, workspaces, pairings or invitations;
- tokens, keys, secrets, pairing and device codes;
- error messages and free text of any kind;
- page addresses. `screen_viewed` carries the route template, never the address, its query string or its fragment.

## 6. Adding an event

1. Add it to `server/relay/analytics-events.ts` (`RELAY_FACTS` or `UI_EVENTS`) with the values each property may hold. A name is `object_action` in the past tense and is never built from data.
2. Add its row to the table above, in the same change.
3. Call `track()` at the one place where it has happened: `server/relay/analytics.ts` for a relay fact, `src/lib/analytics.ts` for the page. The types allow only what the list says.

Keep the list short, and send nothing that §5 excludes.
