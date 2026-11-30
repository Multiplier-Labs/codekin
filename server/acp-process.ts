/**
 * Shared process core for harnesses that speak the Agent Client Protocol
 * (ACP): JSON-RPC 2.0 over stdin/stdout, newline-delimited.
 *
 * Lifecycle: initialize → session/new (or session/load) → session/prompt per
 * turn, with `session/update` notifications streaming the turn and
 * agent→client `session/request_permission` requests for tool approvals.
 * The `session/prompt` response ends the turn. `session/load` replays history
 * as `session/update` notifications before its response; those are dropped
 * (Codekin already holds the transcript).
 *
 * Each agent (GrokProcess, GeminiProcess) supplies its dialect through the
 * protected hooks: how to spawn it, how its tool calls map to Codekin tool
 * names, how models and permission modes are applied, and which updates are
 * its own extensions.
 */

import { spawn, type ChildProcess } from 'child_process'
import { createInterface, type Interface } from 'readline'
import { existsSync } from 'fs'
import { EventEmitter } from 'events'
import { randomUUID } from 'crypto'
import type { AcpStdioMcpServer } from './canvas-mcp-config.js'
import type { ClaudeProcessEvents } from './claude-process.js'
import type { CodingProcess, CodingProvider } from './coding-process.js'
import { resolveAttachmentPath } from './attachment-paths.js'
import { summarizeToolInput } from './tool-labels.js'
import type { PermissionMode, SessionUsage } from './types.js'
import {
  type AcpMessage,
  type AcpPermissionOption,
  type AcpToolCall,
  type NormalizedTool,
  pickPermissionOption,
  planEntriesToTasks,
  summarizeThought,
  toolContentPaths,
  toolContentText,
} from './acp-wire.js'

/** ACP protocol version this adapter speaks. */
export const ACP_PROTOCOL_VERSION = 1

/** Default timeout for client→agent requests other than session/prompt. */
const RPC_TIMEOUT_MS = 60_000

/** How long the agent has to finish the handshake before it is stopped. */
const STARTUP_TIMEOUT_MS = 60_000

/** Max tool output forwarded to the transcript per tool call. */
const TOOL_OUTPUT_LIMIT = 2_000

export interface AcpProcessOptions {
  /** Codekin session ID (internal tracking). */
  sessionId?: string
  /** The agent's native session ID (for session/load) — returned by getSessionId(). */
  nativeSessionId?: string
  /** Model ID. Omit to use the agent's default. */
  model?: string
  /** Additional environment variables (CODEKIN_SESSION_ID, scoped tokens, …). */
  extraEnv?: Record<string, string>
  /** Codekin permission mode — each dialect maps it to the agent's modes. */
  permissionMode?: PermissionMode
  /** MCP servers Codekin adds to the session (ACP `mcpServers`, e.g. Canvas). */
  mcpServers?: AcpStdioMcpServer[]
}

/** How to start the agent's ACP server. */
export interface AcpCommand {
  binary: string
  args: string[]
  env: Record<string, string>
}

interface PendingRequest {
  resolve: (result: unknown) => void
  reject: (err: Error) => void
  method: string
  timer: ReturnType<typeof setTimeout> | null
}

interface OpenTool {
  name: string
  input: Record<string, unknown>
  content?: unknown
}

type SessionState = { sessionId?: string; models?: { currentModelId?: string } } | undefined

export abstract class AcpProcess extends EventEmitter<ClaudeProcessEvents> implements CodingProcess {
  abstract readonly provider: CodingProvider

  // -------------------------------------------------------------------------
  // Dialect hooks
  // -------------------------------------------------------------------------

  /** Display name in messages ("Grok", "Gemini"). */
  protected abstract readonly label: string
  /** Prefix for synthesized approval request IDs surfaced via control_request. */
  protected abstract readonly approvalIdPrefix: string
  /** Binary, args, and environment for the child. */
  protected abstract command(): AcpCommand
  /** Message for a spawn failure (ENOENT → install hint). */
  protected abstract spawnFailureMessage(err: NodeJS.ErrnoException): string
  /** Message when the agent reports it is not signed in. */
  protected abstract authFailureMessage(): string
  /** Map an agent tool call to a Codekin tool name and input. */
  protected abstract normalizeTool(call: AcpToolCall): NormalizedTool
  /** Switch the native session's model. Throws when the agent rejects it. */
  protected abstract applyModel(model: string): Promise<void>
  /** Put the native session into the agent mode for a Codekin mode. Resolves false when not confirmed. */
  protected abstract applyMode(mode: PermissionMode | undefined): Promise<boolean>
  /** Whether a mode change can be applied to the live process (false → caller restarts it). */
  protected abstract canSwitchModeLive(from: PermissionMode | undefined, to: PermissionMode): boolean
  /** Whether a mode means the agent approves everything itself. */
  protected abstract isAlwaysApprove(mode: PermissionMode | undefined): boolean
  /** Per-turn usage from a `session/prompt` result. */
  protected abstract usageFromResult(result: unknown): SessionUsage | null
  /** Map a stop reason to Codekin's `result` event. */
  protected abstract resultForStopReason(stopReason: unknown): { text: string; isError: boolean }

  /** `_meta` sent with session/new and session/load. */
  protected sessionMeta(): Record<string, unknown> | undefined { return undefined }
  /** Read anything the dialect needs from the `initialize` result. */
  protected onInitializeResult(init: unknown): void { void init }
  /** Session-level settings applied after the model (Grok: reasoning effort). */
  protected async afterSessionStarted(): Promise<void> {}
  /** Error to show when applyMode() did not confirm the session's mode, or null to stay quiet. */
  protected modeNotConfirmedMessage(mode: PermissionMode | undefined): string | null { void mode; return null }
  /** Tool calls answered "allow" without asking the user (e.g. Codekin's own Canvas tools). */
  protected isAutoAllowed(tool: NormalizedTool, call: AcpToolCall): boolean { void tool; void call; return false }
  /** Updates that are agent bookkeeping, not part of the transcript. */
  protected isNoise(update: Record<string, unknown>): boolean { void update; return false }
  /** Updates the core does not handle (mode acks, usage meters, …). */
  protected handleOtherUpdate(update: Record<string, unknown>): void { void update }
  /** Short status line for streamed reasoning. */
  protected summarizeThought(text: string): string { return summarizeThought(text) }
  /** Whether an error message means the agent is not signed in. */
  protected isAuthError(message: string): boolean {
    return /unauthori[sz]ed|not.*(logged|signed).*in|authenticat/i.test(message)
  }
  /** Turn a raw agent error message into something readable. */
  protected describeError(message: string): string { return message }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  private proc: ChildProcess | null = null
  private rl: Interface | null = null
  protected alive = false
  protected ready = false
  private readonly codekinSessionId: string
  protected nativeSessionId: string | null
  protected readonly workingDir: string
  protected model?: string
  /** Model the native session is on once initialized. */
  protected currentModel?: string
  protected readonly extraEnv: Record<string, string>
  protected permissionMode?: PermissionMode
  private readonly mcpServers: AcpStdioMcpServer[]

  private startupTimer: ReturnType<typeof setTimeout> | null = null
  private killTimer: ReturnType<typeof setTimeout> | null = null
  private stderrTail = ''

  private _spawnFailed = false
  private _authFailed = false
  private _receivedOutput = false

  // JSON-RPC state
  private nextRpcId = 1
  private pending = new Map<number, PendingRequest>()
  /** Synthesized approval requestId → the agent's JSON-RPC request id and offered options. */
  private approvals = new Map<string, { rpcId: number | string; options: AcpPermissionOption[] }>()

  /** True between sending session/load and its response — replayed history is dropped. */
  private replaying = false

  // Per-turn state
  private turnActive = false
  private queuedMessages: string[] = []
  private openTools = new Map<string, OpenTool>()
  private thoughtBuffer = ''
  private emittedThought = false

  constructor(workingDir: string, opts?: AcpProcessOptions) {
    super()
    this.workingDir = workingDir
    this.codekinSessionId = opts?.sessionId || randomUUID()
    this.nativeSessionId = opts?.nativeSessionId || null
    this.model = opts?.model
    this.extraEnv = opts?.extraEnv || {}
    this.permissionMode = opts?.permissionMode
    this.mcpServers = opts?.mcpServers ?? []
  }

  start(): void {
    if (this.proc) return

    if (!existsSync(this.workingDir)) {
      this.emit('error', `Working directory does not exist: ${this.workingDir}`)
      process.nextTick(() => this.emit('exit', 1, null))
      return
    }

    this.alive = true
    const { binary, args, env } = this.command()
    this.proc = spawn(binary, args, { cwd: this.workingDir, env, stdio: ['pipe', 'pipe', 'pipe'] })

    this.proc.on('error', (err: NodeJS.ErrnoException) => {
      this._spawnFailed = true
      this.alive = false
      this.emit('error', this.spawnFailureMessage(err))
      this.cleanupTimers()
      this.emit('exit', 1, null)
    })

    // EPIPE on a closed child arrives as a stream 'error' event; unlistened,
    // Node would re-raise it and take the server down.
    this.proc.stdin?.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE') return
      this.emit('error', `Failed to write to ${this.label}: ${err.message}`)
    })

    this.proc.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-2000)
    })

    this.rl = createInterface({ input: this.proc.stdout! })
    this.rl.on('line', (line) => { this.handleLine(line) })

    this.proc.on('close', (code, signal) => {
      const wasAlive = this.alive
      // Exiting before the handshake finished (bad flag, old CLI, crash):
      // the pending initialize rejects after `alive` is cleared, so report it here.
      if (wasAlive && !this.ready && this.stderrTail.trim()) {
        this.emit('error', `${this.label} exited during startup (code ${code ?? signal}) — stderr: ${this.stderrTail.trim().slice(-300)}`)
      }
      this.alive = false
      this.ready = false
      this.cleanupTimers()
      for (const [, req] of this.pending) {
        if (req.timer) clearTimeout(req.timer)
        req.reject(new Error(`${this.label} exited before responding to ${req.method}`))
      }
      this.pending.clear()
      this.approvals.clear()
      if (wasAlive && this.turnActive) {
        this.turnActive = false
        this.closeOpenTools('Interrupted')
        this.emit('result', `${this.label} exited unexpectedly mid-turn`, true)
      }
      this.emit('exit', code, signal as string | null)
    })

    this.startupTimer = setTimeout(() => {
      this.startupTimer = null
      if (this.alive && !this.ready) {
        this.emit('error', `${this.label} failed to initialize within 60 seconds${this.stderrTail ? ` — stderr: ${this.stderrTail.slice(-300)}` : ''}`)
        this.stop()
      }
    }, STARTUP_TIMEOUT_MS)

    void this.initialize().catch((err: Error) => {
      if (!this.alive) return
      const msg = err.message || String(err)
      if (this.isAuthError(msg)) {
        this._authFailed = true
        this.emit('error', this.authFailureMessage())
      } else {
        this.emit('error', `${this.label} initialization failed: ${this.describeError(msg)}`)
      }
      this.stop()
    })
  }

  private async initialize(): Promise<void> {
    const init = await this.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      // Advertise nothing we don't implement: without fs/terminal client
      // capabilities, the agent runs its own tools in-process.
      clientCapabilities: {},
    }) as { protocolVersion?: unknown } | undefined
    this.onInitializeResult(init)
    if (init?.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new Error(`unsupported ACP protocol version ${JSON.stringify(init?.protocolVersion)} (Codekin speaks ${ACP_PROTOCOL_VERSION})`)
    }

    const meta = this.sessionMeta()
    const base = { cwd: this.workingDir, mcpServers: this.mcpServers, ...(meta ? { _meta: meta } : {}) }
    let session: SessionState
    if (this.nativeSessionId) {
      session = await this.loadOrStartFresh(base)
    } else {
      session = await this.request('session/new', base) as SessionState
      if (typeof session?.sessionId === 'string') this.nativeSessionId = session.sessionId
    }
    if (!this.nativeSessionId) throw new Error(`${this.label} did not return a session id`)

    let currentModel = session?.models?.currentModelId
    if (this.model && this.model !== currentModel) {
      try {
        await this.applyModel(this.model)
        currentModel = this.model
      } catch (err) {
        this.emit('error', `${this.label} rejected model "${this.model}" (${err instanceof Error ? err.message : String(err)}) — using ${currentModel ?? 'the default model'}.`)
      }
    }
    this.currentModel = currentModel

    await this.afterSessionStarted()

    // Align the agent's session mode explicitly: a loaded session may carry
    // whatever mode it had before.
    const modeOk = await this.applyMode(this.permissionMode)
    if (!modeOk) {
      const message = this.modeNotConfirmedMessage(this.permissionMode)
      if (message) this.emit('error', message)
    }

    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    this.ready = true
    this.emit('system_init', currentModel || this.model || this.provider)

    const queued = this.queuedMessages
    this.queuedMessages = []
    for (const content of queued) this.sendMessage(content)
  }

  /**
   * Load the stored native session; fall back to a fresh one when the agent
   * can't load it (deleted, created under another cwd, …). Auth failures rethrow.
   */
  private async loadOrStartFresh(base: Record<string, unknown>): Promise<SessionState> {
    this.replaying = true
    try {
      const res = await this.request('session/load', { ...base, sessionId: this.nativeSessionId }) as { models?: { currentModelId?: string } } | undefined
      return { sessionId: this.nativeSessionId ?? undefined, ...res }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!this.alive || this.isAuthError(msg)) throw err
      this.emit('error', `Could not resume the previous ${this.label} session (${msg}) — starting a fresh session.`)
      this.nativeSessionId = null
      const res = await this.request('session/new', base) as SessionState
      if (typeof res?.sessionId === 'string') this.nativeSessionId = res.sessionId
      return res
    } finally {
      this.replaying = false
    }
  }

  // -------------------------------------------------------------------------
  // JSON-RPC plumbing
  // -------------------------------------------------------------------------

  private write(msg: Record<string, unknown>): void {
    if (!this.proc?.stdin?.writable) return
    try {
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
    } catch (err) {
      this.emit('error', `Failed to write to ${this.label}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** Send a client→agent request. timeoutMs=0 disables the timeout (prompt turns). */
  protected request(method: string, params?: Record<string, unknown>, timeoutMs: number = RPC_TIMEOUT_MS): Promise<unknown> {
    const id = this.nextRpcId++
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.pending.delete(id)
            reject(new Error(`${this.label} request ${method} timed out after ${timeoutMs / 1000}s`))
          }, timeoutMs)
        : null
      this.pending.set(id, { resolve, reject, method, timer })
      this.write({ id, method, ...(params !== undefined ? { params } : {}) })
    })
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg: AcpMessage
    try {
      msg = JSON.parse(trimmed) as AcpMessage
    } catch {
      return // non-JSON banner lines
    }
    this._receivedOutput = true

    if (msg.id !== undefined && msg.method) {
      this.handleAgentRequest(msg.id, msg.method, msg.params ?? {})
      return
    }
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const req = this.pending.get(msg.id as number)
      if (!req) return
      this.pending.delete(msg.id as number)
      if (req.timer) clearTimeout(req.timer)
      if (msg.error) {
        const data = msg.error.data
        const detail = typeof data === 'string'
          ? `: ${data}`
          : data && typeof data === 'object' && typeof (data as { details?: unknown }).details === 'string'
            ? `: ${(data as { details: string }).details}`
            : ''
        req.reject(new Error(`${msg.error.message || `${this.label} ${req.method} failed`}${detail}`))
      } else {
        req.resolve(msg.result)
      }
      return
    }
    if (msg.method === 'session/update') {
      if (this.replaying) return
      const update = (msg.params as { update?: Record<string, unknown> } | undefined)?.update
      if (update && !this.isNoise(update)) this.handleSessionUpdate(update)
    }
    // Vendor extension notifications (`_x.ai/*`, …) are not part of the
    // contract Codekin relies on.
  }

  // -------------------------------------------------------------------------
  // Agent → client requests
  // -------------------------------------------------------------------------

  private handleAgentRequest(rpcId: number | string, method: string, params: Record<string, unknown>): void {
    if (method !== 'session/request_permission') {
      // No fs/terminal capabilities were advertised, so nothing else should
      // arrive — answer anyway so the agent never waits on us.
      this.write({ id: rpcId, error: { code: -32601, message: `Codekin does not support ${method}` } })
      return
    }
    const options = Array.isArray(params.options) ? params.options as AcpPermissionOption[] : []
    const toolCall = (params.toolCall ?? {}) as AcpToolCall
    const tool = this.normalizeTool(toolCall)

    if (this.isAlwaysApprove(this.permissionMode)) {
      // The agent's always-approve mode should not ask at all; if it does, allow.
      this.answerPermission(rpcId, options, 'allow')
      return
    }
    if (this.isAutoAllowed(tool, toolCall)) {
      this.answerPermission(rpcId, options, 'allow')
      return
    }
    const requestId = `${this.approvalIdPrefix}${String(rpcId)}`.slice(0, 64)
    this.approvals.set(requestId, { rpcId, options })
    this.emit('control_request', requestId, tool.name, tool.input)
  }

  private answerPermission(rpcId: number | string, options: AcpPermissionOption[], behavior: 'allow' | 'deny' | 'allow_always'): void {
    const optionId = pickPermissionOption(options, behavior)
    this.write({
      id: rpcId,
      result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } },
    })
  }

  // -------------------------------------------------------------------------
  // session/update → ClaudeProcessEvents
  // -------------------------------------------------------------------------

  private handleSessionUpdate(update: Record<string, unknown>): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = (update.content as { type?: string; text?: unknown } | undefined)?.text
        if (typeof text === 'string' && text) {
          this.resetThought()
          this.emit('text', text)
        }
        break
      }

      case 'agent_thought_chunk': {
        const text = (update.content as { text?: unknown } | undefined)?.text
        if (typeof text !== 'string' || !text) break
        this.thoughtBuffer += text
        if (!this.emittedThought && this.thoughtBuffer.length > 20) {
          this.emittedThought = true
          this.emit('thinking', this.summarizeThought(this.thoughtBuffer))
        }
        break
      }

      case 'tool_call': {
        const call = update as AcpToolCall
        if (!call.toolCallId) break
        this.resetThought()
        const tool = this.normalizeTool(call)
        this.openTools.set(call.toolCallId, { name: tool.name, input: tool.input })
        this.emit('tool_active', tool.name, this.toolSummary(tool.name, tool.input))
        if (call.status === 'completed' || call.status === 'failed') this.finishTool(call)
        break
      }

      case 'tool_call_update': {
        const call = update as AcpToolCall
        if (!call.toolCallId) break
        const open = this.openTools.get(call.toolCallId)
        if (open && (call.rawInput || call.kind)) {
          // Later updates may carry the classified kind and full input.
          const tool = this.normalizeTool({ ...call, rawInput: call.rawInput ?? open.input })
          open.input = { ...open.input, ...tool.input }
        }
        if (open && call.content !== undefined) open.content = call.content
        if (call.status === 'completed' || call.status === 'failed') this.finishTool(call)
        break
      }

      case 'plan': {
        const tasks = planEntriesToTasks(update.entries)
        if (tasks) this.emit('todo_update', tasks)
        break
      }

      default:
        this.handleOtherUpdate(update)
        break
    }
  }

  private toolSummary(name: string, input: Record<string, unknown>): string | undefined {
    return Object.keys(input).length > 0 ? summarizeToolInput(name, input) : undefined
  }

  private finishTool(call: AcpToolCall): void {
    const id = call.toolCallId!
    const open = this.openTools.get(id)
    this.openTools.delete(id)
    const name = open?.name ?? this.normalizeTool(call).name
    const failed = call.status === 'failed'
    const content = call.content ?? open?.content
    const text = toolContentText(content)
    const paths = toolContentPaths(content)

    let summary: string | undefined
    if (failed) summary = text ? text.slice(0, 200) : 'Failed'
    else if (paths.length > 0) summary = paths.join(', ')
    else if (text) summary = text.slice(0, 200)
    this.emit('tool_done', name, summary)

    if (text && name !== 'Read') {
      const truncated = text.length > TOOL_OUTPUT_LIMIT
        ? text.slice(0, TOOL_OUTPUT_LIMIT) + `\n… (truncated, ${text.length} chars total)`
        : text
      this.emit('tool_output', truncated, failed)
    }
  }

  private closeOpenTools(summary: string): void {
    for (const [, tool] of this.openTools) this.emit('tool_done', tool.name, summary)
    this.openTools.clear()
  }

  private resetThought(): void {
    this.thoughtBuffer = ''
    this.emittedThought = false
  }

  // -------------------------------------------------------------------------
  // CodingProcess interface
  // -------------------------------------------------------------------------

  /** Send a user message — starts a turn, or queues it behind the active one. */
  sendMessage(content: string): void {
    if (!this.alive) {
      this.emit('error', `${this.label} process is not running`)
      return
    }
    if (!this.ready || this.turnActive || !this.nativeSessionId) {
      this.queuedMessages.push(content)
      return
    }
    this.turnActive = true
    this.resetThought()
    this.openTools.clear()

    this.request('session/prompt', { sessionId: this.nativeSessionId, prompt: this.buildPrompt(content) }, 0)
      .then((res) => {
        const r = res as { stopReason?: unknown } | undefined
        this.endTurn()
        const usage = this.usageFromResult(res)
        if (usage) this.emit('usage', usage)
        const { text, isError } = this.resultForStopReason(r?.stopReason)
        this.emit('result', text, isError)
      })
      .catch((err: Error) => {
        if (!this.alive) return
        this.endTurn()
        const message = this.describeError(err.message)
        this.emit('error', `${this.label} turn failed: ${message}`)
        this.emit('result', message, true)
      })
      .finally(() => {
        const next = this.queuedMessages.shift()
        if (next !== undefined && this.alive) this.sendMessage(next)
      })
  }

  private endTurn(): void {
    this.turnActive = false
    this.closeOpenTools('Interrupted')
    // The agent resolves its own pending permission when a turn ends; answers
    // to prompts still open in the UI would target a finished request.
    this.approvals.clear()
  }

  /**
   * Build ACP prompt content blocks. Parses the frontend's
   * `[Attached files: …]` prefix; every attachment is referenced by path for
   * the agent to read with its own tools.
   */
  private buildPrompt(content: string): Array<Record<string, unknown>> {
    let text = content
    const attachMatch = content.match(/^\[Attached files: ([^\]]+)\]\n?/)
    if (attachMatch) {
      text = content.slice(attachMatch[0].length)
      const refs: string[] = []
      for (const rawPath of attachMatch[1].split(',').map(p => p.trim())) {
        // Only files inside the upload directory may be referenced — a client
        // can forge this prefix with any path.
        const filePath = resolveAttachmentPath(rawPath)
        if (!filePath) {
          console.warn(`[${this.provider}] Rejected attachment outside the upload directory: ${rawPath}`)
          continue
        }
        refs.push(`[Attached file: ${filePath}]`)
      }
      if (refs.length > 0) text = `${refs.join('\n')}\n${text}`
    }
    return [{ type: 'text', text }]
  }

  /** No-op — ACP agents are driven by JSON-RPC requests, not raw stdin passthrough. */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  sendRaw(_: string): void {}

  /** Answer a pending `session/request_permission` with the matching offered option. */
  sendControlResponse(requestId: string, behavior: 'allow' | 'deny' | 'allow_always'): void {
    const approval = this.approvals.get(requestId)
    if (!approval) {
      console.warn(`[${this.provider}] No pending approval for request ${requestId}`)
      return
    }
    this.approvals.delete(requestId)
    this.answerPermission(approval.rpcId, approval.options, behavior)
  }

  /**
   * Switch modes in place where the dialect allows it. Changes it can't apply
   * live return false so the caller restarts the process in the new mode.
   */
  async setPermissionMode(mode: PermissionMode): Promise<boolean> {
    if (!this.alive || !this.ready) return false
    if (!this.canSwitchModeLive(this.permissionMode, mode)) return false
    const ok = await this.applyMode(mode)
    if (ok) this.permissionMode = mode
    return ok
  }

  /** Cancel any active turn, then terminate the child. */
  stop(): void {
    if (!this.alive && !this.proc) return
    this.alive = false
    this.ready = false
    this.cleanupTimers()

    if (this.turnActive && this.nativeSessionId && this.proc?.stdin?.writable) {
      this.write({ method: 'session/cancel', params: { sessionId: this.nativeSessionId } })
    }
    this.approvals.clear()

    if (this.proc && this.proc.exitCode === null && !this.proc.killed) {
      this.proc.kill('SIGTERM')
      this.killTimer = setTimeout(() => {
        this.killTimer = null
        if (this.proc && this.proc.exitCode === null) this.proc.kill('SIGKILL')
      }, 5_000)
    }
  }

  private cleanupTimers(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    if (this.killTimer) {
      clearTimeout(this.killTimer)
      this.killTimer = null
    }
  }

  /** No-op: ACP agents re-send their full plan on every `plan` update. */
  seedTasks(): void {}

  isAlive(): boolean {
    return this.alive
  }

  isReady(): boolean {
    return this.alive && this.ready && this.nativeSessionId !== null
  }

  getSessionId(): string {
    return this.nativeSessionId ?? this.codekinSessionId
  }

  waitForExit(timeoutMs = 10000): Promise<void> {
    if (!this.alive && !this.proc) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs)
      this.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  // -------------------------------------------------------------------------
  // Restart-scheduler diagnostics (duck-typed by session-lifecycle.ts)
  // -------------------------------------------------------------------------

  /** True when restarting cannot help until the operator signs the agent in. */
  hasSessionConflict(): boolean {
    return this._authFailed
  }

  hadOutput(): boolean {
    return this._receivedOutput
  }

  hasSpawnFailed(): boolean {
    return this._spawnFailed
  }
}
