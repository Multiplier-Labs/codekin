/**
 * The harness registry — one self-describing definition per coding agent.
 *
 * Before this, adding a harness meant editing a dozen sites: an if/else
 * process factory in session-lifecycle, three hand-rolled probe blocks in
 * ws-server, scattered install hints, and a capabilities object nothing
 * read. Each definition now carries its own metadata, environment probe, and
 * process factory; the boot probes and the spawn path iterate/dispatch over
 * the registry. Adding harness #4 is one entry here plus its adapter.
 *
 * Claude remains the fallback for sessions with no recorded provider —
 * that is persisted-data compatibility, not preference.
 */

import { execFileSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import type { CodingProcess, CodingProvider } from './coding-process.js'
import type { Session } from './types.js'
import { ClaudeProcess } from './claude-process.js'
import { OpenCodeProcess } from './opencode-process.js'
import { CodexProcess } from './codex-process.js'
import { GROK_BINARY, GrokProcess } from './grok-process.js'
import { GEMINI_BINARY, GEMINI_INSTALL_HINT, GeminiProcess, geminiVersionSupported } from './gemini-process.js'
import { CLAUDE_BINARY } from './config.js'
import { jsonParse } from './json-parse.js'
import { acpCanvasMcpServer, CANVAS_CLAUDE_TOOLS, canvasMcpServerPath, claudeCanvasMcpConfig, codexCanvasMcpArgs } from './canvas-mcp-config.js'

export interface HarnessProbe {
  /** The CLI exists and responds to --version. */
  available: boolean
  version: string
  /**
   * Auth detected (API key, subscription, or stored login). A false here is
   * a heuristic, not ground truth — callers warn, they don't block.
   */
  authenticated: boolean
}

export interface CreateProcessContext {
  sessionId: string
  extraEnv: Record<string, string>
  /** Session allowlist merged with the repo approval registry (consumed by Claude today). */
  mergedAllowedTools: string[]
}

export interface OneShotOptions {
  prompt: string
  systemPrompt?: string
  /** Prefer a small/cheap model where the harness lets us pick one. */
  fast?: boolean
}

/** A fully-resolved one-shot invocation: binary + args + what to pipe to stdin. */
export interface OneShotCommand {
  binary: string
  args: string[]
  stdin: string
  /**
   * Text the executor writes to a private temp file whose path is appended as
   * the final arg. For CLIs that only take a prompt path: `/dev/stdin` is not
   * an option, because Node's stdio pipes are socketpairs and opening one by
   * path fails with ENXIO.
   */
  promptFile?: string
}

export interface HarnessDefinition {
  id: CodingProvider
  label: string
  /** Shell command that installs/fixes the harness — shown in health surfaces and logs. */
  installHint: string
  /** Probe the host once at boot: binary presence, version, auth state. */
  probe(): HarnessProbe
  /** Build (but do not start) the session's process. */
  createProcess(session: Session, ctx: CreateProcessContext): CodingProcess
  /**
   * Resolve a non-interactive single-prompt invocation (session naming,
   * handoff distillation — see utility-agent.ts). Pure: callers execute it.
   */
  oneShotCommand(opts: OneShotOptions): OneShotCommand
}

function tryVersion(binary: string): string | null {
  try {
    return execFileSync(binary, ['--version'], { timeout: 5000 }).toString().trim()
  } catch {
    return null
  }
}

const claude: HarnessDefinition = {
  id: 'claude',
  label: 'Claude Code',
  installHint: 'npm install -g @anthropic-ai/claude-code, then run `claude` once to sign in',
  probe() {
    const version = tryVersion(CLAUDE_BINARY)
    if (version === null) return { available: false, version: '', authenticated: false }
    // API key env wins; otherwise ask the CLI (covers subscription/OAuth auth).
    let authenticated = !!(process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_API_KEY)
    if (!authenticated) {
      try {
        const auth = jsonParse(execFileSync(CLAUDE_BINARY, ['auth', 'status'], { timeout: 5000 }).toString()) as Record<string, unknown>
        authenticated = !!auth.loggedIn
      } catch {
        // auth status probe failed — report unauthenticated, callers only warn
      }
    }
    return { available: true, version, authenticated }
  },
  oneShotCommand(opts) {
    const args = ['-p', '--max-turns', '1', '--tools', '']
    if (opts.systemPrompt) args.push('--system-prompt', opts.systemPrompt)
    if (opts.fast) args.push('--model', 'haiku')
    return { binary: CLAUDE_BINARY, args, stdin: opts.prompt }
  },
  createProcess(session, ctx) {
    const canvasServer = canvasMcpServerPath()
    return new ClaudeProcess(session.workingDir, {
      sessionId: session.claudeSessionId || undefined,
      extraEnv: ctx.extraEnv,
      model: session.model,
      effort: session.effort,
      permissionMode: session.permissionMode,
      // A recorded CLI session id means a JSONL exists — --resume continues it
      // (--session-id would collide with the existing file).
      resume: !!session.claudeSessionId,
      allowedTools: canvasServer ? [...ctx.mergedAllowedTools, ...CANVAS_CLAUDE_TOOLS] : ctx.mergedAllowedTools,
      addDirs: session.addDirs,
      ...(canvasServer ? { mcpConfig: claudeCanvasMcpConfig(canvasServer) } : {}),
    })
  },
}

const opencode: HarnessDefinition = {
  id: 'opencode',
  label: 'OpenCode',
  installHint: 'install the OpenCode CLI (opencode.ai)',
  probe() {
    const version = tryVersion(process.env.OPENCODE_BINARY || 'opencode')
    // OpenCode brokers provider auth itself; binary presence is the whole probe.
    return version === null
      ? { available: false, version: '', authenticated: false }
      : { available: true, version, authenticated: true }
  },
  oneShotCommand(opts) {
    // `opencode run --pure` prints the reply and loads no plugins. It has no
    // separate system-prompt channel, so the system prompt leads the message.
    const text = opts.systemPrompt ? `${opts.systemPrompt}\n\n${opts.prompt}` : opts.prompt
    return { binary: process.env.OPENCODE_BINARY || 'opencode', args: ['run', '--pure', text], stdin: '' }
  },
  createProcess(session, ctx) {
    // Recent assistant text already shown to the user — lets the resumed
    // process skip re-emitting messages during missed-history hydration.
    const recentOutputText = session.outputHistory
      .filter((m): m is { type: 'output'; data: string } => m.type === 'output')
      .slice(-100)
      .map((m) => m.data)
      .join('')
    return new OpenCodeProcess(session.workingDir, {
      sessionId: ctx.sessionId,
      opencodeSessionId: session.claudeSessionId || undefined,
      model: session.model,
      extraEnv: ctx.extraEnv,
      permissionMode: session.permissionMode,
      recentOutputText,
    })
  },
}

const codex: HarnessDefinition = {
  id: 'codex',
  label: 'Codex',
  installHint: 'install the Codex CLI, then run `codex login`',
  probe() {
    const version = tryVersion(process.env.CODEX_BINARY || 'codex')
    if (version === null) return { available: false, version: '', authenticated: false }
    const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')
    const authenticated = existsSync(join(codexHome, 'auth.json')) || !!process.env.OPENAI_API_KEY
    return { available: true, version, authenticated }
  },
  oneShotCommand(opts) {
    // `codex exec` reads instructions from stdin when no prompt argument is
    // given. No system-prompt channel either — it leads the piped text.
    const text = opts.systemPrompt ? `${opts.systemPrompt}\n\n${opts.prompt}` : opts.prompt
    return { binary: process.env.CODEX_BINARY || 'codex', args: ['exec'], stdin: text }
  },
  createProcess(session, ctx) {
    return new CodexProcess(session.workingDir, {
      sessionId: ctx.sessionId,
      codexThreadId: session.claudeSessionId || undefined,
      model: session.model,
      effort: session.effort,
      extraEnv: ctx.extraEnv,
      permissionMode: session.permissionMode,
      addDirs: session.addDirs,
      extraArgs: codexCanvasArgs(),
    })
  },
}

/** The Canvas MCP server for Codex sessions, when it is built. */
function codexCanvasArgs(): string[] {
  const path = canvasMcpServerPath()
  return path ? codexCanvasMcpArgs(path) : []
}

const grok: HarnessDefinition = {
  id: 'grok',
  label: 'Grok',
  installHint: 'curl -fsSL https://x.ai/cli/install.sh | bash, then run `grok login` (or set XAI_API_KEY)',
  probe() {
    const version = tryVersion(GROK_BINARY)
    if (version === null) return { available: false, version: '', authenticated: false }
    // Existence only — never read the credential file's contents.
    const grokHome = process.env.GROK_HOME || join(homedir(), '.grok')
    const authenticated = existsSync(join(grokHome, 'auth.json')) || !!process.env.XAI_API_KEY
    return { available: true, version, authenticated }
  },
  oneShotCommand(opts) {
    // Headless and read-only: no edit/shell tools, a single model round, and
    // no update check. There is no system-prompt channel, so it leads the text.
    const text = opts.systemPrompt ? `${opts.systemPrompt}\n\n${opts.prompt}` : opts.prompt
    return {
      binary: GROK_BINARY,
      args: ['--no-auto-update', '--output-format', 'plain', '--tools', 'read_file', '--max-turns', '1', '--prompt-file'],
      stdin: '',
      promptFile: text,
    }
  },
  createProcess(session, ctx) {
    const canvasServer = canvasMcpServerPath()
    return new GrokProcess(session.workingDir, {
      sessionId: ctx.sessionId,
      grokSessionId: session.claudeSessionId || undefined,
      model: session.model,
      effort: session.effort,
      extraEnv: ctx.extraEnv,
      permissionMode: session.permissionMode,
      mcpServers: canvasServer ? [acpCanvasMcpServer(canvasServer, ctx.extraEnv)] : [],
    })
  },
}

/** Small, fast model for one-shot utility prompts (session naming, handoff distillation). */
const GEMINI_FAST_MODEL = 'gemini-3.5-flash-lite'

/** Gemini's config directory (`$GEMINI_CLI_HOME/.gemini`, default `~/.gemini`). */
function geminiDir(): string {
  return join(process.env.GEMINI_CLI_HOME || homedir(), '.gemini')
}

/**
 * Whether Gemini has a way to sign in: an API key or Vertex env, a cached
 * Google login, or an auth method chosen in the user's settings. Existence
 * checks only — the credential file is never read.
 */
function geminiAuthConfigured(): boolean {
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_USE_VERTEXAI === 'true') return true
  const dir = geminiDir()
  if (existsSync(join(dir, 'oauth_creds.json'))) return true
  try {
    const settings = jsonParse(readFileSync(join(dir, 'settings.json'), 'utf-8')) as { security?: { auth?: { selectedType?: unknown } } }
    return typeof settings.security?.auth?.selectedType === 'string'
  } catch {
    return false
  }
}

const gemini: HarnessDefinition = {
  id: 'gemini',
  label: 'Gemini',
  installHint: GEMINI_INSTALL_HINT,
  probe() {
    const version = tryVersion(GEMINI_BINARY)
    // Older releases lack `--acp` and live mode switching; treat them as
    // missing so health surfaces show the upgrade hint.
    if (version === null || !geminiVersionSupported(version)) return { available: false, version: version ?? '', authenticated: false }
    return { available: true, version, authenticated: geminiAuthConfigured() }
  },
  oneShotCommand(opts) {
    // Headless and read-only: `-p` with the prompt on stdin (`-p` appends to
    // stdin), plan mode so no edit or shell tool runs, and plain text out.
    // --skip-trust: Gemini refuses headless runs in an untrusted folder.
    // No system-prompt channel either — it leads the piped text.
    const text = opts.systemPrompt ? `${opts.systemPrompt}\n\n${opts.prompt}` : opts.prompt
    const args = ['-p', ' ', '--skip-trust', '--approval-mode', 'plan', '-o', 'text']
    if (opts.fast) args.push('-m', GEMINI_FAST_MODEL)
    return { binary: GEMINI_BINARY, args, stdin: text }
  },
  createProcess(session, ctx) {
    const canvasServer = canvasMcpServerPath()
    return new GeminiProcess(session.workingDir, {
      sessionId: ctx.sessionId,
      geminiSessionId: session.claudeSessionId || undefined,
      model: session.model,
      extraEnv: ctx.extraEnv,
      permissionMode: session.permissionMode,
      mcpServers: canvasServer ? [acpCanvasMcpServer(canvasServer, ctx.extraEnv)] : [],
      addDirs: session.addDirs,
    })
  },
}

// Order matters: utility-agent.ts tries harnesses in this order for session
// naming and handoff distillation, so the newest harness goes last.
export const HARNESSES: readonly HarnessDefinition[] = [claude, opencode, codex, grok, gemini]

/** Resolve a provider to its definition. Claude is the persisted-data fallback. */
/**
 * Harnesses told about attached folders at spawn (Claude `--add-dir`, Codex
 * writable roots, Gemini `--include-directories`), so attaching restarts
 * them. Grok and OpenCode go through their approval prompt instead.
 */
export function takesDirsAtSpawn(provider: CodingProvider | undefined): boolean {
  return (provider ?? 'claude') === 'claude' || provider === 'codex' || provider === 'gemini'
}

export function getHarness(provider: CodingProvider | undefined): HarnessDefinition {
  return HARNESSES.find((h) => h.id === provider) ?? claude
}
