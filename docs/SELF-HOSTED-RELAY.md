# Hosting Your Own Codekin Web App

[app.codekin.ai](https://app.codekin.ai) is one instance of the Codekin web app. You can run
your own on any server you control, so your team reaches its computers through your domain,
under your GitHub sign-in, with your data in your database. Nothing in the web app or the
connector is tied to codekin.ai.

An instance is four pieces:

| Piece | What it is | Where it runs |
|---|---|---|
| Relay / control plane | `server/dist/relay/relay-server.js`: GitHub sign-in, workspaces, invitations, 2FA, and the WebSocket hub between browsers and computers | your server, `127.0.0.1:32360`, behind a reverse proxy |
| Web app | the static bundle from `npm run build:hosted` | your server, served by the reverse proxy |
| Canvas sandbox page | the static page in `dist/sandbox`, on a **second hostname**. Canvas charts, HTML items and MCP Apps run there, never on the web app's origin | your server, served by the reverse proxy |
| Connector | outbound WebSocket from each developer computer to your relay | each computer; installed and paired from your web app |

Computers only ever connect **outbound** to your relay, so they need no open ports.

## 1. Prerequisites

- A Linux server with Node.js 22.14+ (24 LTS recommended) and a domain name for the web app, e.g. `codekin.example.com`.
- A second hostname for the Canvas sandbox page, e.g. `sandbox.example.net`
  ([Canvas](#canvas-the-sandbox-page)). Prefer a different registrable domain from the web app's,
  so browsers don't treat the two as the same site. A subdomain of the app's domain works, but is
  weaker isolation.
- TLS for both hostnames. Use HTTPS in production: session cookies are only marked `Secure` when
  `PUBLIC_URL` is `https://`, and passkeys require a secure origin.
- A reverse proxy that handles WebSocket upgrades. The nginx example below is the configuration
  app.codekin.ai runs.
- A GitHub account for the **operator**, who administers the instance.

## 2. Create a GitHub OAuth App

In GitHub go to **Settings → Developer settings → OAuth Apps → New OAuth App**. It can also be
created under an organization.

- **Homepage URL:** `https://codekin.example.com`
- **Authorization callback URL:** `https://codekin.example.com/api/auth/github/callback`
  (exactly this, derived from `PUBLIC_URL`)

Keep the client ID and generate a client secret. The app only reads the signed-in user's
profile and verified emails.

## 3. Build from a release

Check out the release that matches the `codekin` version your computers install, so the web app,
relay and connectors are in step:

```bash
git clone https://github.com/Multiplier-Labs/codekin.git && cd codekin
git checkout v0.9.0                      # or the latest release tag
npm ci && (cd server && npm ci)
VITE_CANVAS_SANDBOX_ORIGIN=https://sandbox.example.net \
  npm run build:hosted                   # web app → dist-hosted/, sandbox page → dist/sandbox/
(cd server && npm run build)             # relay → server/dist/relay/
```

On a machine that exports `NODE_ENV=production`, install with `NODE_ENV=development npm ci
--include=dev`. The builds need dev dependencies.

`VITE_CANVAS_SANDBOX_ORIGIN` is baked into the web app at build time, so pass it on every
`build:hosted`. Set it on the command, not in a `.env` file: a `.env` value also ends up in the
local `npm run build`, whose sandbox would then be one that only allows your web app to frame it.
Built without it, the web app shows Canvas charts and HTML items as source, with a note.
Give the relay the same origin as `RELAY_CANVAS_SANDBOX_ORIGIN` ([step 4](#4-configure-the-relay)) so
the desktop app can load the sandbox too.

## 4. Configure the relay

The relay reads `~/.codekin-relay/env` (`KEY=VALUE` lines) for the user it runs as. Values in
the process environment take precedence. It refuses to start while a required value is
missing. Keep the file `chmod 600`.

```bash
PUBLIC_URL=https://codekin.example.com
GITHUB_CLIENT_ID=…
GITHUB_CLIENT_SECRET=…
SESSION_SECRET=…            # openssl rand -hex 32
MFA_ENCRYPTION_KEY=…        # openssl rand -hex 32 — keep a copy; losing it resets every authenticator app
OWNER_GITHUB_ID=…           # numeric id: curl -s https://api.github.com/users/<login> | jq .id
NODE_ENV=production
```

| Key | Required | Meaning |
|---|---|---|
| `PUBLIC_URL` | yes | The web app's origin. It sets the OAuth callback, the allowed `Origin` for REST and WebSocket requests, the passkey domain, and the `--relay` URL in generated install commands. |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | yes | From step 2. |
| `SESSION_SECRET` | yes | At least 32 characters; signs session cookies. |
| `OWNER_GITHUB_ID` | yes | The operator. They own the first workspace, can create workspaces, and manage all accounts. |
| `MFA_ENCRYPTION_KEY` | recommended | 32 bytes (64 hex characters), encrypting authenticator-app secrets at rest. Without it, 2FA offers passkeys only. |
| `ALLOWED_GITHUB_IDS` | no | Comma-separated numeric ids let in without an invitation, as members of the first workspace. Usually unnecessary: invitations admit people. |
| `RELAY_PORT` | no | Default `32360`, bound to 127.0.0.1. |
| `AUDIT_RETENTION_DAYS` | no | Default `90`; `0` keeps everything. |
| `RELAY_ACCESS_REQUEST_URL` | no | An `https:` or `mailto:` link shown on the sign-in page for people without access. |
| `RELAY_NAME` | no | The name the Codekin desktop app suggests when this relay is added as a location (up to 64 characters). Defaults to the public host. |
| `RELAY_CANVAS_SANDBOX_ORIGIN` | with a sandbox | The Canvas sandbox origin, the same value the web app was built with as `VITE_CANVAS_SANDBOX_ORIGIN` (e.g. `https://sandbox.example.net`). The Codekin desktop app only lets a location window load the relay's own origin and this one. Without it, Canvas charts and HTML items in the desktop app say the sandbox didn't answer. |
| `RELAY_ERROR_DSN` | no | DSN of a Sentry-API error tracker (GlitchTip, Sentry). Unset, the relay reports errors nowhere. Events carry only error type, scrubbed message and stack frames ([RELAY-HARDENING.md §2](RELAY-HARDENING.md#2-error-reporting)). |
| `RELAY_BROWSER_ERROR_DSN` | no | Separate DSN for errors from the web app, tunnelled through the relay. Defaults to `RELAY_ERROR_DSN`. |
| `RELAY_ANALYTICS_URL` | no | Base URL of a Trailmeter instance for product analytics, e.g. `https://analytics.example.com`. Analytics is on only when this and `RELAY_ANALYTICS_KEY` are both set; otherwise the relay and the web app send nothing. The events, and what is never sent, are listed in [ANALYTICS.md](ANALYTICS.md). |
| `RELAY_ANALYTICS_KEY` | no | A server key of that instance. A secret: it stays on the relay and never reaches a browser. |
| `RELAY_STAGING` | no | `1` marks a test deployment: a STAGING badge in the app, `noindex` on responses, and `relay-admin-cli mint-session` allowed ([RELAY-HARDENING.md §7](RELAY-HARDENING.md#7-test-sessions-for-staging)). Never set it on a relay people use. |
| `RELAY_ABUSE_POLICY_FILE` | no | JSON rules that flag or throttle machines whose traffic doesn't look like Codekin use. Unset, nothing is evaluated. Format in [RELAY-HARDENING.md §6](RELAY-HARDENING.md#6-quotas-and-abuse-hooks). |
| `RELAY_QUOTAS_FILE` | no | Path to a JSON file of usage limits (machines, connections, sessions, invitations, shares). Unset, the relay is unlimited. Format in [RELAY-HARDENING.md §6](RELAY-HARDENING.md#6-quotas-and-abuse-hooks). |
| `RELAY_ERROR_ENVIRONMENT` | no | `environment` on reported errors. Defaults to `production` or `development` from `NODE_ENV`. |

Access is keyed by GitHub's **numeric** user id, never the login. Logins can be renamed and
re-registered by someone else.

## 5. Run it

Run the relay under a process manager, for example pm2:

```bash
pm2 start server/dist/relay/relay-server.js --name codekin-relay
pm2 save
```

Copy the web app and the sandbox page to their web roots:

```bash
rsync -a --delete dist-hosted/ /var/www/codekin-app/
rsync -a --delete dist/sandbox/ /var/www/codekin-sandbox/
```

Install the two header snippets. `YOUR_DOMAIN` is the web app's hostname, and `SANDBOX_DOMAIN`
is the sandbox's:

```bash
sudo cp nginx/snippets/codekin-security-headers.conf.example /etc/nginx/snippets/codekin-security-headers.conf
sudo sed -i 's/YOUR_DOMAIN/codekin.example.com/; s/SANDBOX_DOMAIN/sandbox.example.net/' /etc/nginx/snippets/codekin-security-headers.conf
sudo cp nginx/snippets/codekin-sandbox-headers.conf.example /etc/nginx/snippets/codekin-sandbox-headers.conf
sudo sed -i 's/YOUR_DOMAIN/codekin.example.com/' /etc/nginx/snippets/codekin-sandbox-headers.conf
```

The first sets the web app's policy, whose `frame-src` admits only the sandbox. The second sets
the sandbox page's, whose `frame-ancestors` admits only your web app and whose `connect-src
'none'` keeps everything rendered there off the network.

Then serve both behind the reverse proxy (also in `nginx/relay.example`):

```nginx
server {
    server_name codekin.example.com;
    listen 443 ssl;
    # ssl_certificate / ssl_certificate_key: e.g. from certbot

    # Web app (static). Unknown paths fall back to index.html (client-side routes).
    location / {
        root /var/www/codekin-app;
        try_files $uri $uri/ /index.html;
        add_header Cache-Control "no-cache";
        include snippets/codekin-security-headers.conf;
    }
    location /assets/ {
        root /var/www/codekin-app;
        add_header Cache-Control "public, max-age=31536000, immutable";
        include snippets/codekin-security-headers.conf;
    }

    # Relay REST API
    location /api/ {
        proxy_pass http://127.0.0.1:32360;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        client_max_body_size 20m;
    }

    # Relay WebSockets (browsers and connectors)
    location /relay/ {
        proxy_pass http://127.0.0.1:32360;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400;
        proxy_send_timeout 86400;
    }
}
```

Serve the sandbox page from its own `server` block. `nginx/sandbox.example` is a complete one:
static files only, no API, no cookies, and nothing proxied to the relay.

```bash
sudo cp nginx/sandbox.example /etc/nginx/sites-available/codekin-sandbox
sudo sed -i 's/SANDBOX_DOMAIN/sandbox.example.net/g; s/YOUR_DOMAIN/codekin.example.com/g' /etc/nginx/sites-available/codekin-sandbox
sudo ln -s /etc/nginx/sites-available/codekin-sandbox /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

The relay trusts exactly **one** proxy hop for client addresses (used for rate limits and the
audit log). If another proxy or CDN sits in front of nginx, adjust `trust proxy` in
`relay-server.ts`.

Check it:

- `curl https://codekin.example.com/api/health/ready` returns `{"ok":true}`.
- `curl -sI https://codekin.example.com/` lists `content-security-policy` (with
  `frame-src https://sandbox.example.net`) and `strict-transport-security`.
- `curl -sI https://sandbox.example.net/` lists a `content-security-policy` with
  `frame-ancestors https://codekin.example.com`.

The snippet has to be included in **every** location that serves the web app. nginx drops
server-level `add_header` directives in any location that sets its own (both set `Cache-Control`).
It sets a strict Content Security Policy, HSTS (so serve the relay over HTTPS only), and
anti-framing headers. Images in agent output are limited to `data:` URLs and GitHub avatars, so
viewing a transcript never makes the browser contact other hosts.

### Canvas: the sandbox page

Canvas shows rich output beside a session's chat ([CANVAS-SPEC.md](CANVAS-SPEC.md)). Through
your relay:

| Item | Needs |
|---|---|
| Documents, tables, diagrams, images | Nothing extra. They render in the web app itself, through its sanitizers |
| Charts, HTML pages, MCP Apps | The sandbox page above. They run code an agent or tool wrote, so they render only on its separate origin, where they can reach nothing: not the web app's credentials, not the network. Without a sandbox, the web app shows charts and HTML as source, and MCP Apps as their text result |
| Live previews of dev servers | Optional: a preview domain on the relay ([Live previews](#live-previews-through-the-relay) below). Without one, Canvas offers a **snapshot** instead |
| Preview snapshots | Chrome, Chromium or Edge on each **developer computer** (not the relay server). See below |

**Snapshots.** A snapshot loads the preview's page in a headless browser on the developer's
computer and sends the screenshot and its console errors back as an image item. Codekin finds
Chrome, Chromium or Edge on `PATH` or in `/Applications`, or a browser Playwright installed. Set
`CANVAS_SNAPSHOT_BROWSER` on that computer to name one, or `off` to disable snapshots. On Linux
hosts where Chrome's sandbox can't start (Ubuntu 23.10 and later, unless the browser ships an
AppArmor profile), snapshots fail with that explanation. Set `CANVAS_SNAPSHOT_NO_SANDBOX=1` on
that computer to take them without the sandbox; the page can then load only from that computer,
and each snapshot says so.

Apart from live previews, none of this changes the relay or the connector: they carry Canvas
items like any other session traffic. Only the session's owner can open previews or see
snapshots; people a session is shared with can't.

### Live previews through the relay

A dev server on a developer's computer can be shown live in the hosted web app's Canvas. The page
runs in the viewer's own browser, from an address of its own: `https://<name>.<preview domain>`.
The relay carries its traffic to the computer over a second connection the connector opens only
while previews are in use, so nothing on the computer is exposed to the internet. Off unless you
set it up:

1. **A preview domain.** Use a different registrable domain from the web app's, as for the Canvas
   sandbox: previews run code from developers' computers. Point a wildcard DNS record,
   `*.preview.example.net`, at the relay server, and get a wildcard certificate for it (Let's
   Encrypt issues those through the DNS-01 challenge only).
2. **nginx.** Install `nginx/preview.example`, which passes those hosts to the relay's preview
   listener, and add `https://*.preview.example.net` to `frame-src` in the web app's security
   headers snippet.
3. **The relay.** Set `RELAY_PREVIEW_DOMAIN=preview.example.net` and, if port 32361 is taken,
   `RELAY_PREVIEW_PORT`. `GET /api/relay/info` then advertises the domain, and Canvas offers
   **Show live** next to **Take a snapshot**.

How it is protected:

- Only the computer's owner can open its previews. Grantees and other users can't. The web app asks
  the relay for a one-time ticket that lasts 60 seconds. The ticket becomes a cookie for that
  preview's address alone. Signing out of the relay, or losing ownership of the computer, ends access.
- Each project is shown live only after the owner agrees in Canvas. The dialog says what the relay can
  do: **while a preview is open, whoever runs the relay can see that app's traffic and send its
  dev server requests.** This is a deliberate exception to the relay seeing no session content,
  so tell your users to preview with test data. **Turn off for this project** withdraws the
  agreement. `CANVAS_PREVIEW_GATEWAY=off` on a computer turns the feature off there.
- Only the web app may frame a preview. Other sites, and other previews on the same domain, can
  open a preview's address but can't send it requests with the owner's cookie.
- An app's cookies lose any `Domain=` attribute, so one preview's server can't set cookies for
  another's. On a relay with more than one user, consider adding the preview domain to the
  [Public Suffix List](https://publicsuffix.org/), which also keeps cookies that page scripts set
  apart.
- A preview's listener on the computer closes when the preview is closed, its server is retargeted,
  or it has had no requests for 30 minutes. The relay can't choose a port: the computer serves only
  previews it opened.
- Preview traffic counts toward the workspace's relayed bytes, like other traffic.

Browsers keep a framed preview's cookies only as `SameSite=None; Secure; Partitioned`, so Codekin
sets its own that way and rewrites the app's to match. Safari versions without partitioned
cookies keep them out of frames altogether. Canvas then suggests **Open in a new tab**, which
works everywhere. The desktop app shows live previews in Canvas too, once it is updated to a version that
allows the preview domain in its windows. Older versions open them in the default browser.

## 6. First sign-in and inviting people

1. The operator opens `https://codekin.example.com`, signs in with GitHub, and sets up
   two-factor authentication. Owners and admins must have it.
2. **Settings → Workspace → Members → Invite people:** enter a GitHub username or an email
   address and pick a role. Send the link it shows. It works once, only for that person, for 7
   days.
3. The invitee opens the link and accepts by signing in with GitHub. That admits them to the
   instance and the workspace.
4. More workspaces: the operator can create them, and can allow others to under
   **Settings → Platform → Accounts**. Each workspace has its own owners, admins, members and
   machines.

## 7. Connecting computers

Each person uses **Connect your computer** (or **Settings → Machines**) in your web app. The
generated command already points at your relay:

```bash
curl -fsSL https://codekin.ai/install.sh | CODEKIN_PAIR_TOKEN=<token> bash -s -- --relay https://codekin.example.com
```

The install script is downloaded from codekin.ai. It installs the published `codekin` npm
package and pairs with *your* relay; nothing is routed through codekin.ai. On a computer that
already has Codekin: `CODEKIN_PAIR_TOKEN=<token> codekin relay login --url https://codekin.example.com`.

### GitHub webhooks

A computer that only talks to the relay (no public URL of its own) can still receive GitHub
webhooks, for example to trigger automatic CI fixes ([GITHUB-WEBHOOKS-SPEC.md](GITHUB-WEBHOOKS-SPEC.md)).
Set it up in three steps:

1. **On the computer:** configure Codekin's webhook receiver as usual, with
   `GITHUB_WEBHOOK_ENABLED=true` and a `GITHUB_WEBHOOK_SECRET`.
2. **In the web app:** while connected to that computer, open **Settings → This machine →
   Webhooks** and choose **Turn on**. The page then shows the payload URL, of the form
   `https://codekin.example.com/api/hooks/github/<token>`, whenever its owner opens it.
   **New URL** replaces it, and the old URL stops working at once. The PR-review setup in
   **Add workflow** and the page's setup wizard use this URL automatically (and turn it on if
   needed), so they can create the repository webhook for you.
3. **In GitHub** (repository or organization settings, then **Webhooks**): use that payload URL,
   content type `application/json`, the same secret as on the computer, and the events you need
   (**Workflow runs** for CI fixes).

**What the relay can and can't do:**
- It **can't** forge or alter a delivery. The computer's Codekin checks GitHub's HMAC signature
  with a secret the relay never sees.
- The connector lets a forwarded delivery reach the local webhook route and nothing else. It
  forwards only the `X-GitHub-Event`, `X-GitHub-Delivery` and `X-Hub-Signature-256` headers.
- It **can't** replay a delivery. The connector accepts each delivery body once, remembered for
  7 days in `~/.config/codekin/relay-webhook-deliveries.sqlite` (shared by every connector on the
  machine), and refuses events whose own timestamp is older than that. If that history can't be
  read or written, it refuses deliveries; if it's lost, events dated before it restarted are refused.
- It **can** read the payloads it forwards (repository, branch, commit message, run status). GitHub
  doesn't encrypt webhook bodies, so they're outside end-to-end encryption.

**Other behaviour:**
- The URL token only routes deliveries to the right machine. The relay keeps it so its owner
  can see the URL again; anyone holding the URL can make the relay forward a request, which
  the machine rejects without GitHub's signature. Deliveries are rate-limited per machine.
- A receiver only forwards while its owner is active and still a member of the machine's
  workspace. Removing the machine removes its receiver.
- An offline machine answers `503`, and GitHub shows the failed delivery, which you can
  redeliver from GitHub's UI once the machine is back.
- The connector needs Codekin 0.11.0 or later; an older connector refuses webhook deliveries
  (`403`).

## 8. Operating

- **Upgrading:** check out the new release tag, rebuild both parts, copy the web app, then
  `pm2 restart codekin-relay`. The database migrates itself on start. Back up
  `~/.codekin-relay/control-plane.db*` first: a migrated database cannot be used by an older
  relay.
- **Accounts:** **Settings → Platform → Accounts** (operator) disables an account everywhere or
  allows it to create workspaces. Membership is managed per workspace by its owners and admins.
- **Lost second factor:** only the operator can reset one, on the server:
  `node server/dist/relay/relay-admin-cli.js reset-mfa <github-id>`. This is audited and ends the
  account's sessions.
- **Health and logs:** `GET /api/health/live` and `GET /api/health/ready` are public probes that
  return only `{ "ok": … }`; monitor `ready`, which answers 503 when the database or event loop is
  unhealthy. Connection counts are in `GET /api/admin/stats`, for the operator only. The relay logs
  to stdout.

More detail on the relay's operation (connector modes, status fields, troubleshooting) is in
[OPERATIONS.md → Hosted relay](OPERATIONS.md#hosted-relay). The design is in
[HOSTED-RELAY-CONTROL-PLANE-SPEC.md](HOSTED-RELAY-CONTROL-PLANE-SPEC.md).
