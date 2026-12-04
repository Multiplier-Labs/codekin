# Codekin — Feature Reference

Codekin is a web-based terminal UI for managing multiple coding-agent sessions (Claude Code, OpenAI Codex, OpenCode, Grok Build and Gemini CLI). It provides real-time streaming, multi-session management, repository browsing, slash-command skills, file uploads, and a rich interactive chat interface — all accessible from a browser.

---

## Table of Contents

- [Multi-Session Management](#multi-session-management)
- [Real-Time Chat Interface](#real-time-chat-interface)
- [Streaming & Message Protocol](#streaming--message-protocol)
- [Tool Activity Display](#tool-activity-display)
- [Task Tracking (Todo Panel)](#task-tracking-todo-panel)
- [Planning Mode](#planning-mode)
- [Permission & Prompt Handling](#permission--prompt-handling)
- [Command Palette](#command-palette)
- [Repository Browser](#repository-browser)
- [Slash-Command Skills](#slash-command-skills)
- [Automated Workflows](#automated-workflows)
- [Loops](#loops)
- [PR Review Automation](#pr-review-automation)
- [Agent Joe Orchestrator](#agent-joe-orchestrator)
- [Repo Maintenance](#repo-maintenance)
- [Deployment Monitoring](#deployment-monitoring)
- [Git Worktrees](#git-worktrees)
- [Modules](#modules)
- [Plugin Presets](#plugin-presets)
- [File Uploads & Attachments](#file-uploads--attachments)
- [Activity Indicators](#activity-indicators)
- [Session Persistence & Recovery](#session-persistence--recovery)
- [Auto-Restart & Stall Detection](#auto-restart--stall-detection)
- [Tool Approval Registry](#tool-approval-registry)
- [Settings & Configuration](#settings--configuration)
- [Color Themes](#color-themes)
- [Changes Panel (Diff & Review)](#changes-panel-diff--review)
- [Docs Browser](#docs-browser)
- [Keyboard Shortcuts](#keyboard-shortcuts)
- [Authentication & Security](#authentication--security)
- [Hosted Access & Workspaces](#hosted-access--workspaces)
- [Architecture Overview](#architecture-overview)

---

## Multi-Session Management

Codekin supports running multiple Claude Code sessions simultaneously, each bound to a different repository.

- **Session tabs** — A horizontal tab bar at the top of the screen shows all active sessions. Click a tab to switch between them instantly.
- **Session status indicators** — Each tab shows a colored dot: green for active (Claude is running), amber for waiting (pending user input), gray for inactive.
- **Create sessions** — **New** opens an empty composer. Type first; the place chip beside the prompt sets where the session runs: a new scratch folder (the default on first use), any folder under your home directory or the repositories root (git optional), or a repository, which is cloned when you send if it isn't on the machine yet. The session is created when you send, and is named from your first message.
- **Org sessions** — Pick a GitHub owner (an org or your user) in the place chip to start one session across all its repositories. It runs in `<owner>` under the repositories folder (Settings → repositories folder, else `REPOS_ROOT`), where cloning puts that owner's repositories. Its first message tells the agent which repositories are cloned there, how to list the rest (`gh repo list`) and how to clone one it needs (`gh repo clone owner/name`, which asks for approval like any command). With the worktree switch on, the agent makes one worktree per repository before changing it (`<name>-wt-<id>`, on the session's branch); with it off, it edits the clones in place. **Changes** shows every repository in one list, with paths prefixed by repository; the branch views cover the session's worktrees. "Always allow" rules apply to the whole org.
- **Sessions without a repository** — A session in a folder without git runs in place (no worktree). Its corner shows the folder and `no git`; **Changes** offers **Initialize git here**, which runs `git init` without restarting the session. Scratch sessions share one **Scratch** group in the sidebar, and group headers are tagged `scratch`, `folder`, `git folder` or `repo`.
- **Attach folders, repos and orgs** — A bar above the transcript shows where the session works. **+ Attach folder, repo or org** adds a place to a running session from the same picker as the composer. A repository that isn't on the machine is cloned first, and an org gets its folder. The session keeps its own folder, sidebar group and "always allow" rules. The agent is told about each attach or detach with your next message; an attached org comes with its org manifest. Claude (`--add-dir`) and Codex (writable roots) restart between turns to take the folder in, keeping the conversation. Grok and OpenCode reach it through their approval prompt. Reads in an attached folder are auto-approved like reads in the session's own folder. **Changes** has a **Folder** switcher for attached repositories and orgs, and the change count includes their uncommitted files. Attaching to a shared session asks first, because the people it's shared with can reach the folder through the agent.
- **Keep this work?** — Once a scratch session's folder holds something, a callout offers:
  - **Move to a folder…** (the folder keeps its name and the session continues there; Grok, Gemini and OpenCode start a new conversation that gets a summary of the old one)
  - **Make it a git repo**
  - **Publish to GitHub…** (commits everything, then `gh repo create --source . --push` under an account or org you pick; private by default)
  - **Not now**

  Scratch folders are never deleted automatically.
- **Delete sessions** — Hover over a session tab to reveal a close button (`×`). Deleting a session kills its Claude process and removes it from the list.
- **Auto-join on reconnect** — When the WebSocket reconnects (e.g., after a network hiccup), Codekin automatically rejoins the last active session and restores its message history.
- **Session name convention** — Sessions auto-created from repos use the `hub:<repo-id>` naming pattern. The `hub:` prefix is stripped in the tab display for cleanliness.
- **Re-use existing sessions** — Opening a repo that already has a session will rejoin the existing session instead of creating a duplicate.

---

## Real-Time Chat Interface

The main content area is a chat view that renders messages from Claude, user input, system events, and tool activity.

- **Markdown rendering** — Assistant messages are rendered as full GitHub Flavored Markdown using `react-markdown` with `remark-gfm`. This supports tables, task lists, strikethrough, autolinks, and more.
- **Syntax highlighting** — Fenced code blocks are highlighted with language-specific coloring via `marked` + `marked-highlight` + `highlight.js`. The language is detected from the code fence (e.g., ` ```python `).
- **Inline code** — Inline backtick code renders with a subtle background for visual distinction.
- **User messages** — User input appears in a rounded bubble on the left, styled as a distinct message type.
- **System messages** — Color-coded system events show session lifecycle (init, exit, restart, stall, error). Each includes a status dot and optional model name (e.g., "Opus 4.6").
- **Timestamps** — Timestamps are displayed at minute boundaries between user/assistant messages (format: `HH:MM`).
- **Auto-scroll** — The chat automatically scrolls to the bottom as new messages arrive, but only if the user is already near the bottom. If the user has scrolled up to read older messages, auto-scroll is suppressed.
- **Scroll-to-bottom button** — When the user scrolls away from the bottom, a floating arrow button appears. Click it to jump to the latest messages.
- **Message history trim** — When the browser-side message list exceeds 500 entries, older messages are trimmed and a "Older messages trimmed" indicator is shown.
- **Configurable font size** — Text size can be adjusted from 10px to 24px via Settings.

---

## Streaming & Message Protocol

Codekin communicates with the backend over a WebSocket using structured JSON messages. Claude Code itself is spawned with `--output-format stream-json --input-format stream-json`, and the server parses the streaming output in real time.

- **60fps text streaming** — Text deltas from Claude are batched using `requestAnimationFrame` before rendering, delivering smooth ~60fps streaming updates even during fast output.
- **Incremental output merging** — Consecutive small text chunks are merged when under 100KB to reduce the total number of messages stored in history.
- **Structured event types** — The protocol defines distinct message types for: text output, tool invocations, tool completions, tool output, thinking summaries, planning mode, todo updates, permission prompts, question prompts, system events, and more.
- **Bidirectional communication** — The client can send user input, prompt responses, session management commands (create, join, leave), and process control (start, stop) over the same WebSocket connection.
- **Keepalive pings** — 30-second heartbeat pings detect dead connections and trigger automatic reconnection with exponential backoff (up to 30 seconds).

---

## Tool Activity Display

When Claude invokes tools (Read, Write, Edit, Bash, Grep, Glob, Task, etc.), the UI shows a compact, interactive summary.

- **Grouped tool runs** — Consecutive tool invocations and their outputs are grouped into a single collapsible "tool activity" block showing the count and tool names (e.g., "3 tool calls — Read, Edit, Bash").
- **Active tool indicator** — Tools currently in progress show a pulsing gold dot next to their name.
- **Tool summaries** — Each tool shows a one-line summary: Bash shows the command, Read/Write/Edit shows the file path, Glob/Grep shows the search pattern, Task shows the description.
- **Collapsible output** — Tool output longer than 3 lines is collapsed by default with a "▾ N more lines" toggle. Error output is colored red.
- **Auto-expand for active tools** — Tool groups with currently-running tools are automatically expanded so you can see what's happening in real time.
- **Error count badge** — If any tool outputs contain errors, the group header shows an error count (e.g., "(1 error)").

---

## Task Tracking (Todo Panel)

When Claude creates a task list (via `TodoWrite`), a floating panel appears in the bottom-right corner of the chat.

- **Task status icons** — Pending tasks show an empty circle, in-progress tasks show a pulsing gold dot, completed tasks show a green checkmark with strikethrough text.
- **Progress counter** — The panel header shows completion progress (e.g., "3/5").
- **Active form labels** — In-progress tasks can show an active form (e.g., "Running tests..." instead of "Run tests").
- **Collapsible** — Click the header to collapse/expand the task list.
- **Auto-expand on new tasks** — When new tasks are added, the panel automatically re-expands if it was collapsed.
- **Auto-hide on completion** — Once all tasks are completed, the panel hides after 10 seconds. If all tasks were already complete when the session was joined (history restore), it hides immediately.

---

## Planning Mode

When Claude enters plan mode, the UI provides visual feedback.

- **Plan mode banner** — A sticky banner appears at the top of the chat with a pulsing gold dot and "Plan Mode" label, indicating Claude is in planning rather than execution mode.
- **Mode transition messages** — "Entered plan mode" and "Exited plan mode" messages are displayed inline in the chat.

---

## Permission & Prompt Handling

Codekin provides an interactive UI for responding to Claude's permission requests and questions.

- **Permission prompts** — When Claude wants to run a tool that requires approval (like Bash commands), three buttons appear: **Allow** (green), **Always Allow** (blue), and **Deny** (red). The tool name and command are displayed for review.
- **Question prompts** — When Claude asks the user a question (via `AskUserQuestion`), the options appear as clickable buttons with descriptions. A text input is also provided for custom responses.
- **Multi-select prompts** — Some questions support selecting multiple answers. Checkboxes appear next to each option, and a "Confirm" button sends all selections at once.
- **Always Allow registry** — Clicking "Always Allow" saves the tool and command pattern to the session's auto-approval registry. Future identical requests are approved automatically without prompting.
- **Wait-for-client on disconnect** — When a permission prompt is raised while no clients are connected to the session, the server does *not* immediately deny it. The prompt is broadcast globally and replayed when a client joins. It is still bounded by the 5-minute auto-deny timeout below.
- **Prompts survive the viewer leaving** — In sessions you drive (and agent sessions), pending prompts stay pending when the last viewer disconnects, for example when a phone locks or switches apps, and are shown again when it comes back. Only unattended automation sessions (webhook, workflow, stepflow, orchestrator) auto-deny their pending prompts 10 seconds after the last viewer leaves. If a prompt timed out while nobody was watching, the next client to join gets a "While you were away" notice.
- **Approval countdown with auto-approve** — Permission prompts that offer an "Always Allow" option display a 15-second countdown timer in the UI. When the timer expires, the tool is automatically approved. This prevents sessions from stalling on routine approvals when the user is away. The countdown does *not* run for prompts that require an explicit decision (e.g. plan-approval, question prompts), which omit the "Always Allow" option.
- **Prompt queue** — When multiple tool approvals arrive simultaneously, they are queued and presented one at a time (oldest first). A badge shows the number of pending prompts when more than one is queued.
- **5-minute auto-deny safety timeout** — If a pending tool approval (or plan approval) is not answered within 5 minutes, the server auto-**denies** it to prevent leaked promises and indefinitely stuck processes. There is no server-side auto-approve.
- **Permission mode selector** — A dropdown in the input bar lets users choose between Claude's permission modes (e.g., default, `acceptEdits`) on a per-session basis.
- **`--dangerously-skip-permissions` mode** — A permission mode that bypasses all tool approval prompts, allowing Claude to execute any tool without user confirmation. When selected, the Claude process is spawned with `--dangerously-skip-permissions` instead of `--permission-mode`. **Security warning**: This mode grants Claude unrestricted access to Bash, file writes, and all other tools. It should only be used in isolated/sandboxed environments or for fully trusted, automated workflows (e.g., CI-triggered sessions). Never use on sessions with access to production systems or sensitive data.
- **Per-session allowed tools** — Specific CLI tools can be pre-approved for individual sessions, bypassing the normal approval flow.

---

## Command Palette

A fuzzy-search command palette accessible via `Ctrl+K` (or `Cmd+K` on macOS).

- **Unified search** — Search across repos, skills, modules, presets, and actions from a single input field.
- **Categorized results** — Results are grouped under headings: Repos, Skills, Modules, Presets, Actions.
- **Fuzzy matching** — Search matches against names, tags, commands, and descriptions.
- **One-click actions** — Select a repo to open it in a new session, a skill to insert its command, a module to send its content, a preset to install its plugins, or Settings to open the Settings page.
- **Visual icons** — Repos show a square icon, skills show a slash (`/`), modules show a diamond, presets show their emoji icon.

---

## Repository Browser

The initial screen (when no session is active) shows a browsable list of repositories.

- **Grouped by owner** — Repositories are organized under their owner/organization name with sticky section headers.
- **Repo metadata** — Each repo shows its name, description, and tags.
- **Clone status** — Cloned repos show a branch icon; remote-only repos show a remote icon.
- **Clone on demand** — Clicking a remote repo triggers cloning with a loading indicator, then opens a session once ready.

---

## Slash-Command Skills

Skills are slash commands that expand into templated prompts sent to Claude.

- **Skill menu** — Click the terminal icon in the input bar to see a dropdown of available skills, grouped by Global and Repo-specific.
- **Skill expansion** — Typing a slash command (e.g., `/my-skill fix the bug`) expands the command into the skill's full template content. The `$ARGUMENTS` placeholder is replaced with any text after the command.
- **Display text** — When a skill is expanded, the original short command is shown in the chat as the user message, while the full expansion is sent to Claude behind the scenes.
- **Repo-specific skills** — Repositories can define their own skills in `.claude/skills/` directories, which appear automatically when that repo's session is active.
- **Discoverable** — Skills appear in the command palette, the skill menu, and the skill browser.

---

## Automated Workflows

Codekin can run scheduled coding-agent sessions (Claude Code, Codex or OpenCode) against repositories to produce structured reports — code reviews, security audits, coverage assessments, and more.

- **Scheduled runs** — Workflows are triggered by per-repo cron schedules. Each run creates a dedicated session in its own git worktree (never the shared checkout), sends the workflow prompt, waits for output, and saves the result as a dated Markdown file committed to the repo.
- **Built-in workflow types**:
  - `code-review.daily` — Daily review of code quality, bugs, security, and test gaps
  - `security-audit.weekly` — Weekly scan for vulnerabilities, hardcoded secrets, and auth issues
  - `complexity.weekly` — Weekly analysis of large files, complex functions, and coupling problems
  - `coverage.daily` — Daily test coverage assessment with uncovered file list and test proposals
  - `comment-assessment.daily` — Daily audit of comment quality, documentation gaps, and outdated comments
  - `dependency-health.daily` — Daily check for outdated packages, CVEs, and abandoned dependencies
  - `docs-audit.weekly` — Weekly audit of documentation accuracy, staleness, and coverage
  - `commit-review` — Event-driven review of the most recent commit for correctness, security, and performance
  - `repo-health.weekly` — Weekly repository health assessment covering dead code, TODOs, config drift, license compliance, and git hygiene
  - `pr-review` — Event-driven review of pull requests, posting findings directly to the PR as review comments (see [PR Review Automation](#pr-review-automation))
- **Per-repo overrides** — Any workflow's prompt can be customized for a specific repo by placing a `.codekin/workflows/{kind}.md` file in the repo. The override prompt replaces the global one at run time.
- **MD-based definitions** — Workflow types are defined as Markdown files with YAML frontmatter in `server/workflows/`. New workflow types can be added by dropping a `.md` file there — no code changes needed.
- **Staleness check** — Workflows accept a `sinceTimestamp` parameter; if no commits have been made since the last run, the workflow is skipped automatically.
- **Auto-committed reports** — Output is saved to a configurable directory within the repo (e.g. `.codekin/reports/code-review/`, `.codekin/reports/security/`) and committed with a configurable message.

- **Activity-aware trigger engine** — Scheduled runs pass through gates before they start: catch-up policy, repo activity tier (dormant repos are held), single-flight, and change detection (no new commits since the last successful run). Every fire or hold is recorded in a trigger log.
- **Automations view** — Scheduled workflows, loops and Agent Joe's runs appear together at `/automations`, with a needs-attention banner.

See [docs/WORKFLOWS.md](./WORKFLOWS.md) for the full workflow definition format, frontmatter field reference, trigger engine details, and instructions for writing per-repo overrides.

---

## Loops

Loops run a coding agent toward a stated outcome until deterministic acceptance criteria pass, a human decision is needed, or a budget runs out.

- **Recipes** — A recipe states the outcome, evaluators and budgets. Codekin ships CI Autorepair, Coverage Increase and Dependency Upgrade recipes (`server/loops/`).
- **Deterministic evaluators** — Your own build, test and lint commands judged by exit code, plus diff policy (size caps, forbidden paths, secret scan), required artifacts, and remote CI checks.
- **Independent review** — A rubric reviewer on a *different* provider than the maker reviews the diff before it lands. Human sign-off steps are optional.
- **Durable and steerable** — Every transition is an append-only event. Runs survive server restarts and can be paused, resumed, steered, forked from a checkpoint, or cancelled.
- **Finalize** — Codekin itself commits the verified tree and, per the recipe, pushes and opens a PR. There is no auto-merge.

See [docs/LOOPS.md](./LOOPS.md) for the full reference.

---

## PR Review Automation

Codekin automatically reviews pull requests by responding to GitHub webhook events. When a PR is opened, updated, or marked ready for review, a Claude session is spawned to analyze the diff and post findings directly to the PR.

- **Event-driven** — Triggered by `pull_request` webhook events (opened, synchronize, reopened, ready_for_review). No polling or manual invocation required.
- **Inline and summary comments** — Claude posts a summary comment (updated in place on subsequent pushes) and individual inline code comments for specific findings.
- **Per-PR context cache** — Prior review context is cached per PR so subsequent reviews (after new commits) are faster and more informed. Cache is archived on merge, deleted on close.
- **Session superseding** — If a new push arrives while a review session is running, the old session is cancelled and a new one starts with the latest diff.
- **Controlled by the PR Review automation** — Add a PR Review automation for a repo (Automations → Add) to review its PRs. The automation's agent, model and custom prompt are used for the review session; pausing or deleting it stops reviews for that repo, and a paused maintenance plan holds it. Repos without one are not reviewed. Until the first PR Review automation is saved, every repo the webhook reports is reviewed with the default agent, as before.
- **Prompt resolution** — The review instructions come from the automation's custom prompt → repo-level `.codekin/pr-review-prompt.md` → global `~/.codekin/pr-review-prompt.md` → built-in default.
- **Concurrency control** — Maximum concurrent PR review sessions is configurable (default 3, can be raised in `~/.codekin/webhook-config.json`).
- **Cleanup on close/merge** — When a PR is closed, active sessions are killed and the context cache is archived (merged) or deleted (abandoned).

See [docs/GITHUB-WEBHOOKS-SPEC.md#pr-review-implementation](./GITHUB-WEBHOOKS-SPEC.md#pr-review-implementation) for architecture details, configuration, and operational notes.

---

## Agent Joe Orchestrator

Agent Joe is an always-on AI orchestrator that supervises delegated work until verified changes are ready for review, keeps a task list per repo, manages repo automations, and — when you ask it to — maintains a repo.

- **Work with Joe from a repo session** — Start a message with `@Joe`, or use the composer's **Ask Joe** action. The composer shows the recipient before you send ("To Agent Joe — the coding agent won't see this") and returns to the coding agent afterwards. Joe receives the repo, branch, recent conversation and linked tasks, and answers in the same conversation, attributed to Joe. Joe's exchanges never reach the session's coding agent.
- **Tasks** — The sidebar's **Tasks** entry is the global view of delegated work, with an attention badge for decisions and reviews. It has a per-repo overview (including maintained and paused repos), sections for Needs your decision, Ready for review, Running, Queued, To do and Closed, and **New task**. Decision cards offer Joe's recommendation, one-click options and a free-text answer; review cards show the PR, verified commit and verification detail with Accept or Request changes. A task shows as **Queued** until an attempt is actually running.
- **Milestones in the conversation** — For work started from a session, Joe posts task cards back into it when work is accepted, needs a decision, is blocked, or is ready for review. A decision answered in the chat or in Tasks resolves in both places.
- **Hand over and take back** — Each session's menu has **Hand over to Joe**. While Joe controls a session, a "Supervised by Agent Joe · Task: …" banner shows and ordinary messages pause (`@Joe` still works). **Take back control** stops any further Joe instructions to that session, including ones already queued. Joe can take over only on an explicit `@Joe` request in that session.
- **Activity log** — Joe's own transcript is a read-only activity log at `/joe`, opened from Tasks. It holds Joe's approval prompts and its harness, model and permission settings. There is no separate Joe chat.
- **Harness choice** — Joe runs on Claude Code, Codex or OpenCode (not Grok Build or Gemini CLI yet). The first-run setup in Tasks asks for a harness; the choice persists and can be changed in the activity log. Automatic startup is opt-in and requires a saved choice. Child sessions inherit Joe's harness and model unless explicitly overridden; a different child harness uses its own default model.
- **Child sessions** — Joe spawns up to 5 concurrent child sessions in their own worktrees, each with a focused task, a dedicated branch and a working-time budget. A child counts as complete only when its PR or pushed branch points at its verified commit. Children inherit Joe's permission mode.
- **Repo automations** — Joe discovers, creates, updates, disables and removes repo workflow automations through typed tools, backed by the same service as the Automations view. Changes are revisioned (a stale edit is rejected), retries apply once, and every change is recorded with its reason and origin. Joe distinguishes changing *when* a workflow runs (configuration) from changing *what* it does (a definition change, delegated to a coding session and validated before it counts as active).
- **Explicit maintenance** — A repo is maintained only when you enable a maintenance plan; Joe never infers it from past work. See [Repo Maintenance](#repo-maintenance).
- **Audit report triage** — Reads reports from `.codekin/reports/` across managed repositories, evaluates findings by severity and relevance, and turns the ones you approve into tasks.
- **Permissions** — Joe's composer has the same permission-mode picker as session chats. Joe starts in `acceptEdits` with a read-only inspection allowlist (file reads, `rg`, `git log/diff/status`, `gh pr view`, …) and no write tools: it delegates code changes to child sessions.
- **Configurable agent name** — The orchestrator's display name can be customized in settings.
- **Self-improving memory** — Maintains a persistent memory system (`~/.codekin/orchestrator/`) with user profile, repo registry, decision history, and daily journals, used to restore context across restarts.
- **Learned trust escalation** — Starts by asking permission for every action. As the user repeatedly approves similar actions, Agent Joe earns autonomy — progressing from ASK (explicit approval) to NOTIFY+DO (acts with notification) to SILENT (acts and logs).

See [docs/ORCHESTRATOR-SPEC.md](./ORCHESTRATOR-SPEC.md) for the orchestrator architecture, [docs/JOE-TASKS-SPEC.md](./JOE-TASKS-SPEC.md) for the task model, and [docs/JOE-REPO-COLLABORATION-MAINTENANCE-SPEC.md](./JOE-REPO-COLLABORATION-MAINTENANCE-SPEC.md) for session collaboration, automation management and maintenance.

---

## Repo Maintenance

A maintenance plan is an explicit, reviewable mandate for Joe to look after one repo.

- **Responsibilities** — Each responsibility links to existing repo automations that provide its checks (there is no second scheduler) and has a scope, a response policy, a task limit, and a list of changes that always need a decision. Policies: **Notify** (record and surface the finding), **Propose work** (create a task you must start), **Investigate** (diagnose and recommend), **Implement** (a bounded fix through a verified PR). No policy grants merge, deploy or host-operation authority.
- **You decide** — Joe can propose responsibilities and pause maintenance. Only you can enable, resume, turn off, or change accepted responsibilities. **Review & enable** shows the resulting mandate and lets you choose which existing automations to adopt into the plan.
- **Evidence-based health** — Health comes from the linked automations' actual runs. Labels: *Joe maintaining*, *Maintenance starting* (no evidence yet), *Maintenance needs attention*, *Maintenance paused*, *Not maintained*. Missing, stale, held, disabled or failing checks never count as healthy, and an enabled plan with no enabled responsibilities needs attention.
- **Maintenance view** — Open it from the indicator under a maintained repo in the sidebar (e.g. "Joe maintaining · 2 running · 1 needs you"), or at `/maintenance/<repo>`. It shows each responsibility with its checks' status, last success and next run; the managed automations; current actions; recent activity; and permissions.
- **Pause without losing settings** — Pause and off stop new governed checks and task dispatch; running work finishes. Adopted automations keep their own enabled setting, so resume restores them as they were. Independent automations are unaffected, and **Run independently** hands an adopted one back. The Automations list marks adopted automations.
- **Observation → bounded action** — Each finished check is recorded once as *Check completed*, *No changes* or *Check failed*. Joe then triages it under the responsibility's policy and limits, and records the outcome in the activity feed.

---

## Deployment Monitoring

Codekin can watch the apps you deploy and the machine it runs on, using cheap deterministic probes with no model in the sampling path.

- **Probes** — `http` (status, latency against a learned p95, TLS expiry and protocol, security headers), `pm2`, `disk`, `log` (error-pattern rate) and `host` (memory, load, pending security updates, reboot required).
- **Breaches become signals** — Only state transitions (ok → breached, breached → ok) notify Agent Joe, through the durable signal queue.
- **Auto-diagnosis** — With `autoDiagnose` enabled, a breach spawns a diagnostic child that writes an incident report as a PR. It never restarts services or changes the host.
- **Weekly host digest** — A summary of host health is delivered to Agent Joe when a host probe is configured.

See [docs/DEPLOYMENTS.md](./DEPLOYMENTS.md) for the registry format and API.

---

## Git Worktrees

Sessions can be isolated in dedicated git worktree directories, preventing concurrent sessions from interfering with each other's working trees.

- **Per-session worktrees** — Each session can run in its own worktree, keeping file changes isolated from other sessions and the main working directory.
- **Isolation is enforced** — A session that asked for a worktree only ever starts in its verified worktree. If creating it fails, the session offers Retry instead of falling back to the shared checkout. Retries never remove uncommitted files or unique commits.
- **Mid-session creation** — Worktrees can be created during an active session. The session's full context is preserved across the migration.
- **Worktree name indicator** — The input toolbar displays the current worktree name when a session is running in a worktree.
- **On by default** — New sessions start in their own worktree. Turn this off in **Settings → Sessions**; an explicit choice is kept.
- **Archive keeps the work** — Archiving a session keeps its worktree and branch, so it can be resumed later with its files intact. Removing the worktree is a separate, explicit action in the archived sessions panel.

---

## Modules

Modules are reusable blocks of context or instructions that can be sent to Claude in one click.

- **Module browser** — Click the book icon in the sidebar to browse available modules.
- **Global and repo-specific** — Modules can be defined globally or per-repository.
- **One-click send** — Click a module to send its full content as a user message wrapped in `[Module: name]` markers.
- **Use cases** — Modules are useful for sending coding guidelines, project context, or recurring instructions without retyping them.

---

## Plugin Presets

Pre-configured bundles of plugins for common development stacks.

- **Available presets**:
  - **TS/React** — TypeScript LSP + GitHub + Commit commands
  - **Python** — Pyright LSP + GitHub + Commit commands
  - **Rust** — rust-analyzer LSP + GitHub + Commit commands
  - **Full Stack** — TypeScript + Python LSPs + GitHub + Commit commands + PR review toolkit
- **One-click install** — Click a preset to send sequential `/plugin install` commands for all its plugins.
- **Preset browser** — Accessible from the packages icon in the sidebar. Shows preset name, description, icon, and plugin count.

---

## File Uploads & Attachments

Files can be attached to messages and sent to Claude for analysis.

- **Drag and drop** — Drag files anywhere onto the chat window. A drop zone overlay appears with an upload icon.
- **Paste from clipboard** — Paste images directly from the clipboard (Ctrl+V / Cmd+V).
- **File picker** — Click the paperclip icon in the input bar to open a native file picker. Multiple files can be selected.
- **Pending file chips** — Selected files appear as removable chips above the input textarea, showing truncated filenames with an `×` button.
- **Upload progress** — A status banner shows "Uploading files..." during upload and "Upload failed: ..." on error.
- **Server-side handling** — Files are uploaded via `/api/upload` on the main server and stored in `~/.codekin/screenshots/` (configurable via `SCREENSHOTS_DIR`). The returned file paths are prepended to the user's message as `[Attached files: /path/to/file]`.

---

## Activity Indicators

The UI provides multiple visual cues about what Claude is doing.

- **Activity label** — A text label above the input bar shows Claude's current activity:
  - "Writing..." — Claude is streaming text output.
  - "Running Bash..." / "Running Read..." — Claude is executing a specific tool.
  - "Thinking: [summary]" — Claude is thinking, with a summary of the thinking content.
  - "Thinking..." — Claude is processing but no summary is available yet.
- **Thinking indicator** — Three bouncing dots with "Thinking..." text appear at the bottom of the chat when Claude is processing between content blocks.
- **Connection status dot** — A colored dot in the bottom of the sidebar shows: green (connected), amber (connecting/reconnecting), red (disconnected).
- **Pulsing dots** — Active tools, waiting sessions, and in-progress tasks all show animated pulsing gold dots.

---

## Session Persistence & Recovery

Sessions survive server restarts and browser refreshes.

- **Disk persistence** — All session metadata (ID, name, working directory, Claude session ID, output history, auto-approved tools) is persisted to `~/.codekin/sessions.json`. Persistence is debounced to avoid excessive I/O.
- **Output history** — Each session stores up to 2000 messages of output history on the server. When a client joins a session, the last 500 messages are sent as an output buffer for immediate replay.
- **Context rebuilding** — When Claude's process needs to restart, the session's output history is converted to a natural language context summary and fed to the new Claude process as a system prompt, allowing it to resume where it left off.
- **Rejoin on reload** — The active session ID is saved with your preferences on the server, so refreshing the page (or opening Codekin on another device) rejoins the last active session.

---

## Auto-Restart & Stall Detection

Codekin includes resilience features to handle process failures and stalls.

- **Auto-restart** — If Claude's process exits unexpectedly, it automatically restarts up to 3 times. After 3 consecutive restarts, a 5-minute cooldown period begins before the restart counter resets.
- **Stall detection** — If no output is received from Claude for 5 minutes, a stall warning system message is displayed to the user.
- **User-initiated stop** — While the agent works, the composer shows a **Stop** button; `Esc`, `Ctrl+C` (nothing selected) or sending a bare `stop` / `cancel` do the same. The turn ends at once, the transcript notes "Stopped", and auto-restart is suppressed; the next message restarts the agent and resumes the conversation.
- **Restart notification** — A yellow system message indicates when Claude has been auto-restarted.

---

## Tool Approval Registry

A per-session registry that remembers which tools and commands have been approved.

- **Auto-approved tools** — Tools and Bash command patterns that have been "Always Allowed" are stored per-session.
- **Persistent across restarts** — The registry is saved to disk as part of the session data.
- **Granular control** — Approvals are specific to tool name and command pattern, not blanket approvals.

---

## Settings & Configuration

Settings is a full page at `/settings/<section>`, with a section list on the left (desktop) or a list-then-detail layout (mobile). Sections are grouped by what they apply to:

| Group | Sections | Shown |
|---|---|---|
| Account | Profile, Security (2FA, passkeys, device linking), Appearance | Profile and Security in hosted mode only |
| Workspace | Workspace, Members, Machines | hosted mode |
| This machine | Connection, Sessions, Permissions, Webhooks | when a machine is reachable |
| Platform | Accounts | hosted-mode operator only |

- **Saves immediately** — Every setting saves as you change it, except the access token, which has an explicit Verify/Save.
- **Authentication token** — Enter your Codekin token under **Settings → Connection**. It is validated in real time with a checkmark (valid) or cross (invalid) indicator.
- **Stored on the server** — Preferences (theme, new-session defaults, layout, starred docs, queued drafts) live on the Codekin server (`/api/settings/prefs`), so they follow you across browsers and devices. Only the auth token stays in the browser. On app.codekin.ai, the workspace you last opened and the machine a reload reconnects to are stored per user on the relay (`PUT /api/me/preferences`, returned by `/api/me`), so they follow you across devices too. Values from older versions are moved from `localStorage` to the server on first load.
- **Auto-open** — **Settings → Connection** opens automatically on first visit when no token is configured.
- **Quick settings** — The theme can also be switched from the sidebar theme menu and the command palette without visiting Settings.

---

## Color Themes

Nine themes: Dark, Light, Midnight, Paper, High Contrast, Solarized Light, Dracula, Gruvbox and Matrix.

- **Color only** — Themes change colors. Fonts, type scale, spacing, radii and density are the same in every theme.
- **Contrast-checked** — Each theme is tested against contrast floors.
- **Where to switch** — **Settings → Appearance**, the sidebar theme menu, or the command palette. The choice is stored with your other preferences on the server.

---

## Changes Panel (Diff & Review)

A right-hand panel that shows the changes in the current session's checkout, lets you leave review comments for the agent, and shows the status of the branch's pull request.

- **Toggle** — Open/close via the **Changes** toolbar button (shown whenever the session has something to review) or `Ctrl+Shift+D` / `Cmd+Shift+D`.
- **Side-by-side layout** — The panel opens alongside the chat (both visible). On mobile, it opens as a full-screen overlay.
- **Scope selector** — `All task changes` (everything the branch changes since it left its base: commits, edits and new files), `Committed`, `Uncommitted`, `Staged` and `Unstaged`. The branch views compare against the merge base, and the base can be changed.
- **Uncommitted markers** — In the task views, files that also have uncommitted edits are marked.
- **Review comments** — Comment on specific diff lines. Comments collect in a tray and are sent to the agent together as one prompt.
- **Pull request card** — A read-only card with the PR link, base ← head, draft/open/merged state, CI checks and review decision. It says when local work differs from what was checked (unpushed commits, uncommitted edits), and shows unknown states (no `gh`, rate limited, errors) as unknown, never as passing. There are no merge controls.
- **Pinned file list** — Changed files grouped by folder, with a status marker (`M`, `A`, `D`, `R`), `+N −M` counts and a filter. Drag to resize the list (96–520px); the height is saved with your preferences.
- **One file at a time** — Below the list, one file's syntax-highlighted unified diff, with previous/next, an `n / N` counter, copy path, and `J`/`K` to move between files. On narrow panels the diff uses a single gutter; on phones the list folds into a file switcher.
- **Discard changes** — Discard all changes or per-file via `git restore`. An inline confirmation names any new files that will be deleted. Available in the uncommitted, staged and unstaged scopes; the branch views are read-only.
- **Auto-refresh** — The diff panel refreshes automatically after `Edit`, `Write`, or file-mutating `Bash` tool calls (debounced 500ms). No polling.
- **Resizable** — Drag the left edge to resize (280px–600px). Width is saved with your preferences on the server.
- **Large diff handling** — Files with >300 changed lines are collapsed by default. Diffs exceeding 2 MB are truncated with a banner.
- **Branch indicator** — Shows the current branch name, or `detached at <sha>` in detached HEAD state.
- **Summary line** — Total files changed, insertions, and deletions displayed in the toolbar.

---

## Docs Browser

Browse and read Markdown files from any connected repository, rendered as rich text directly in the main content area.

- **Entry point** — Hover over a repo in the sidebar to reveal a document icon. Click it to open the file picker.
- **File picker** — A dropdown listing all `.md` files in the repo. `CLAUDE.md` and `README.md` are pinned to the top. Files nested more than 3 directories deep or in hidden directories are excluded.
- **Rich rendering** — Markdown is rendered with full GFM support (tables, task lists, strikethrough, autolinks) using `marked` and sanitized with `DOMPurify`. Fenced code blocks are syntax-highlighted via `highlight.js`.
- **Raw toggle** — Switch between rendered and raw source views via the `[Raw]` button in the nav bar.
- **Inline editing** — The input bar remains visible while viewing a doc. With an active session, you can ask Claude to edit the currently viewed file. The view re-fetches automatically after edits.
- **Nav bar** — Shows a `← Back` button, the file path (`repoName / path.md`), and the raw toggle. Clicking Back or pressing `Escape` returns to the previous view.
- **REST API** — `GET /api/docs?repo=<path>` lists markdown files; `GET /api/docs/file?repo=<path>&file=<relPath>` returns file content. Path traversal is guarded server-side.

---

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+K` / `Cmd+K` | Open command palette |
| `Ctrl+Shift+D` / `Cmd+Shift+D` | Toggle diff viewer panel |
| `Enter` | Send message |
| `Shift+Enter` | Insert newline in input |
| `Escape` (in the composer, while the agent works) | Stop the agent's current turn |
| `Ctrl+C` (in the composer, nothing selected, while the agent works) | Stop the agent's current turn |
| `Escape` | Close dropdowns, modals, diff panel, docs browser |

---

## Authentication & Security

- **Token-based auth** — The WebSocket connection and REST API are authenticated using a shared token (generated with `openssl rand -hex 32`).
- **Authelia integration** — The production deployment sits behind Authelia for user authentication at the nginx layer.
- **CORS configuration** — The `CORS_ORIGIN` environment variable controls the allowed origin (defaults to `http://localhost:5173`; must be set explicitly in production).
- **Disabled state** — When no token is configured, the chat area shows an overlay prompting the user to configure their token. Input is disabled.
- **Logout** — A logout button in the sidebar redirects to the Authelia logout endpoint.

---

## Hosted Access & Workspaces

The hosted app at [app.codekin.ai](https://app.codekin.ai) reaches the Codekin server on your own computer through an outbound relay connection. Coding agents, credentials and repositories stay on your computer. You can also run the relay yourself; see [docs/SELF-HOSTED-RELAY.md](./SELF-HOSTED-RELAY.md).

- **Install and pair** — A one-use install command (valid for 10 minutes) installs Codekin, pairs the computer and starts its service. No inbound port is opened.
- **Workspaces and roles** — Invite people into a workspace by link, with owner, admin, member or viewer roles. Invitation links are single-use, bound to the invited GitHub account or verified email, and expire after 7 days.
- **Two-factor authentication** — Sign-in is with GitHub, plus an authenticator app or a passkey. 2FA is required for owners and admins, and a workspace can require it for everyone. Recovery codes are available.
- **Device linking and passkeys** — Bring a phone onto your account by scanning a QR code, then sign in on it with a passkey.
- **Session sharing** — Share a session with another member, with per-user access presets.
- **Machine oversight** — Owners and admins see every machine in the workspace and can remove it; they cannot drive another member's sessions without a share.

See [docs/OPERATIONS.md](./OPERATIONS.md#hosted-relay) for operating the relay.

---

## Architecture Overview

```
Browser (React SPA)
  ↕ WebSocket + REST
nginx (port 443, HTTPS)
  ├── /      → Static files (web root)
  └── /cc/   → Codekin server (port 32352) — WebSocket + REST + uploads
                    ↕
               Claude Code CLI
               (spawned per-session with stream-json format)
```

### Services

| Service | Port | Role |
|---|---|---|
| nginx | 443 | Reverse proxy, SSL termination, Authelia auth |
| Codekin server | 32352 | Session management, Claude process lifecycle, real-time streaming, file uploads, repository listing |

### Technology Stack

| Layer | Technology |
|---|---|
| Frontend | React, Vite, TailwindCSS 4, TypeScript |
| Backend | Node.js, Express, ws (WebSocket) |
| CLI | Claude Code with stream-json protocol |
| Auth | Authelia + token-based |
| Proxy | nginx with SSL (Let's Encrypt) |
| Fonts | Inconsolata (monospace), Lato (sans-serif) |
