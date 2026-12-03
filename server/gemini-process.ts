/**
 * Manages a Gemini CLI session via `gemini --acp` — the Agent Client
 * Protocol. The protocol core (handshake, turns, approvals, replay) is
 * AcpProcess; this file is Gemini's dialect.
 *
 * Behaviour verified against gemini-cli 0.71.1 (docs/GEMINI-CLI-INTEGRATION.md).
 * The ones that shape this adapter:
 * - Folder trust: in an untrusted folder Gemini refuses every mode but
 *   `default` and drops all MCP servers (Canvas included). Codekin passes
 *   `--skip-trust`, which trusts the session's working directory for that
 *   process only — choosing the folder in Codekin is the act of trust.
 * - All four modes (default, autoEdit, plan, yolo) switch live with
 *   `session/set_mode`, which errors on an unknown or refused mode.
 * - A denied tool does not end the turn: the model sees the rejection and
 *   continues, as with Claude.
 * - Plan mode is enforced by Gemini itself: writes fail by policy and shell
 *   commands are not run.
 * - `session/load` resets the session to Gemini's default model, so the
 *   chosen model is re-applied after every load.
 *
 * Auth: Gemini signs in from the user's own settings (`security.auth.
 * selectedType` in ~/.gemini/settings.json) or GEMINI_API_KEY. Codekin never
 * calls ACP `authenticate`: Gemini deletes the cached Google login when the
 * method differs from the saved one, and rewrites the user's settings.
 */

import { spawn, type ChildProcess } from 'child_process'
import { createInterface } from 'readline'
import { homedir } from 'os'
import { isCanvasMcpTool, type AcpStdioMcpServer } from './canvas-mcp-config.js'
import type { CodingProvider } from './coding-process.js'
import { buildHarnessEnv } from './harness-env.js'
import type { PermissionMode, SessionUsage } from './types.js'
import { ACP_PROTOCOL_VERSION, AcpProcess, type AcpCommand } from './acp-process.js'
import {
  type AcpMessage,
  type AcpModelInfo,
  type AcpToolCall,
  type NormalizedTool,
  isYoloMode,
  modelsFromState,
  resultForStopReason,
} from './acp-wire.js'
import {
  describeGeminiError,
  geminiModeIdFor,
  isGeminiAuthError,
  isGeminiNoise,
  normalizeGeminiTool,
  summarizeGeminiThought,
  usageFromGeminiResult,
} from './gemini-acp.js'

export const GEMINI_BINARY = process.env.GEMINI_BINARY || 'gemini'

/** Oldest gemini-cli this adapter is verified against (`--acp`, live `session/set_mode`). */
export const GEMINI_MIN_VERSION = '0.71.0'

export const GEMINI_INSTALL_HINT = 'npm install -g @google/gemini-cli@latest, then run `gemini` once to sign in with Google (or set GEMINI_API_KEY)'

/** ACP server args. `--skip-trust` is required — see the file header. */
export function geminiAcpArgs(addDirs: string[] = []): string[] {
  const args = ['--acp', '--skip-trust']
  for (const dir of addDirs) args.push('--include-directories', dir)
  return args
}

/** Whether a `gemini --version` string meets GEMINI_MIN_VERSION. */
export function geminiVersionSupported(version: string): boolean {
  const m = version.match(/(\d+)\.(\d+)\.(\d+)/)
  if (!m) return false
  const want = GEMINI_MIN_VERSION.split('.').map(Number)
  const have = [Number(m[1]), Number(m[2]), Number(m[3])]
  for (let i = 0; i < 3; i++) {
    if (have[i] !== want[i]) return have[i] > want[i]
  }
  return true
}

// ---------------------------------------------------------------------------
// Model discovery
// ---------------------------------------------------------------------------

let modelCache: { models: AcpModelInfo[]; fetchedAt: number } | null = null
const MODEL_CACHE_TTL_MS = 10 * 60 * 1000

/**
 * List Gemini models by starting a short-lived `gemini --acp` and reading the
 * `models` state from a `session/new` response. Reflects what the host's
 * Gemini install offers; needs working auth, since session/new signs in.
 * Returns an empty list on any failure. Cached for 10 minutes.
 */
export async function fetchGeminiModels(): Promise<{ models: AcpModelInfo[] }> {
  if (modelCache && Date.now() - modelCache.fetchedAt < MODEL_CACHE_TTL_MS) {
    return { models: modelCache.models }
  }
  return new Promise((resolve) => {
    let settled = false
    const done = (models: AcpModelInfo[]) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { proc.kill('SIGTERM') } catch { /* already dead */ }
      if (models.length > 0) modelCache = { models, fetchedAt: Date.now() }
      resolve({ models })
    }
    const timer = setTimeout(() => { done([]) }, 30_000)

    // The home directory is a neutral cwd: no repository's settings or
    // context files load into the listing session.
    const cwd = homedir()
    let proc: ChildProcess
    try {
      proc = spawn(GEMINI_BINARY, geminiAcpArgs(), { cwd, env: buildHarnessEnv(), stdio: ['pipe', 'pipe', 'ignore'] })
    } catch {
      clearTimeout(timer)
      resolve({ models: [] })
      return
    }
    proc.on('error', () => { done([]) })
    proc.on('close', () => { done([]) })
    proc.stdin?.on('error', () => { done([]) })

    const send = (msg: Record<string, unknown>) => {
      try { proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n') } catch { done([]) }
    }
    const rl = createInterface({ input: proc.stdout! })
    rl.on('line', (line) => {
      let msg: AcpMessage
      try { msg = JSON.parse(line) as AcpMessage } catch { return }
      if (msg.id === 1) {
        if (msg.error) return done([])
        send({ id: 2, method: 'session/new', params: { cwd, mcpServers: [] } })
      } else if (msg.id === 2) {
        done(msg.error ? [] : modelsFromState((msg.result as { models?: unknown } | undefined)?.models))
      }
    })
    send({ id: 1, method: 'initialize', params: { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {} } })
  })
}

/** Reset the model cache (test helper). */
export function clearGeminiModelCache(): void {
  modelCache = null
}

// ---------------------------------------------------------------------------
// GeminiProcess
// ---------------------------------------------------------------------------

export interface GeminiProcessOptions {
  /** Codekin session ID (internal tracking). */
  sessionId?: string
  /** Gemini's native session ID (for session/load) — returned by getSessionId(). */
  geminiSessionId?: string
  /** Gemini model ID (e.g. 'gemini-3.1-pro-preview', or 'auto'). Omit to use the CLI default. */
  model?: string
  /** Additional environment variables (CODEKIN_SESSION_ID, scoped tokens, …). */
  extraEnv?: Record<string, string>
  /** Codekin permission mode — see geminiModeIdFor() for the mapping. */
  permissionMode?: PermissionMode
  /** MCP servers Codekin adds to the session (ACP `mcpServers`, e.g. Canvas). */
  mcpServers?: AcpStdioMcpServer[]
  /** Folders attached to the session, passed as `--include-directories`. */
  addDirs?: string[]
}

export class GeminiProcess extends AcpProcess {
  readonly provider: CodingProvider = 'gemini'
  protected readonly label = 'Gemini'
  protected readonly approvalIdPrefix = 'gemini-approval-'

  private readonly addDirs: string[]
  private lastModeError = ''

  constructor(workingDir: string, opts?: GeminiProcessOptions) {
    super(workingDir, { ...opts, nativeSessionId: opts?.geminiSessionId })
    this.addDirs = opts?.addDirs ?? []
  }

  protected command(): AcpCommand {
    return { binary: GEMINI_BINARY, args: geminiAcpArgs(this.addDirs), env: buildHarnessEnv(this.extraEnv) }
  }

  protected spawnFailureMessage(err: NodeJS.ErrnoException): string {
    return err.code === 'ENOENT'
      ? `Gemini CLI not found — install it with: ${GEMINI_INSTALL_HINT}`
      : `Failed to start Gemini CLI: ${err.message}`
  }

  protected authFailureMessage(): string {
    return 'Gemini is not signed in. Run `gemini` once on the host to sign in with Google, or set a valid GEMINI_API_KEY.'
  }

  protected isAuthError(message: string): boolean {
    return isGeminiAuthError(message)
  }

  protected describeError(message: string): string {
    return describeGeminiError(message)
  }

  protected normalizeTool(call: AcpToolCall): NormalizedTool {
    return normalizeGeminiTool(call)
  }

  protected async applyModel(model: string): Promise<void> {
    await this.request('session/set_model', { sessionId: this.nativeSessionId, modelId: model })
  }

  /** `session/set_mode` errors on a refused mode, so its result is the acknowledgement. */
  protected async applyMode(mode: PermissionMode | undefined): Promise<boolean> {
    if (!this.nativeSessionId) return false
    try {
      await this.request('session/set_mode', { sessionId: this.nativeSessionId, modeId: geminiModeIdFor(mode) })
      this.lastModeError = ''
      return true
    } catch (err) {
      this.lastModeError = err instanceof Error ? err.message : String(err)
      return false
    }
  }

  protected modeNotConfirmedMessage(mode: PermissionMode | undefined): string | null {
    const modeId = geminiModeIdFor(mode)
    if (modeId === 'default') return null
    const reason = this.lastModeError ? ` (${this.lastModeError})` : ''
    const consequence = modeId === 'plan'
      ? 'edits will still be denied by Codekin'
      : 'Gemini will ask before running tools'
    return `Gemini did not accept the "${modeId}" mode${reason} — ${consequence}.`
  }

  protected canSwitchModeLive(): boolean {
    return true
  }

  protected isAlwaysApprove(mode: PermissionMode | undefined): boolean {
    return isYoloMode(mode)
  }

  /** Codekin's own Canvas tools only write to this session's Canvas: allow them without a prompt. */
  protected isAutoAllowed(tool: NormalizedTool): boolean {
    return isCanvasMcpTool(tool.name)
  }

  protected isNoise(update: Record<string, unknown>): boolean {
    return isGeminiNoise(update)
  }

  protected summarizeThought(text: string): string {
    return summarizeGeminiThought(text)
  }

  protected usageFromResult(result: unknown): SessionUsage | null {
    return usageFromGeminiResult(result)
  }

  protected resultForStopReason(stopReason: unknown): { text: string; isError: boolean } {
    return resultForStopReason(stopReason, 'Gemini')
  }
}
