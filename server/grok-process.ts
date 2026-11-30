/**
 * Manages a Grok Build session via `grok agent stdio` — the Agent Client
 * Protocol (ACP). The protocol core (handshake, turns, approvals, replay) is
 * AcpProcess; this file is Grok's dialect.
 *
 * Behaviour verified against grok 1.0.44 (docs/GROK-BUILD-INTEGRATION-SPEC.md
 * § Spike results). The ones that shape this adapter:
 * - Claude hooks from ~/.claude/settings.json run inside Grok by default, and
 *   Codekin's global PreToolUse hook pre-approves tools there — bypassing
 *   ACP approvals entirely. The child is always spawned with
 *   GROK_CLAUDE_HOOKS_ENABLED=false so approvals flow through ACP only.
 * - A rejected permission ends the turn (stopReason `cancelled`).
 * - `session/set_mode` returns `{}` even for unknown ids; the
 *   `current_mode_update` notification is the real acknowledgement.
 * - Always-approve is `_meta.yoloMode` on session/new or /load, so crossing it
 *   restarts the process.
 *
 * Auth: the host must be signed in (`grok login`) or have XAI_API_KEY set.
 * Grok stores its own credentials; Codekin never reads them.
 */

import { spawn, type ChildProcess } from 'child_process'
import { createInterface } from 'readline'
import { isCanvasMcpTool, type AcpStdioMcpServer } from './canvas-mcp-config.js'
import type { CodingProvider } from './coding-process.js'
import { buildHarnessEnv } from './harness-env.js'
import type { PermissionMode, SessionUsage } from './types.js'
import { ACP_PROTOCOL_VERSION, AcpProcess, type AcpCommand } from './acp-process.js'
import type { AcpMessage, AcpToolCall, NormalizedTool } from './acp-wire.js'
import {
  type GrokModelInfo,
  grokModeIdFor,
  isYoloMode,
  modelsFromState,
  normalizeGrokTool,
  resultForStopReason,
  sessionMetaForMode,
  usageFromPromptResult,
} from './grok-acp.js'

export const GROK_BINARY = process.env.GROK_BINARY || 'grok'

/** How long to wait for `current_mode_update` after `session/set_mode`. */
const MODE_ACK_TIMEOUT_MS = 5_000

/**
 * Environment for a Grok child: the shared harness env plus the settings the
 * integration depends on. Applied after extraEnv so a session can't undo them.
 */
export function grokChildEnv(extraEnv: Record<string, string> = {}): Record<string, string> {
  return buildHarnessEnv({ ...extraEnv, GROK_CLAUDE_HOOKS_ENABLED: 'false' })
}

// ---------------------------------------------------------------------------
// Model discovery
// ---------------------------------------------------------------------------

let modelCache: { models: GrokModelInfo[]; fetchedAt: number } | null = null
const MODEL_CACHE_TTL_MS = 10 * 60 * 1000

/**
 * List Grok models by spawning a short-lived `grok agent stdio` and reading
 * the model state from its `initialize` response. Reflects what the host's
 * login allows. Returns an empty list when the binary is missing or the
 * handshake fails. Cached for 10 minutes.
 */
export async function fetchGrokModels(): Promise<{ models: GrokModelInfo[] }> {
  if (modelCache && Date.now() - modelCache.fetchedAt < MODEL_CACHE_TTL_MS) {
    return { models: modelCache.models }
  }
  return new Promise((resolve) => {
    let settled = false
    const done = (models: GrokModelInfo[]) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { proc.kill('SIGTERM') } catch { /* already dead */ }
      if (models.length > 0) modelCache = { models, fetchedAt: Date.now() }
      resolve({ models })
    }
    const timer = setTimeout(() => { done([]) }, 20_000)

    let proc: ChildProcess
    try {
      proc = spawn(GROK_BINARY, ['agent', '--no-leader', 'stdio'], { env: grokChildEnv(), stdio: ['pipe', 'pipe', 'ignore'] })
    } catch {
      clearTimeout(timer)
      resolve({ models: [] })
      return
    }
    proc.on('error', () => { done([]) })
    proc.on('close', () => { done([]) })
    proc.stdin?.on('error', () => { done([]) })

    const rl = createInterface({ input: proc.stdout! })
    rl.on('line', (line) => {
      let msg: AcpMessage
      try { msg = JSON.parse(line) as AcpMessage } catch { return }
      if (msg.id !== 1) return
      const state = (msg.result as { _meta?: { modelState?: unknown } } | undefined)?._meta?.modelState
      done(modelsFromState(state))
    })
    try {
      proc.stdin!.write(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {} },
      }) + '\n')
    } catch {
      done([])
    }
  })
}

/** Reset the model cache (test helper). */
export function clearGrokModelCache(): void {
  modelCache = null
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface GrokProcessOptions {
  /** Codekin session ID (internal tracking). */
  sessionId?: string
  /** Grok's native session ID (for session/load) — returned by getSessionId(). */
  grokSessionId?: string
  /** Grok model ID (e.g. 'grok-4.7'). Omit to use the CLI default. */
  model?: string
  /** Reasoning effort (one of the model's `reasoning_effort` options). Omit to use the model default. */
  effort?: string
  /** Additional environment variables (CODEKIN_SESSION_ID, scoped tokens, …). */
  extraEnv?: Record<string, string>
  /** Codekin permission mode — see grok-acp.ts for the mapping. */
  permissionMode?: PermissionMode
  /** MCP servers Codekin adds to the session (ACP `mcpServers`, e.g. Canvas). */
  mcpServers?: AcpStdioMcpServer[]
}

// ---------------------------------------------------------------------------
// GrokProcess
// ---------------------------------------------------------------------------

export class GrokProcess extends AcpProcess {
  readonly provider: CodingProvider = 'grok'
  protected readonly label = 'Grok'
  protected readonly approvalIdPrefix = 'grok-approval-'

  private effort?: string
  /** Model id → its default effort, from initialize's model state (stands in for "Default"). */
  private defaultEfforts = new Map<string, string>()
  /** Resolvers waiting for the next current_mode_update. */
  private modeWaiters: Array<(modeId: string) => void> = []

  constructor(workingDir: string, opts?: GrokProcessOptions) {
    super(workingDir, { ...opts, nativeSessionId: opts?.grokSessionId })
    this.effort = opts?.effort
  }

  protected command(): AcpCommand {
    return { binary: GROK_BINARY, args: ['agent', '--no-leader', 'stdio'], env: grokChildEnv(this.extraEnv) }
  }

  protected spawnFailureMessage(err: NodeJS.ErrnoException): string {
    return err.code === 'ENOENT'
      ? 'Grok Build CLI not found — install it with: curl -fsSL https://x.ai/cli/install.sh | bash'
      : `Failed to start Grok Build CLI: ${err.message}`
  }

  protected authFailureMessage(): string {
    return 'Grok is not authenticated. Run `grok login` on the host (or set XAI_API_KEY).'
  }

  protected normalizeTool(call: AcpToolCall): NormalizedTool {
    return normalizeGrokTool(call)
  }

  protected sessionMeta(): Record<string, unknown> | undefined {
    return sessionMetaForMode(this.permissionMode)
  }

  protected onInitializeResult(init: unknown): void {
    const state = (init as { _meta?: { modelState?: unknown } } | undefined)?._meta?.modelState
    for (const m of modelsFromState(state)) {
      if (m.defaultEffort) this.defaultEfforts.set(m.id, m.defaultEffort)
    }
  }

  protected async applyModel(model: string): Promise<void> {
    await this.request('session/set_config_option', { sessionId: this.nativeSessionId, configId: 'model', value: model })
  }

  /** Effort lives on the native session and survives session/load, so set it whenever one is chosen. */
  protected async afterSessionStarted(): Promise<void> {
    if (this.effort) await this.applyEffort(this.effort)
  }

  /**
   * Set the native session's reasoning effort. Grok rejects a level the
   * current model doesn't offer (e.g. xhigh on grok-4.5) with -32602; that is
   * reported and the session keeps its previous level.
   */
  private async applyEffort(effort: string): Promise<void> {
    if (!this.nativeSessionId) return
    try {
      await this.request('session/set_config_option', { sessionId: this.nativeSessionId, configId: 'reasoning_effort', value: effort })
    } catch (err) {
      if (!this.alive) return
      this.emit('error', `Grok rejected reasoning effort "${effort}" (${err instanceof Error ? err.message : String(err)}) — keeping the current level.`)
    }
  }

  /**
   * Change the reasoning effort without a restart: Grok switches the live
   * session via set_config_option and applies it from the next turn.
   * Clearing (undefined) selects the model's advertised default, since Grok
   * has no "unset" for the option.
   */
  setEffort(effort: string | undefined): void {
    this.effort = effort
    if (!this.ready || !this.alive) return
    const level = effort ?? (this.currentModel ? this.defaultEfforts.get(this.currentModel) : undefined)
    if (level) void this.applyEffort(level)
  }

  /** Send session/set_mode and wait for Grok's current_mode_update acknowledgement. */
  protected async applyMode(mode: PermissionMode | undefined): Promise<boolean> {
    if (!this.nativeSessionId) return false
    const modeId = grokModeIdFor(mode)
    const ack = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.modeWaiters = this.modeWaiters.filter(w => w !== waiter)
        resolve(false)
      }, MODE_ACK_TIMEOUT_MS)
      const waiter = (current: string) => {
        if (current !== modeId) return
        clearTimeout(timer)
        this.modeWaiters = this.modeWaiters.filter(w => w !== waiter)
        resolve(true)
      }
      this.modeWaiters.push(waiter)
    })
    try {
      await this.request('session/set_mode', { sessionId: this.nativeSessionId, modeId })
    } catch {
      return false
    }
    return ack
  }

  protected modeNotConfirmedMessage(mode: PermissionMode | undefined): string | null {
    return mode === 'plan' ? 'Grok did not confirm plan mode — edits will still be denied by Codekin.' : null
  }

  /** Plan ↔ ask switch in place; crossing always-approve (set only at new/load) restarts. */
  protected canSwitchModeLive(from: PermissionMode | undefined, to: PermissionMode): boolean {
    return isYoloMode(from) === isYoloMode(to)
  }

  protected isAlwaysApprove(mode: PermissionMode | undefined): boolean {
    return isYoloMode(mode)
  }

  /**
   * Codekin's own Canvas tools only write to this session's Canvas: allow
   * them once, without a prompt (Grok wraps MCP calls in use_tool).
   */
  protected isAutoAllowed(tool: NormalizedTool): boolean {
    return tool.name === 'use_tool' && typeof tool.input.tool_name === 'string' && isCanvasMcpTool(tool.input.tool_name)
  }

  protected handleOtherUpdate(update: Record<string, unknown>): void {
    if (update.sessionUpdate !== 'current_mode_update') return
    const modeId = update.currentModeId
    if (typeof modeId === 'string') for (const w of [...this.modeWaiters]) w(modeId)
  }

  protected usageFromResult(result: unknown): SessionUsage | null {
    return usageFromPromptResult(result)
  }

  protected resultForStopReason(stopReason: unknown): { text: string; isError: boolean } {
    return resultForStopReason(stopReason)
  }
}
