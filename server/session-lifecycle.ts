/**
 * Claude process lifecycle management extracted from SessionManager.
 *
 * Handles:
 * - Starting/stopping Claude CLI processes (startClaude, stopClaude, stopClaudeAndWait)
 * - Waiting for process readiness (waitForReady)
 * - Wiring Claude process event handlers (wireClaudeEvents)
 * - Handling process exit and auto-restart logic (handleClaudeExit)
 */

import type { McpAppCall } from './mcp-app.js'
import { existsSync } from 'fs'
import path from 'path'
import type { ClaudeProcess } from './claude-process.js'
import { getHarness } from './harness-registry.js'
import type { CodingProcess, CodingProvider } from './coding-process.js'
import { ApprovalManager } from './approval-manager.js'
import type { PromptRouter } from './prompt-router.js'
import type { Session, WsServerMessage } from './types.js'
import { PORT } from './config.js'
import { deriveSessionToken } from './crypto-utils.js'
import { evaluateRestart } from './session-restart-scheduler.js'

/** How each provider's process is named in user-facing lifecycle messages. */
const PROVIDER_LABELS: Record<CodingProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  grok: 'Grok',
  gemini: 'Gemini',
}

/**
 * True when an isolated session has no usable worktree: none was created yet,
 * or its directory is gone. Such a session must not run anywhere.
 */
export function isIsolationBlocked(session: Session): boolean {
  // A session holding a worktree is isolated unless explicitly switched away.
  const isolated = session.executionMode === 'isolated' || (!session.executionMode && !!session.worktreePath)
  if (!isolated) return false
  if (session.worktreeState === 'preparing') return true
  return !session.worktreePath || !existsSync(path.join(session.worktreePath, '.git'))
}

/** Dependencies injected by SessionManager so SessionLifecycle can interact with session state. */
export interface SessionLifecycleDeps {
  getSession(id: string): Session | undefined
  hasSession(id: string): boolean
  broadcast(session: Session, msg: WsServerMessage): void
  addToHistory(session: Session, msg: WsServerMessage): void
  broadcastAndHistory(session: Session, msg: WsServerMessage): void
  persistToDisk(): void
  globalBroadcast: ((msg: WsServerMessage) => void) | null
  authToken: string
  serverPort: number
  approvalManager: ApprovalManager
  promptRouter: PromptRouter
  exitListeners: Array<(sessionId: string, code: number | null, signal: string | null, willRestart: boolean) => void>
  // Event handler callbacks that remain in SessionManager
  onSystemInit(cp: CodingProcess, session: Session, model: string): void
  onTextEvent(session: Session, sessionId: string, text: string): void
  onThinkingEvent(session: Session, summary: string): void
  onToolOutputEvent(session: Session, content: string, isError: boolean): void
  onImageEvent(session: Session, base64: string, mediaType: string): void
  /** A tool call with a UI (MCP Apps), to show in the session's Canvas. */
  onMcpApp(session: Session, call: McpAppCall): void
  onToolActiveEvent(session: Session, toolName: string, toolInput: string | undefined): void
  onToolDoneEvent(session: Session, toolName: string, summary: string | undefined): void
  handleClaudeResult(session: Session, sessionId: string, result: string, isError: boolean): void
  buildSessionContext(session: Session): string | null
  onRateLimitEvent(session: Session, sessionId: string, event: Record<string, unknown>): void
}

export class SessionLifecycle {
  private deps: SessionLifecycleDeps

  constructor(deps: SessionLifecycleDeps) {
    this.deps = deps
  }

  // ---------------------------------------------------------------------------
  // Claude process lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Mark an isolated session's worktree as failed/missing (if not already)
   * and tell its clients how to recover. Repeated calls in the same state
   * do not repeat the message.
   */
  reportWorktreeUnavailable(session: Session): void {
    const missing = !!session.worktreePath
    const state = session.worktreeState === 'removed' ? 'removed' : missing ? 'missing' : 'failed'
    if (session.worktreeState === state && session._worktreeReported) return
    session.worktreeState = state
    session.worktreeError ??= state === 'removed'
      ? `The working files at ${session.worktreePath} were removed.`
      : missing
        ? `Worktree ${session.worktreePath} no longer exists.`
        : 'The worktree could not be created.'
    session._worktreeReported = true
    this.deps.persistToDisk()
    this.deps.globalBroadcast?.({ type: 'sessions_updated' })
    const msg: WsServerMessage = {
      type: 'system_message',
      subtype: 'error',
      text: `${session.worktreeError} This session is isolated, so nothing was started in the shared checkout. Retry the worktree, or switch this session to the shared checkout explicitly. Messages you send meanwhile are held.`,
    }
    this.deps.addToHistory(session, msg)
    this.deps.broadcast(session, msg)
  }

  /**
   * Spawn (or re-spawn) a Claude CLI process for a session.
   * Wires up all event handlers for streaming text, tools, prompts, and auto-restart.
   */
  startClaude(sessionId: string): boolean {
    const session = this.deps.getSession(sessionId)
    if (!session) return false
    // Archived sessions start only after an explicit resume.
    if (session.archivedAt) return false

    // Clear the stopped flag on explicit start
    session._stoppedByUser = false

    // An isolated session runs only in its own verified worktree. If it is
    // not ready, stay stopped and let the user retry or explicitly switch to
    // the shared checkout — never fall back silently.
    if (isIsolationBlocked(session)) {
      session._stoppedByUser = true  // prevent restart loop
      if (session.worktreeState !== 'preparing') this.reportWorktreeUnavailable(session)
      return false
    }

    // Validate that the working directory still exists. A session outside a
    // worktree (e.g. a webhook workspace) falls back to groupDir so it can
    // still function instead of entering an infinite restart loop.
    if (!existsSync(session.workingDir)) {
      const fallback = session.groupDir ?? session.workingDir
      if (fallback !== session.workingDir && existsSync(fallback)) {
        const deadPath = session.workingDir
        console.warn(`[startClaude] Working directory ${deadPath} missing — falling back to ${fallback}`)
        session.workingDir = fallback
        this.deps.persistToDisk()
        this.deps.globalBroadcast?.({ type: 'sessions_updated' })
        const fallbackMsg: WsServerMessage = {
          type: 'system_message',
          subtype: 'notification',
          text: `Working directory ${deadPath} no longer exists. Falling back to: ${fallback}`,
        }
        this.deps.addToHistory(session, fallbackMsg)
        this.deps.broadcast(session, fallbackMsg)
      } else {
        console.error(`[startClaude] Working directory ${session.workingDir} does not exist and no fallback available — cannot start`)
        session._stoppedByUser = true  // prevent restart loop
        const errMsg: WsServerMessage = {
          type: 'system_message',
          subtype: 'error',
          text: `Working directory ${session.workingDir} no longer exists and no fallback is available. Session cannot start.`,
        }
        this.deps.addToHistory(session, errMsg)
        this.deps.broadcast(session, errMsg)
        return false
      }
    }

    // Kill existing process if any — remove listeners first to prevent the
    // old process's exit handler from clobbering the new process reference
    // and triggering an unwanted auto-restart cycle.
    if (session.claudeProcess) {
      session.claudeProcess.removeAllListeners()
      session.claudeProcess.stop()
    }

    // Derive a session-scoped token instead of forwarding the master auth token.
    // This limits child process privileges to approve/deny for their own session only.
    const sessionToken = this.deps.authToken
      ? deriveSessionToken(this.deps.authToken, sessionId)
      : ''
    // Both CODEKIN_TOKEN (legacy name, used by older hooks) and CODEKIN_AUTH_TOKEN
    // (current canonical name) are set to the same derived value for backward compatibility.
    const extraEnv: Record<string, string> = {
      CODEKIN_SESSION_ID: sessionId,
      CODEKIN_PORT: String(this.deps.serverPort || PORT),
      CODEKIN_TOKEN: sessionToken,
      CODEKIN_AUTH_TOKEN: sessionToken,
      CODEKIN_SESSION_TYPE: session.source || 'manual',
      ...(session.permissionMode === 'dangerouslySkipPermissions' ? { CODEKIN_SKIP_PERMISSIONS: '1' } : {}),
    }
    // Pass CLAUDE_PROJECT_DIR so hooks and CLAUDE.md resolve correctly
    // even when the session's working directory differs from the project root
    // (e.g. worktrees, webhook workspaces).  Note: this does NOT control
    // session storage path — Claude CLI uses the CWD for that.
    if (session.groupDir) {
      extraEnv.CLAUDE_PROJECT_DIR = session.groupDir
    } else if (process.env.CLAUDE_PROJECT_DIR) {
      extraEnv.CLAUDE_PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR
    }
    // Whether this session has run before (a CLI-side transcript exists) —
    // used below to carry the task list into the new process.
    const resume = !!session.claudeSessionId

    // Build comprehensive allowedTools from session-level overrides + registry approvals
    const repoDir = session.groupDir ?? session.workingDir
    const registryPatterns = this.deps.approvalManager.getAllowedToolsForRepo(repoDir)
    const mergedAllowedTools = [...new Set([...(session.allowedTools || []), ...registryPatterns])]

    // Per-harness construction lives in the registry (harness-registry.ts).
    const cp: CodingProcess = getHarness(session.provider).createProcess(session, {
      sessionId,
      extraEnv,
      mergedAllowedTools,
    })

    this.wireClaudeEvents(cp, session, sessionId)

    // On resume, carry the last known task list into the new process so
    // TaskUpdate calls referencing pre-restart task ids aren't dropped.
    if (resume) {
      for (let i = session.outputHistory.length - 1; i >= 0; i--) {
        const msg = session.outputHistory[i]
        if (msg.type === 'todo_update') {
          cp.seedTasks(msg.tasks)
          break
        }
      }
    }

    cp.start()
    session.claudeProcess = cp

    // When spawning directly in plan mode (--permission-mode plan), the CLI
    // never emits an EnterPlanMode tool call — arm the PlanManager here so
    // ExitPlanMode still routes through user approval instead of auto-allowing.
    if (session.permissionMode === 'plan') {
      session.planManager.onEnterPlanMode()
    }
    this.deps.globalBroadcast?.({ type: 'sessions_updated' })

    // Only show "Session started" for the very first start, not for restarts
    // triggered by model/permission changes — those already show a model message.
    const isRestart = !!session._processStartedOnce
    session._processStartedOnce = true
    const startMsg: WsServerMessage = { type: 'claude_started', sessionId }
    this.deps.addToHistory(session, startMsg)
    if (!isRestart) {
      this.deps.broadcast(session, startMsg)
    }
    return true
  }

  /**
   * Wait for a session's Claude process to emit its system_init event,
   * indicating it is ready to accept input. Resolves immediately if the
   * session already has a claudeSessionId (process previously initialized).
   * Times out after `timeoutMs` (default 30s) to avoid hanging indefinitely.
   */
  waitForReady(sessionId: string, timeoutMs = 30_000): Promise<boolean> {
    const session = this.deps.getSession(sessionId)
    if (!session?.claudeProcess) return Promise.resolve(false)
    // If the process is already fully initialized, resolve immediately.
    // Uses isReady() which accounts for provider differences: Claude is ready
    // as soon as alive (stdin buffered), OpenCode needs alive + opencodeSessionId.
    if (session.claudeProcess.isReady()) return Promise.resolve(true)

    return new Promise<boolean>((resolve) => {
      const onReady = () => { clearTimeout(timer); cp.removeListener('exit', onExit); resolve(true) }
      const onExit = () => { clearTimeout(timer); cp.removeListener('system_init', onReady); resolve(false) }
      const cp = session.claudeProcess!
      const timer = setTimeout(() => {
        console.warn(`[waitForReady] Timed out waiting for system_init on ${sessionId} after ${timeoutMs}ms`)
        cp.removeListener('system_init', onReady)
        cp.removeListener('exit', onExit)
        resolve(false)
      }, timeoutMs)
      cp.once('system_init', onReady)
      cp.once('exit', onExit) // fail-fast if process dies during init
    })
  }

  /**
   * Attach all ClaudeProcess event listeners for a session.
   * Called by startClaude() to keep that method focused on process setup.
   */
  wireClaudeEvents(cp: CodingProcess, session: Session, sessionId: string): void {
    cp.on('system_init', (model) => this.deps.onSystemInit(cp, session, model))
    cp.on('text', (text) => this.deps.onTextEvent(session, sessionId, text))
    cp.on('thinking', (summary) => this.deps.onThinkingEvent(session, summary))
    cp.on('tool_output', (content, isError) => this.deps.onToolOutputEvent(session, content, isError))
    cp.on('image', (base64Data, mediaType) => this.deps.onImageEvent(session, base64Data, mediaType))
    cp.on('mcp_app', (call) => { this.deps.onMcpApp(session, call) })
    cp.on('tool_active', (toolName, toolInput) => this.deps.onToolActiveEvent(session, toolName, toolInput))
    cp.on('tool_done', (toolName, summary) => this.deps.onToolDoneEvent(session, toolName, summary))
    cp.on('planning_mode', (active) => {
      // Route EnterPlanMode through PlanManager for UI state tracking.
      // ExitPlanMode (active=false) is ignored here — the PreToolUse hook
      // is the enforcement gate, and it calls handleExitPlanModeApproval()
      // which transitions PlanManager to 'reviewing'.
      if (active) {
        session.planManager.onEnterPlanMode()
      }
      // ExitPlanMode stream event intentionally ignored — hook handles it.
    })
    cp.on('todo_update', (tasks) => { this.deps.broadcastAndHistory(session, { type: 'todo_update', tasks }) })
    cp.on('usage', (usage) => { this.deps.broadcastAndHistory(session, { type: 'usage', ...usage }) })
    cp.on('prompt', (...args) => this.deps.promptRouter.onPromptEvent(session, ...args))
    cp.on('control_request', (requestId, toolName, toolInput) => this.deps.promptRouter.onControlRequestEvent(cp, session, sessionId, requestId, toolName, toolInput))
    cp.on('result', (result, isError) => {
      session.planManager.onTurnEnd()
      this.deps.handleClaudeResult(session, sessionId, result, isError)
    })
    cp.on('rate_limit', (event) => this.deps.onRateLimitEvent(session, sessionId, event))
    cp.on('error', (message) => this.deps.broadcast(session, { type: 'error', message }))
    cp.on('exit', (code, signal) => { cp.removeAllListeners(); this.handleClaudeExit(cp, session, sessionId, code, signal) })
  }

  /**
   * Handle a Claude process 'exit' event: clean up state, notify exit listeners,
   * and either auto-restart (within limits) or broadcast the final exit message.
   *
   * Uses evaluateRestart() for the restart decision, keeping this method focused
   * on state updates, listener notification, and message broadcasting.
   */
  handleClaudeExit(exitedProcess: CodingProcess, session: Session, sessionId: string, code: number | null, signal: string | null): void {
    // Guard: ignore exit events from stale processes that were replaced by a
    // new startClaude() call.  Without this, the old process's exit handler
    // would null out session.claudeProcess (which now points to the NEW
    // process), orphaning it and triggering an unwanted auto-restart cycle.
    if (session.claudeProcess && session.claudeProcess !== exitedProcess) {
      console.log(`[restart] Ignoring exit from stale process for session ${sessionId}`)
      return
    }
    session.claudeProcess = null
    session.isProcessing = false
    session.planManager.reset()
    this.deps.globalBroadcast?.({ type: 'sessions_updated' })

    // "Session ID is already in use" means another process holds the lock.
    // Retrying with the same session ID will fail every time, so treat this
    // as a non-restartable exit (same as stopped-by-user).
    // ClaudeProcess has diagnostic methods (hasSessionConflict, hadOutput, hasSpawnFailed)
    // that OpenCodeProcess does not. Duck-type check via property existence.
    const proc = exitedProcess as CodingProcess & Partial<Pick<ClaudeProcess, 'hasSessionConflict' | 'hadOutput' | 'hasSpawnFailed' | 'hasResumeNotFound'>>
    const sessionConflict = proc.hasSessionConflict ? proc.hasSessionConflict() : false
    const producedOutput = proc.hadOutput ? proc.hadOutput() : true
    const spawnFailed = proc.hasSpawnFailed ? proc.hasSpawnFailed() : false
    const resumeNotFound = proc.hasResumeNotFound ? proc.hasResumeNotFound() : false

    // If the process exited without ever producing stdout output, --resume
    // likely hung on a broken/stale session.  But one failure could be transient
    // (slow startup, brief network blip), so we track consecutive no-output exits
    // and only clear claudeSessionId after 2 consecutive failures.  This avoids
    // silent context loss from a single unlucky exit.
    // Exception: if spawn() itself failed (ENOENT/EACCES), the process never
    // started — the session data on disk is fine, so preserve the ID and don't
    // count it.
    // "No conversation found" is the unambiguous case: the transcript is gone,
    // so every retry with that ID fails the same way.  The CLI still writes a
    // result event to stdout before exiting, so hadOutput() is true and the
    // no-output heuristic below never fires — clear the ID on the first hit.
    if (resumeNotFound && session.claudeSessionId) {
      console.warn(`[restart] Session ${sessionId} resumed a conversation the CLI no longer has — clearing claudeSessionId to force fresh session`)
      session.claudeSessionId = null
      session._noOutputExitCount = 0
    } else if (spawnFailed) {
      console.warn(`[restart] Session ${sessionId} spawn failed (binary not found) — preserving claudeSessionId for retry`)
    } else if (!producedOutput && session.claudeSessionId) {
      session._noOutputExitCount = (session._noOutputExitCount ?? 0) + 1
      const NO_OUTPUT_THRESHOLD = 2
      if (session._noOutputExitCount >= NO_OUTPUT_THRESHOLD) {
        console.warn(`[restart] Session ${sessionId} produced no output ${session._noOutputExitCount} consecutive times — clearing claudeSessionId to force fresh session`)
        session.claudeSessionId = null
        session._noOutputExitCount = 0
      } else {
        console.warn(`[restart] Session ${sessionId} produced no output before exit (${session._noOutputExitCount}/${NO_OUTPUT_THRESHOLD}) — will retry with same session ID`)
      }
    } else if (producedOutput) {
      // Successful output resets the consecutive no-output counter
      session._noOutputExitCount = 0
    }

    // An isolated session whose worktree vanished mid-run must not restart
    // anywhere else: stop and wait for the user to recover it.
    if (isIsolationBlocked(session)) {
      console.error(`[restart] Worktree for session ${sessionId} is unavailable — not restarting`)
      session._stoppedByUser = true
      for (const listener of this.deps.exitListeners) {
        try { listener(sessionId, code, signal, false) } catch { /* listener error */ }
      }
      this.reportWorktreeUnavailable(session)
      this.deps.broadcast(session, { type: 'exit', code: code ?? -1, signal })
      return
    }

    // Before evaluating restart, check if the working directory still exists.
    // A session outside a worktree falls back to groupDir instead of entering
    // a guaranteed restart death loop where every attempt fails.
    if (!existsSync(session.workingDir)) {
      const fallback = session.groupDir
      if (fallback && existsSync(fallback)) {
        const deadPath = session.workingDir
        console.warn(`[restart] Working directory ${deadPath} no longer exists — falling back to ${fallback}`)
        session.workingDir = fallback
        this.deps.persistToDisk()
        this.deps.globalBroadcast?.({ type: 'sessions_updated' })
        const fallbackMsg: WsServerMessage = {
          type: 'system_message',
          subtype: 'notification',
          text: `Working directory ${deadPath} was removed. Restarting in: ${fallback}`,
        }
        this.deps.addToHistory(session, fallbackMsg)
        this.deps.broadcast(session, fallbackMsg)
      } else {
        // No fallback available — don't waste restart attempts
        console.error(`[restart] Working directory ${session.workingDir} does not exist and no fallback — stopping session`)
        session._stoppedByUser = true
        for (const listener of this.deps.exitListeners) {
          try { listener(sessionId, code, signal, false) } catch { /* listener error */ }
        }
        const msg: WsServerMessage = {
          type: 'system_message',
          subtype: 'error',
          text: `Working directory ${session.workingDir} no longer exists and no fallback is available. Please delete this session and create a new one.`,
        }
        this.deps.addToHistory(session, msg)
        this.deps.broadcast(session, msg)
        this.deps.broadcast(session, { type: 'exit', code: code ?? -1, signal })
        return
      }
    }

    const label = PROVIDER_LABELS[session.provider ?? 'claude']
    const action = evaluateRestart({
      restartCount: session.restartCount,
      lastRestartAt: session.lastRestartAt,
      stoppedByUser: session._stoppedByUser || sessionConflict,
      exitCode: code,
      exitSignal: signal,
      lifetimeRestarts: session._lifetimeRestarts,
    })

    if (action.kind === 'non_retryable') {
      for (const listener of this.deps.exitListeners) {
        try { listener(sessionId, code, signal, false) } catch { /* listener error */ }
      }
      const msg: WsServerMessage = {
        type: 'system_message',
        subtype: 'error',
        text: `${label} process exited with non-retryable error (code=${action.exitCode}). This usually indicates a configuration or argument problem. Please check your session settings and restart manually.`,
      }
      this.deps.addToHistory(session, msg)
      this.deps.broadcast(session, msg)
      this.deps.broadcast(session, { type: 'exit', code: code ?? -1, signal })
      return
    }

    if (action.kind === 'stopped_by_user') {
      for (const listener of this.deps.exitListeners) {
        try { listener(sessionId, code, signal, false) } catch { /* listener error */ }
      }
      const text = sessionConflict
        ? `${label} process exited: session ID is already in use by another process. Please restart manually.`
        : `${label} process exited: code=${code}, signal=${signal}`
      const msg: WsServerMessage = { type: 'system_message', subtype: 'exit', text }
      this.deps.addToHistory(session, msg)
      this.deps.broadcast(session, msg)
      this.deps.broadcast(session, { type: 'exit', code: code ?? -1, signal })
      return
    }

    if (action.kind === 'restart') {
      session.restartCount = action.updatedCount
      session.lastRestartAt = action.updatedLastRestartAt
      session._lifetimeRestarts = action.updatedLifetimeCount

      for (const listener of this.deps.exitListeners) {
        try { listener(sessionId, code, signal, true) } catch { /* listener error */ }
      }

      const msg: WsServerMessage = {
        type: 'system_message',
        subtype: 'restart',
        text: `${label} process exited unexpectedly (code=${code}, signal=${signal}). Restarting (attempt ${action.attempt}/${action.maxAttempts})...`,
      }
      this.deps.addToHistory(session, msg)
      this.deps.broadcast(session, msg)

      // Delegate restart scheduling to the coordinator, which owns timer
      // deduplication, generation-based staleness and mutex serialization.
      session.coordinator.scheduleRestart(
        action.delayMs,
        // onBeforeStart: verify session still exists
        () => this.deps.hasSession(sessionId),
        // onAfterStart: inject context for sessions that lost their claudeSessionId
        // (crashed before system_init).  startClaude uses --resume when
        // claudeSessionId exists, so this only fires for fresh-start fallbacks.
        () => {
          if (!session.claudeSessionId && session.claudeProcess) {
            const pendingInput = session._lastUserInput
            const inputAge = session._lastUserInputAt ? Date.now() - session._lastUserInputAt : Infinity
            const hasPendingInput = pendingInput && inputAge < 60_000

            if (session.outputHistory.length > 0) {
              const context = this.deps.buildSessionContext(session)
              if (context) {
                const msg = hasPendingInput
                  ? context + '\n\n' + pendingInput
                  : context + '\n\n[Session resumed after process restart. Continue where you left off. If you were in the middle of a task, resume it.]'
                session.claudeProcess?.sendMessage(msg)
                return
              }
            }
            if (hasPendingInput) {
              session.claudeProcess?.sendMessage(pendingInput)
            }
          }
        },
      )
      return
    }

    // action.kind === 'exhausted'
    for (const listener of this.deps.exitListeners) {
      try { listener(sessionId, code, signal, false) } catch { /* listener error */ }
    }
    const msg: WsServerMessage = {
      type: 'system_message',
      subtype: 'error',
      text: `${label} process exited unexpectedly (code=${code}, signal=${signal}). Auto-restart disabled after ${action.maxAttempts} attempts. Please restart manually.`,
    }
    this.deps.addToHistory(session, msg)
    this.deps.broadcast(session, msg)
    this.deps.broadcast(session, { type: 'exit', code: code ?? -1, signal })
  }

  stopClaude(sessionId: string): void {
    const session = this.deps.getSession(sessionId)
    if (session?.claudeProcess) {
      session._stoppedByUser = true
      session.coordinator.teardown()
      session.claudeProcess.removeAllListeners()
      session.claudeProcess.stop()
      session.claudeProcess = null
      this.clearProcessing(session)
      this.deps.broadcast(session, { type: 'claude_stopped' })
    }
  }

  /**
   * A stopped process emits no `result`, so the turn it was running never
   * clears the busy flag. Clear it here, or the session keeps showing as
   * working until something else resets it.
   */
  private clearProcessing(session: Session): void {
    if (!session.isProcessing) return
    session.isProcessing = false
    this.deps.globalBroadcast?.({ type: 'sessions_updated' })
  }

  /**
   * Stop the Claude process and wait for it to fully exit before resolving.
   * This prevents race conditions when restarting with the same session ID
   * (e.g. during mid-session worktree migration).
   */
  async stopClaudeAndWait(sessionId: string): Promise<void> {
    const session = this.deps.getSession(sessionId)
    if (!session?.claudeProcess) return

    const cp = session.claudeProcess
    session._stoppedByUser = true
    session.coordinator.teardown()
    cp.removeAllListeners()
    cp.stop()
    this.clearProcessing(session)
    this.deps.broadcast(session, { type: 'claude_stopped' })

    // Wait for the underlying OS process to fully exit BEFORE nulling the
    // reference.  Previously this was set to null before the await, which
    // allowed another caller (e.g. move_to_worktree) to call startClaude()
    // while the old process was still alive — causing concurrent git access
    // and index corruption.
    await cp.waitForExit()
    session.claudeProcess = null
  }
}
