# Codekin

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![npm version](https://img.shields.io/npm/v/codekin.svg)](https://www.npmjs.com/package/codekin)

**[codekin.ai](https://codekin.ai)**

**All your AI coding agents in one simple app.**

Use [Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), [OpenCode](https://opencode.ai), [Grok](https://github.com/xai-org/grok-build) and [Gemini](https://github.com/google-gemini/gemini-cli) without a terminal for your daily work. Codekin is easy to start with and stays out of your way. When you need more, it has it.

✓ Free and open source

```bash
curl -fsSL https://codekin.ai/install.sh | bash
```

Install once, then open it from any browser — on that computer, or from other devices through [your own Codekin web app](docs/SELF-HOSTED-RELAY.md). See [Getting started](docs/GETTING-STARTED.md) for a first-session walkthrough and troubleshooting.

![Codekin screenshot](docs/screenshot.png)

## One place for all your agents

Claude Code, Codex, OpenCode, Grok and Gemini, side by side. Your projects and conversations are in one list. Switch agents whenever you like, and the next one gets a summary of the work so far.

## No terminal for your daily work

Chat with your agents in a clean window. See the files and what changed. Approve steps with a click. It works on your laptop or your phone.

## Just start typing

There's nothing to set up before your first session. Pick a project, say what you want, and watch it happen. Your work is saved, so you can close the window and come back later.

## Work on several things at once

Start a new session while another is still running. Each session has its own conversation and its own copy of your project, so their changes never get mixed up. You see every session in one list, with what each one is doing, and you accept each one's changes when they're ready. Your main version stays as it is until then.

## Powerful when you want it

**Have the work tested, then reviewed by an AI from a different company.** One agent makes the change, Codekin runs your build and tests, and an agent from another provider reviews it. If the review asks for a fix, the work goes back until the tests pass and the review approves.

- **Limits** — Set limits on spending and time.
- **Schedules** — Run regular jobs on a schedule.
- **Warnings** — Get warned if tests were switched off or a password ended up in the code.
- **Coordinator** — Let a coordinator agent split a bigger job across several sessions.

## Free and open source

Codekin runs on your computer, and your code stays there. Anyone can read the source or change it.

## How it's different

- **Claude Code, Codex** — Each one works with one company's AI. Codekin puts all of them in one simple window, with your projects and history in one place.
- **Lovable, Replit, Bolt** — They host your project and use their own AI. Codekin runs on your computer, with the agents you choose.
- **Cursor** — Codekin is kept simple on purpose, and it's yours: free, open source, and running on your computer.

## For teams

Run coding agents on a schedule or when CI fails, with tests, a review and spending limits on every run. Your code and credentials stay on your own servers.

- **Failed builds go to an agent** — Connect GitHub. When CI fails, an agent gets the failure and works on a fix.
- **Pull requests reviewed automatically** — New pull requests get a review before anyone on the team looks at them.
- **Regular upkeep on a schedule** — Dependency updates, security checks and code reviews run on their own.
- **Every run explains itself** — What started it, what proved it passed, what it cost, and what happens if it fails.
- **Shared sessions and roles** — Invite people to a workspace, give each a role, and sign in with a passkey or two-factor code.
- **Runs on your own servers** — Host the web app yourself. Your computers connect outbound only, so no ports are opened.

## Full feature list

### Interactive workbench

- **Use it from any device** — Open Codekin from desktop or mobile. No SSH hops or terminal tied to one machine. Reach your computer through [your own Codekin web app](docs/SELF-HOSTED-RELAY.md) with a one-line install-and-pair, QR device linking and passkey sign-in; the computer connects outbound only, so no ports are opened. Responsive layout with touch-sized controls on phones and tablets
- **Persistent sessions** — Refresh, disconnect, or restart without losing work. Sessions survive across reconnects
- **Session history** — All session transcripts are stored locally. Search, replay, and reference past work without relying on a third party; archived sessions can be re-activated
- **Diff view** — See exactly what changed in each session with an inline diff viewer. Review agent edits before approving; staged and unstaged changes, with per-file discard
- **Built-in file browser** — Inspect project files and Markdown directly in the session view without switching tools
- **Structured approvals** — Review and manage approvals in a clear UI. Audit and revoke with full history, with a permission mode selector, per-session tool pre-approvals, and `--dangerously-skip-permissions` for sandboxed environments
- **Repo browser** — Auto-discovers Git checkouts under your repositories root (flat `~/repos/project` or `~/repos/owner/project`), no GitHub CLI required; with an authenticated `gh`, lists your GitHub repos and clones the rest on demand
- **Command palette, skills and uploads** — `Ctrl+K` to search repos, sessions, skills, docs and actions; browse and invoke each repo's `/skills` with slash-command autocomplete; drag, drop or paste screenshots for the agent to read
- **Color themes** — Nine themes (Dark, Light, Midnight, Paper, High Contrast, Solarized Light, Dracula, Gruvbox, Matrix), each tested against contrast floors

### Orchestration & automation

- **Parallel workspaces** — Run multiple sessions across repos simultaneously, each with its own isolated context
- **Git worktree support** — Each session runs in its own worktree, so agents work on isolated branches without stepping on each other
- **Orchestrator agent** — A coordinator agent (Agent Joe) you reach from any repo session with `@Joe`. It turns requests into tracked tasks, supervises parallel sessions until a verified PR is ready for your review, and reports back in the same conversation; the **Tasks** view collects decisions and reviews across repos. Joe manages repo automations through typed, audited tools and runs on Claude Code, Codex or OpenCode with its own Codekin MCP server
- **Repo maintenance** — Explicitly put Joe in charge of a repo: a reviewable plan of responsibilities, each linked to the automations that check it and a response policy (notify, propose, investigate or implement). Health comes from real check evidence, never from assumptions, and pausing keeps every automation's settings
- **Scheduled workflows** — Run recurring checks and repo tasks on a schedule using workflow definition files (Markdown), alongside loops and Agent Joe's runs in one Automations view. An activity-aware trigger engine decides what runs, and a trigger log explains why each run did or didn't fire
- **Loops** — Durable outcome loops that run a coding agent until your own build, test and lint commands pass, within turn, cost and time budgets. A second provider reviews the diff, every step is an auditable event, runs survive restarts, and a passing run is committed, pushed and opened as a PR. Ships with CI Autorepair, Coverage Increase and Dependency Upgrade recipes
- **GitHub CI integration** — Route CI failures from GitHub into Codekin sessions with context already attached, and review pull requests automatically via webhooks
- **Deployment & host monitoring** — Probes for your deployments and host (health, error rate, learned p95 latency, TLS), with breaches diagnosed by Agent Joe and a weekly digest

### Open platform

- **Claude Code, Codex, OpenCode, Grok Build & Gemini CLI** — Pick the right agent per session from one interface, and hand a running session to another agent with its context. OpenCode reaches any LLM provider; Codex brings ChatGPT-subscription OpenAI models; Grok Build brings xAI's Grok models and Gemini CLI (new) brings Google's Gemini models, both with Codekin's approvals, plan mode and resume; new Claude models appear automatically; subscription and API-key auth both work; live health indicators let you disable or enable each agent
- **Open source** — Full source available. Fork it, extend it, and wire in your own skills and automation
- **Self-hosted** — Run on your infrastructure with full control over data, networking, and configuration — including [your own Codekin web app](docs/SELF-HOSTED-RELAY.md) under your domain and GitHub sign-in
- **Teams and workspaces** — Invite people into a workspace by link, give them a role (owner, admin, member, viewer), share individual sessions with per-user permissions, and require two-factor authentication (authenticator app, passkey, recovery codes)

## Get started in minutes

### Install

**Prerequisites:**
- macOS or Linux
- Node.js 22.14+ (the install script can install this via nvm)
- At least one supported coding agent CLI, installed and authenticated:
  - [Claude Code CLI](https://github.com/anthropics/claude-code) (`claude`)
  - [OpenAI Codex CLI](https://github.com/openai/codex) (`codex login`) to use ChatGPT-subscription OpenAI models
  - [OpenCode](https://opencode.ai) with a configured provider
  - [Grok Build](https://github.com/xai-org/grok-build) (`grok login`, or `XAI_API_KEY`). Agent Joe and workflows don't run on Grok yet
  - [Gemini CLI](https://github.com/google-gemini/gemini-cli) 0.71+ (run `gemini` once to sign in with Google, or set `GEMINI_API_KEY`). Agent Joe and workflows don't run on Gemini yet; see [docs/GEMINI-CLI-INTEGRATION.md](docs/GEMINI-CLI-INTEGRATION.md)

**One-liner:**

```bash
curl -fsSL https://codekin.ai/install.sh | bash
```

This will:
1. Install Node.js 22.14+ if needed (via nvm; 24 LTS recommended)
2. Check for a supported coding agent CLI (installation stops with instructions if none is found)
3. Install the `codekin` npm package globally
4. Generate a local access token and install and start a background service
5. Print your local access URL

Open the printed `http://localhost:32352/#token=...` URL **on the installed computer**. The token is in that URL (after `#`, so it never reaches server logs); if you open the address without it, paste it on the **Settings → Connection** page, which opens automatically. Run `codekin token` to print the URL again. For another device, use a Codekin web app (see below) rather than a `localhost` link.

The installer checks GitHub CLI (`gh`) but does not require it. Existing local Git checkouts work without GitHub authentication. Continue with [your first session](docs/GETTING-STARTED.md#3-start-your-first-session).

### Use it from another device

Codekin runs coding agents on your own computer; a Codekin web app is how you reach them from a browser, phone or tablet. [Host your own Codekin web app](docs/SELF-HOSTED-RELAY.md) for yourself or your team — on your domain, with your own GitHub sign-in and data.

1. Install and sign in to at least one supported coding agent on your macOS or Linux computer: [Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), [OpenCode](https://opencode.ai), [Grok Build](https://github.com/xai-org/grok-build), or [Gemini CLI](https://github.com/google-gemini/gemini-cli). Windows isn't supported yet.
2. Open your Codekin web app and sign in with GitHub. Access is by invitation: open the invite link a workspace owner or admin sent you, then sign in. Owners and admins set up two-factor authentication (an authenticator app or a passkey) on first sign-in.
3. On **Connect your computer**, copy the generated install command and run it in a terminal **on that computer**. It pairs the computer with the web app you generated it in, whichever instance that is. The pairing command expires after 10 minutes and can be used once.
4. Wait for the computer to show **online**, then click **Open**. Keep the computer awake and connected while using Codekin remotely.
5. Use **New**, type what you want to do, and send. A session starts in a new scratch folder by default; the place chip picks any folder on the computer or a repository instead. Local Git checkouts under `~/repos` appear automatically; the GitHub CLI is optional for listing and cloning GitHub repositories.

## Usage

```bash
codekin token                   # Print your access URL at any time
codekin config                  # Update API keys and settings
codekin service status          # Check whether the service is running
codekin service install         # (Re-)install the background service
codekin service uninstall       # Remove the background service
codekin start                   # Run in foreground (for debugging)
codekin stop                    # Stop the running background service
codekin restart                 # Restart it (picks up newly installed agent CLIs)
codekin setup --regenerate      # Generate a new auth token
codekin relay status            # Show web app pairing + connection
codekin relay login             # Pair this computer with a web app
codekin relay devices           # Devices allowed to control this computer
codekin upgrade                 # Upgrade to latest version
codekin uninstall               # Remove Codekin entirely
```

## Upgrade

```bash
codekin upgrade
```

This checks npm for the latest version, installs it, and restarts the background service if it is running. You can run it from a Codekin session: the restart interrupts that session, and the service comes back on its own with the new version. An in-app banner tells you when a newer version is available.

Alternatively, re-run the install script:

```bash
curl -fsSL https://codekin.ai/install.sh | bash
```

## Uninstall

```bash
codekin uninstall
```

This removes the background service, config files, and the npm package.

## Configuration

The installed service reads environment variables from `~/.config/codekin/env`. Edit that file to override defaults, then apply changes with `codekin service install`. The local access token is stored separately in `~/.config/codekin/token`; keep it private.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `32352` | Server port |
| `REPOS_ROOT` | `~/repos` | Root directory scanned for local repositories |
| `SCRATCH_ROOT` | `~/codekin/scratch` | Where scratch folders for new sessions are created; must be under the home directory or `REPOS_ROOT`. The Settings value wins |

You can also change **Repositories Path** in **Settings → Sessions** or on the first-session screen without restarting the service. See [Getting started](docs/GETTING-STARTED.md#no-repositories-appear).

## Manual / Advanced Setup

For the installation internals and manual deployments, see [Installation and distribution](docs/INSTALL-DISTRIBUTION.md). For nginx and Authelia deployment, see the [advanced setup guide](docs/SETUP.md).

## Contributing

Contributions are welcome! Please see [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## License

[MIT](LICENSE)
