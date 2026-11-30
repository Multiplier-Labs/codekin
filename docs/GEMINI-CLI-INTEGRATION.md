# Gemini CLI integration

Codekin runs [Gemini CLI](https://github.com/google-gemini/gemini-cli) as a
coding harness beside Claude Code, Codex, OpenCode and Grok Build. Like Grok,
Gemini speaks the Agent Client Protocol (ACP), so both share one process core
(`server/acp-process.ts`). Gemini's own behaviour lives in
`server/gemini-process.ts` and `server/gemini-acp.ts`.

## Requirements

- **Gemini CLI 0.71.0 or newer.** Older releases lack `--acp` and live mode
  switching; Codekin reports them as not installed so the health view shows
  the upgrade command.

  ```bash
  npm install -g @google/gemini-cli@latest
  ```

- **A way to sign in**, configured in Gemini itself:
  - Google login: run `gemini` once on the host and choose *Log in with
    Google*. Gemini caches the login in `~/.gemini/oauth_creds.json`.
  - API key: set `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) in the environment the
    Codekin server runs in.
  - Vertex AI: `GOOGLE_GENAI_USE_VERTEXAI=true` plus the usual
    `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` / credentials.
  - An API gateway: `GOOGLE_GEMINI_BASE_URL` (passed through to Gemini).

  Gemini uses the method saved in `~/.gemini/settings.json`
  (`security.auth.selectedType`), falling back to `GEMINI_API_KEY`. Codekin
  never calls ACP `authenticate` itself: when the requested method differs
  from the saved one, Gemini deletes the cached Google login and rewrites the
  user's settings.

  An invalid API key in the server's environment shows up as "Gemini rejected
  the API key" on the first message. Fix the key, or remove it and sign in
  with Google.

`GEMINI_BINARY` overrides the binary path. `GEMINI_CLI_HOME` moves Gemini's
config directory, as it does for the CLI itself.

## Project instructions (`AGENTS.md`, `CLAUDE.md`)

Gemini reads `GEMINI.md` by default. To give Gemini sessions the same project
rules as the other harnesses, add the other file names to your user settings
(`~/.gemini/settings.json`):

```json
{
  "context": {
    "fileName": ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]
  }
}
```

Codekin does not write this for you, because it would change how Gemini
behaves outside Codekin. (Gemini 0.71's system settings overlays,
`GEMINI_CLI_SYSTEM_SETTINGS_PATH` and `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`, did
not take effect in testing, so they are not used.)

## Folder trust

Gemini's folder trust is on by default. In a folder it doesn't trust, Gemini:

- refuses every approval mode except `default` ("Cannot enable privileged
  approval modes in an untrusted folder"),
- drops all MCP servers, including the Codekin Canvas server, and
- refuses headless (`-p`) runs outright.

Codekin starts Gemini with `--skip-trust`, which trusts the session's working
directory for that process only; nothing is saved to Gemini's trusted-folder
list. Choosing the folder in Codekin is the act of trust, the same as for the
Claude Code CLI, which Codekin also runs without its interactive trust prompt.

## Permission modes

| Codekin mode | Gemini mode | What happens |
| --- | --- | --- |
| Ask (`default`) | `default` | Edits, shell commands and MCP tools ask Codekin; reads and searches run without asking. |
| Accept edits (`acceptEdits`) | `autoEdit` | File edits run without asking; shell commands and MCP tools ask. |
| Plan (`plan`) | `plan` | Gemini refuses writes by policy and does not run shell commands. Codekin also denies edit requests itself. |
| Bypass (`bypassPermissions`, `dangerouslySkipPermissions`) | `yolo` | Gemini runs every tool without asking. |

All modes switch on a live session (`session/set_mode`); no restart is needed.

Approvals reach Codekin's normal prompt with Codekin tool names: `Bash` (with
the exact command), `Write`/`Edit` (with the file path), `Read`, `Grep`,
`Glob`, and `mcp__<server>__<tool>` for MCP tools. Codekin's own Canvas tools
are allowed without a prompt.

**"Always allow" is remembered by Codekin, not Gemini.** Gemini's own
"allow for this session" option covers more than the one command (allowing
`echo one` also allowed `echo two` in testing), so Codekin always answers
Gemini with *allow once* and applies its own pattern-based approvals.

A denied tool does not end the turn: Gemini sees the rejection and carries
on, as Claude does.

## Sessions, models and folders

- **Models** come from Gemini itself (`GET /api/gemini/models`, read from an
  ACP `session/new`), including `auto`, which lets Gemini route between its
  Pro and Flash models. Model switches apply to the live session.
- **Resume** uses ACP `session/load`. Gemini replays the conversation; Codekin
  drops the replay, since it already has the transcript. Loading resets
  Gemini to its default model, so Codekin re-applies the chosen one.
- **Attached folders** are passed as `--include-directories`, so attaching a
  folder restarts the Gemini process (as for Claude and Codex).
- **Move to a folder** starts a new Gemini conversation in the new folder,
  carrying a handoff summary. Gemini stores sessions per project directory,
  so a session can't follow its folder.
- **Handoff** reads Gemini's chat files
  (`~/.gemini/tmp/<project>/chats/session-<timestamp>-<id>.jsonl`, or `.json`
  from older releases), mapping the working directory to `<project>` through
  `~/.gemini/projects.json`.
- **Session naming and handoff summaries** can use Gemini after the other
  harnesses: `gemini -p` in plan mode, reading the prompt from stdin.

## Not yet supported

- Agent Joe, its delegated sessions, workflows and loops do not offer Gemini
  yet. Unattended permission behaviour and Joe's MCP access still need
  verifying, as they did for Grok.
- Attachments are passed as file paths for Gemini's own tools to read. Gemini
  accepts images directly over ACP, but Codekin doesn't send them that way yet.

## How this was verified

Behaviour above was verified against gemini-cli 0.71.1 by driving the real CLI
over ACP. Model responses came from a scripted stand-in for the Gemini API
(`GOOGLE_GEMINI_BASE_URL`), because permissions, modes, trust, MCP loading,
session storage and the wire format are all decided by the CLI, not the model.
The unit tests use message shapes captured from those runs.
