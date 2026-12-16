/**
 * Session lifecycle manager for Codekin.
 *
 * Manages creation, deletion, persistence, and auto-restart of Claude sessions.
 * Each session wraps a ClaudeProcess, tracks connected WebSocket clients,
 * maintains an output history buffer for replay, and handles tool permission
 * approval workflows (both control_request and PreToolUse hook paths).
 *
 * Sessions are persisted to ~/.codekin/sessions.json on disk and restored
 * on server startup. Active sessions are automatically restarted after a
 * server restart with staggered delays.
 *
 * Delegates to focused modules:
 * - ApprovalManager: repo-level auto-approval rules for tools/commands
 * - SessionNaming: AI-powered session name generation with retry logic
 * - SessionPersistence: disk I/O for session state
 * - DiffManager: stateless git-diff operations
 * - SessionLifecycle: Claude process start/stop/restart and event wiring
 * - evaluateRestart: pure restart-decision logic (used by SessionLifecycle)
 */

import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, copyFileSync, readdirSync, statSync } from 'fs'
import { homedir } from 'os'
import path from 'path'
import type { WebSocket } from 'ws'
import type { CodingProcess, CodingProvider } from './coding-process.js'
import { buildHandoffInjection, generateHandoff } from './handoff-manager.js'
import { PlanManager } from './plan-manager.js'
import { SessionArchive } from './session-archive.js'
import type { DiffFileStatus, DiffScope, DiffView, PrStatus, ReviewComment, Session, SessionInfo, TaskItem, WorktreeRemovalPreflight, WorktreeState, WsServerMessage } from './types.js'
import { cleanupWorkspace } from './webhook-workspace.js'
import { DATA_DIR, PORT } from './config.js'
import { PreviewGatewayStore } from './preview-gateway-store.js'
import { CanvasStore } from './canvas-store.js'
import { CanvasSessions } from './canvas-sessions.js'
import { PreviewManager } from './preview-manager.js'
import { AppToolCalls } from './app-tool-calls.js'
import { ApprovalManager } from './approval-manager.js'
import { PromptRouter, type PromptResponseOutcome } from './prompt-router.js'
import { isIsolationBlocked, SessionLifecycle } from './session-lifecycle.js'
import { SessionNaming } from './session-naming.js'
import { SessionPersistence } from './session-persistence.js'
import { DiffManager, isValidReviewBase, type ReviewBasePreference } from './diff-manager.js'
import { cachedPrBaseFor, getPrStatus } from './pr-status.js'
import {
  anchorErrorMessage, buildFeedbackPrompt, canModify, checkBody, createAnchor, isAnchorStale, MAX_COMMENTS_PER_SESSION, newComment,
  type AnchorInput, type ReviewAuthor,
} from './review-comments.js'
import { ProcessCoordinator } from './process-coordinator.js'
import { inspectWorktree, prepareWorktree, removeWorktree, type WorktreeCreated, type WorktreeResult } from './worktree-ops.js'
import { describePlace, invalidatePlace } from './places.js'
import { moveDir, validateMoveTarget } from './move-folder.js'
import { buildPlaceNote, describeAttached, validateAttachPath } from './attached-places.js'
import { takesDirsAtSpawn } from './harness-registry.js'
import { discardOrgChanges, getOrgChangeSummary, getOrgDiff } from './org-diff.js'
import { MAX_HISTORY } from './history-window.js'

/** Max API error retries per turn before giving up. */
const MAX_API_RETRIES = 3
/** Base delay for API error retry (doubles each attempt: 3s, 6s, 12s). */
const API_RETRY_BASE_DELAY_MS = 3000
/** How long a session can be idle (no clients, no activity) before its process is stopped. */
const IDLE_SESSION_TIMEOUT_MS = 30 * 60 * 1000 // 30 minutes
/** How often to check for idle sessions. */
const IDLE_CHECK_INTERVAL_MS = 5 * 60 * 1000 // 5 minutes
/** How old a dead session must be before automatic pruning (7 days). */
const STALE_SESSION_AGE_MS = 7 * 24 * 60 * 60 * 1000
/**
 * How old a dead headless session (webhook/workflow/stepflow/agent) must be
 * before automatic pruning. Longer than the interactive threshold because
 * automation pipelines may legitimately leave session metadata around between
 * runs. Orchestrator sessions are exempt (they're meant to be long-lived).
 */
const HEADLESS_STALE_AGE_MS = 30 * 24 * 60 * 60 * 1000
/**
 * Hard cap on the number of completed Claude turns a single headless session
 * may resume across before its claudeSessionId is reset. This bounds the
 * cache-read cost of long-lived background sessions (the orchestrator session
 * in particular accumulates context every poll if not capped). When tripped,
 * the next process spawn starts a fresh Claude conversation.
 */
const MAX_HEADLESS_CONVERSATION_TURNS = 100
/**
 * How long the circuit breaker pauses background activity after a Claude
 * `rate_limit_event` arrives. Picked so a single rate-limit hit doesn't keep
 * generating new traffic until the user notices.
 */
const RATE_LIMIT_COOLDOWN_MS = 60 * 60 * 1000
/** Number of Claude turns before showing a context compression warning. */
const CONTEXT_WARNING_TURN_THRESHOLD = 15
/** Second warning at this threshold. */
const CONTEXT_CRITICAL_TURN_THRESHOLD = 25
/** Patterns in result text that indicate a transient API error worth retrying. */
const API_RETRY_PATTERNS = [
  /api_error/i,
  /internal server error/i,
  /overloaded/i,
  /rate.?limit/i,
  /\b529\b/,
  /\b500\b/,
  /\b502\b/,
  /\b503\b/,
]

/** Sources that represent headless (non-interactive) sessions managed by their own lifecycles. */
const HEADLESS_SOURCES = new Set(['webhook', 'workflow', 'stepflow', 'agent', 'orchestrator', 'routine'])

/** Check whether a session is headless (webhook, workflow, stepflow, agent, orchestrator). */
function isHeadlessSession(session: { source?: string }): boolean {
  return HEADLESS_SOURCES.has(session.source ?? '')
}

/** Why a session was deliberately taken out of service (see onSessionStopped). */
export type SessionStopReason = 'stopped' | 'archived' | 'deleted'

export interface CreateSessionOptions {
  source?: 'manual' | 'webhook' | 'workflow' | 'stepflow' | 'orchestrator' | 'agent' | 'routine'
  id?: string
  groupDir?: string
  model?: string
  /** Reasoning effort (harness-specific level); omit for the harness default. */
  effort?: string
  /** When true, the session is isolated: it will only start in its own git
   *  worktree (created afterwards via createWorktree) and never falls back to
   *  the shared checkout. */
  useWorktree?: boolean
  /** Permission mode for the Claude CLI process. */
  permissionMode?: import('./types.js').PermissionMode
  /** Additional tools to pre-approve via --allowedTools (e.g. 'Bash(curl:*)', 'WebFetch'). */
  allowedTools?: string[]
  /** Extra directories to grant Claude access to via --add-dir. */
  addDirs?: string[]
  /** AI provider to use for this session. Defaults to 'claude'. */
  provider?: import('./coding-process.js').CodingProvider
  /** Org session manifest, injected into the first message (see org-manifest.ts). */
  orgManifest?: string
}


export class SessionManager {
  /** All active (non-archived) sessions, keyed by session UUID. */
  private sessions = new Map<string, Session>()
  /** Reverse lookup: WebSocket → session ID for O(1) client-to-session resolution. */
  /** SQLite archive for closed sessions (persists conversation summaries across restarts). */
  readonly archive: SessionArchive
  /** Canvas items beside each session's chat (docs/CANVAS-SPEC.md). */
  readonly canvas: CanvasSessions
  /** Live previews of dev servers in Canvas (docs/CANVAS-SPEC.md §8); off until ws-server configures ports. */
  readonly previews: PreviewManager
  /** Tool calls MCP Apps in Canvas make on their own server. */
  readonly appToolCalls: AppToolCalls
  /** Exposed so ws-server can pass its port to child Claude processes. */
  _serverPort = PORT
  /** Exposed so ws-server can pass the auth token to child Claude processes. */
  _authToken = ''
  /** Callback to broadcast a message to ALL connected WebSocket clients (set by ws-server on startup). */
  _globalBroadcast: ((msg: WsServerMessage) => void) | null = null
  /** Registered listeners notified when a session's Claude process exits (used by webhook-handler for chained workflows). */
  private _exitListeners: Array<(sessionId: string, code: number | null, signal: string | null, willRestart: boolean) => void> = []
  /** Registered listeners notified when a session emits a prompt (permission or question). */
  private _promptListeners: Array<(sessionId: string, promptType: 'permission' | 'question', toolName: string | undefined, requestId: string | undefined) => void> = []
  /** Registered listeners notified when a session completes a turn (result event). */
  private _resultListeners: Array<(sessionId: string, isError: boolean) => void> = []
  /** Registered listeners notified when a pending prompt is resolved (answered, auto-denied, or timed out). */
  private _promptResolvedListeners: Array<(sessionId: string, requestId: string) => void> = []
  /** Registered listeners notified when a session is deliberately stopped, archived, or deleted. */
  private _stopListeners: Array<(sessionId: string, reason: SessionStopReason) => void> = []
  /** Delegated approval logic (auto-approve patterns, deny-lists, pattern management). */
  private _approvalManager: ApprovalManager
  /** Delegated auto-naming logic (generates session names from first user message via Claude API). */
  private sessionNaming: SessionNaming
  /** Delegated persistence logic (saves/restores session metadata to disk across server restarts). */
  private sessionPersistence: SessionPersistence
  /** Delegated diff operations (git diff, discard changes). */
  private diffManager: DiffManager
  /** Delegated prompt routing and tool approval logic. */
  private promptRouter: PromptRouter
  /** Delegated Claude process lifecycle (start, stop, restart, event wiring). */
  private sessionLifecycle: SessionLifecycle
  /** Interval handle for the idle session reaper. */
  private _idleReaperInterval: ReturnType<typeof setInterval> | null = null
  /**
   * Timestamp (epoch ms) at which the rate-limit circuit breaker expires.
   * Background pollers (e.g. the orchestrator monitor) check {@link isRateLimited}
   * before doing API work, so a single rate-limit hit doesn't generate more
   * traffic until either the cooldown elapses or the user clears it.
   */
  private _rateLimitedUntil = 0

  constructor() {
    this.archive = new SessionArchive()
    this.canvas = new CanvasSessions(new CanvasStore(path.join(DATA_DIR, 'canvas')), {
      getSession: (id) => this.sessions.get(id),
      broadcast: (session, msg) => this.broadcast(session, msg),
      broadcastAndHistory: (session, msg) => this.broadcastAndHistory(session, msg),
      sessionsChanged: () => this._globalBroadcast?.({ type: 'sessions_updated' }),
      itemDeleted: (sessionId, itemId) => { this.previews.forget(sessionId, itemId) },
    })
    this.previews = new PreviewManager({
      getSession: (id) => this.sessions.get(id),
      broadcast: (session, msg) => this.broadcast(session, msg),
      target: (sessionId, itemId) => this.canvas.previewTarget(sessionId, itemId),
      publish: (sessionId, input, source) => this.canvas.publishPreview(sessionId, input, source),
      publishSnapshot: (sessionId, previewItemId, image, meta) => this.canvas.publishSnapshot(sessionId, previewItemId, image, meta),
      // Previews through the relay (docs/SELF-HOSTED-RELAY.md, "Live previews").
      gatewayStore: new PreviewGatewayStore(path.join(DATA_DIR, 'preview-gateway.json')),
      gatewayEnabled: process.env.CANVAS_PREVIEW_GATEWAY?.trim() !== 'off',
    })
    this.appToolCalls = new AppToolCalls({
      appServer: (sessionId, itemId) => this.canvas.mcpAppServer(sessionId, itemId),
      process: (sessionId) => this.sessions.get(sessionId)?.claudeProcess ?? null,
      start: (sessionId) => this.startClaude(sessionId),
    })
    this._approvalManager = new ApprovalManager()
    this.diffManager = new DiffManager()
    this.promptRouter = new PromptRouter({
      getSession: (id) => this.sessions.get(id),
      allSessions: () => this.sessions.values(),
      broadcast: (session, msg) => this.broadcast(session, msg),
      addToHistory: (session, msg) => this.addToHistory(session, msg),
      globalBroadcast: (msg) => this._globalBroadcast?.(msg),
      approvalManager: this._approvalManager,
      promptListeners: this._promptListeners,
      promptResolvedListeners: this._promptResolvedListeners,
      onPlanApproved: (session) => this.onPlanApproved(session),
    })
    // Use a local ref so the getter closures capture `this` (the SessionManager instance)
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this
    this.sessionLifecycle = new SessionLifecycle({
      getSession: (id) => this.sessions.get(id),
      hasSession: (id) => this.sessions.has(id),
      broadcast: (session, msg) => this.broadcast(session, msg),
      addToHistory: (session, msg) => this.addToHistory(session, msg),
      broadcastAndHistory: (session, msg) => this.broadcastAndHistory(session, msg),
      persistToDisk: () => this.persistToDisk(),
      get globalBroadcast() { return self._globalBroadcast },
      get authToken() { return self._authToken },
      get serverPort() { return self._serverPort },
      approvalManager: this._approvalManager,
      promptRouter: this.promptRouter,
      exitListeners: this._exitListeners,
      onSystemInit: (cp, session, model) => this.onSystemInit(cp, session, model),
      onTextEvent: (session, sessionId, text) => this.onTextEvent(session, sessionId, text),
      onThinkingEvent: (session, summary) => this.onThinkingEvent(session, summary),
      onToolOutputEvent: (session, content, isError) => this.onToolOutputEvent(session, content, isError),
      onImageEvent: (session, base64, mediaType) => this.onImageEvent(session, base64, mediaType),
      onMcpApp: (session, call) => { void this.canvas.publishMcpApp(session.id, call) },
      onToolActiveEvent: (session, toolName, toolInput) => this.onToolActiveEvent(session, toolName, toolInput),
      onToolDoneEvent: (session, toolName, summary) => this.onToolDoneEvent(session, toolName, summary),
      handleClaudeResult: (session, sessionId, result, isError) => this.handleClaudeResult(session, sessionId, result, isError),
      buildSessionContext: (session) => this.buildSessionContext(session),
      onRateLimitEvent: (session, sessionId, event) => this.onRateLimitEvent(session, sessionId, event),
    })
    this.sessionPersistence = new SessionPersistence(this.sessions)
    this.sessionNaming = new SessionNaming({
      getSession: (id) => this.sessions.get(id),
      hasSession: (id) => this.sessions.has(id),
      rename: (sessionId, newName) => this.rename(sessionId, newName),
      isRateLimited: () => this.isRateLimited(),
    })
    this.sessionPersistence.restoreFromDisk()
    // Wire PlanManager events and coordinators for restored sessions
    for (const session of this.sessions.values()) {
      this.wirePlanManager(session)
      session.coordinator = this.createCoordinator(session.id)
    }
    // Start idle session reaper
    this._idleReaperInterval = setInterval(() => this.reapIdleSessions(), IDLE_CHECK_INTERVAL_MS)
  }

  /**
   * Stop Claude processes for sessions that have been idle too long.
   * A session is idle when it has no connected clients and no activity
   * for IDLE_SESSION_TIMEOUT_MS. Only stops the process — does not delete
   * the session, so it can be resumed later via --resume.
   * Headless sessions (webhook, workflow, stepflow) are exempt.
   */
  private reapIdleSessions(): void {
    const now = Date.now()
    for (const session of this.sessions.values()) {
      // Skip headless sessions — they are managed by their own lifecycles
      if (isHeadlessSession(session)) continue
      // Skip sessions with connected clients or no running process
      if (session.clients.size > 0 || !session.claudeProcess?.isAlive()) continue
      // Skip sessions that are actively processing
      if (session.isProcessing) continue

      const idleMs = now - session._lastActivityAt
      if (idleMs > IDLE_SESSION_TIMEOUT_MS) {
        console.log(`[idle-reaper] stopping idle session=${session.id} name="${session.name}" idle=${Math.round(idleMs / 60_000)}min`)
        session._stoppedByUser = true // prevent auto-restart
        session.coordinator.teardown()
        session.claudeProcess.removeAllListeners()
        session.claudeProcess.stop()
        session.claudeProcess = null
        session.isProcessing = false
        const msg: WsServerMessage = { type: 'system_message', subtype: 'exit', text: 'Claude process stopped due to inactivity. It will resume when you send a new message.' }
        this.addToHistory(session, msg)
        this.persistToDiskDebounced()
        this._globalBroadcast?.({ type: 'sessions_updated' })
      }
    }

    // Prune stale sessions: no process, no clients, older than the relevant
    // age threshold. Interactive sessions and most headless sessions are
    // pruned (with different thresholds). The orchestrator session is the
    // only true singleton — it's exempt from age-based prune because its
    // identity is recreated by the orchestrator manager if missing, and
    // pruning it would silently drop accumulated memory.
    const staleIds: string[] = []
    for (const session of this.sessions.values()) {
      if (session.claudeProcess?.isAlive()) continue
      if (session.clients.size > 0) continue
      if (session.source === 'orchestrator') continue
      // Archived sessions are kept until the user removes them.
      if (session.archivedAt) continue
      const headless = isHeadlessSession(session)
      const threshold = headless ? HEADLESS_STALE_AGE_MS : STALE_SESSION_AGE_MS
      const ageMs = now - new Date(session.created).getTime()
      if (ageMs > threshold) {
        staleIds.push(session.id)
      }
    }
    for (const id of staleIds) {
      const s = this.sessions.get(id)
      const days = s ? Math.round((now - new Date(s.created).getTime()) / 86_400_000) : 0
      // A session is the only record of the worktree it owns: archive it
      // rather than deleting it, so its files are never orphaned or lost.
      if (s?.worktreePath && existsSync(s.worktreePath)) {
        console.log(`[idle-reaper] archiving stale worktree session=${id} source=${s.source} age=${days}d`)
        this.archiveSession(id)
        continue
      }
      console.log(`[idle-reaper] pruning stale session=${id} source=${s?.source ?? '?'} age=${days}d`)
      this.delete(id)
    }
  }

  /**
   * Whether the rate-limit circuit breaker is currently open.
   * Background pollers (orchestrator monitor, future cron triggers) should
   * check this before doing any Claude API work to avoid worsening a quota
   * situation the user has already hit.
   */
  isRateLimited(): boolean {
    return Date.now() < this._rateLimitedUntil
  }

  /**
   * Handle a `rate_limit_event` from the Claude CLI stream.
   *
   * The CLI emits this event for several distinct situations — observed in
   * practice with `overageStatus` either absent (informational status update,
   * e.g. emitted around process startup / shortly after each turn) or set
   * to a value like 'rejected' (the request was blocked by Anthropic's
   * quota enforcement). Only the second case warrants tripping the circuit
   * breaker: tripping on the informational variant fires false alarms even
   * when the user is at 8% session / 14% weekly usage.
   *
   * Until we have an authoritative list of overageStatus values, treat
   * 'rejected' as the only definitive "blocked" signal and log everything
   * else for diagnostics.
   */
  private onRateLimitEvent(session: Session, sessionId: string, event: Record<string, unknown>): void {
    const overageStatus = typeof event.overageStatus === 'string' ? event.overageStatus : null
    // Always log so we can see what payloads the CLI actually sends —
    // helpful for expanding the trigger list if we learn about more
    // blocking statuses (e.g. 'exceeded'). Truncate to keep the line short.
    console.log(`[rate-limit-event] session=${sessionId} overageStatus=${overageStatus ?? '(none)'} payload=${JSON.stringify(event).slice(0, 300)}`)

    if (overageStatus !== 'rejected') {
      // Informational / status-only event — don't engage the breaker.
      return
    }

    const now = Date.now()
    const wasAlreadyTripped = now < this._rateLimitedUntil
    this._rateLimitedUntil = now + RATE_LIMIT_COOLDOWN_MS
    const minutes = Math.round(RATE_LIMIT_COOLDOWN_MS / 60_000)
    console.warn(`[rate-limit] session=${sessionId} overageStatus=rejected — circuit breaker engaged for ${minutes}min`)
    if (wasAlreadyTripped) return
    const msg: WsServerMessage = {
      type: 'system_message',
      subtype: 'notification',
      text: `Claude rejected a request with rate-limit overage. Codekin will skip background polls (orchestrator monitor) for the next ${minutes} min as a local backoff. This is not your Claude quota reset — check your Anthropic usage page for the actual 5-hour session and weekly limit windows.`,
    }
    this.addToHistory(session, msg)
    this.broadcast(session, msg)
    this._globalBroadcast?.(msg)
  }

  // ---------------------------------------------------------------------------
  // Approval — direct accessor (callers use sessions.approvalManager.xxx)
  // ---------------------------------------------------------------------------

  /** Direct access to the approval manager for callers that need repo-level approval operations. */
  get approvalManager(): ApprovalManager {
    return this._approvalManager
  }

  // ---------------------------------------------------------------------------
  // Naming delegation (preserves public API)
  // ---------------------------------------------------------------------------

  /** Schedule session naming via AI provider. */
  scheduleSessionNaming(sessionId: string): void {
    this.sessionNaming.scheduleSessionNaming(sessionId)
  }

  /** Re-trigger session naming on user interaction. */
  retrySessionNamingOnInteraction(sessionId: string): void {
    this.sessionNaming.retrySessionNamingOnInteraction(sessionId)
  }

  // ---------------------------------------------------------------------------
  // Process coordinator factory
  // ---------------------------------------------------------------------------

  /** Create a ProcessCoordinator for a session.  The coordinator delegates
   *  start/stop to the existing SessionLifecycle methods. */
  createCoordinator(sessionId: string): ProcessCoordinator {
    return new ProcessCoordinator(sessionId, {
      startProcess: (id) => this.sessionLifecycle.startClaude(id),
      stopProcessAndWait: (id) => this.sessionLifecycle.stopClaudeAndWait(id),
    })
  }

  // ---------------------------------------------------------------------------
  // Persistence delegation (preserves public API)
  // ---------------------------------------------------------------------------

  /** Write all sessions to disk as JSON (atomic rename to prevent corruption). */
  persistToDisk(): void {
    this.sessionPersistence.persistToDisk()
  }

  private persistToDiskDebounced(): void {
    this.sessionPersistence.persistToDiskDebounced()
  }

  // ---------------------------------------------------------------------------
  // Session CRUD
  // ---------------------------------------------------------------------------

  /** Create a new session and persist to disk. */
  create(name: string, workingDir: string, options?: CreateSessionOptions): Session {
    const id = options?.id ?? randomUUID()
    const session: Session = {
      id,
      name,
      workingDir,
      groupDir: options?.groupDir,
      ...(options?.useWorktree ? { executionMode: 'isolated' as const, worktreeState: 'preparing' as const } : {}),
      created: new Date().toISOString(),
      source: options?.source ?? 'manual',
      provider: options?.provider ?? 'claude',
      model: options?.model,
      effort: options?.effort,
      permissionMode: options?.permissionMode,
      allowedTools: options?.allowedTools,
      addDirs: options?.addDirs,
      ...(options?.orgManifest ? { pendingOrgManifest: options.orgManifest } : {}),
      claudeProcess: null,
      clients: new Set(),
      outputHistory: [],
      claudeSessionId: null,
      restartCount: 0,
      lastRestartAt: null,
      _stoppedByUser: false,
      _isStarting: false,
      _wasActiveBeforeRestart: false,
      _apiRetry: { count: 0 },
      _turnCount: 0,
      _claudeTurnCount: 0,
      _namingAttempts: 0,
      _noOutputExitCount: 0,
      _lifetimeRestarts: 0,
      isProcessing: false,
      pendingControlRequests: new Map(),
      pendingToolApprovals: new Map(),
      _leaveGraceTimer: null,
      _lastActivityAt: Date.now(),
      planManager: new PlanManager(),
      coordinator: null as unknown as ProcessCoordinator, // set below
    }
    session.coordinator = this.createCoordinator(id)
    this.wirePlanManager(session)
    this.sessions.set(id, session)
    this.persistToDisk()
    this._globalBroadcast?.({ type: 'sessions_updated' })
    return session
  }

  /**
   * Create (or reuse) a git worktree for a session as a sibling directory of
   * the project root, and point the session at it.
   * Returns the worktree path on success, or null on failure.
   *
   * @param targetBranch — use this as the worktree branch name instead of
   *   the default `wt/{shortId}`. The orchestrator uses this to create the
   *   worktree directly on the desired feature branch so Claude doesn't
   *   need to create a second branch.
   * @param baseBranch — create the worktree branch from this ref (e.g.
   *   'main'). Defaults to auto-detecting the default branch. Prevents
   *   worktrees from accidentally branching off a random HEAD.
   */
  async createWorktree(sessionId: string, workingDir: string, targetBranch?: string, baseBranch?: string): Promise<string | null> {
    const result = await this.prepareSessionWorktree(sessionId, workingDir, targetBranch, baseBranch)
    return result.ok ? result.path : null
  }

  /**
   * Like {@link createWorktree}, but returns a structured result with the
   * failure reason. Never deletes existing directories or commits; see
   * worktree-ops.ts for the invariants.
   */
  async prepareSessionWorktree(sessionId: string, workingDir: string, targetBranch?: string, baseBranch?: string): Promise<WorktreeResult> {
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, code: 'session_not_found', message: `Session ${sessionId} not found.` }

    const isolated = session.executionMode === 'isolated'
    if (isolated) this.setWorktreeState(session, 'preparing')

    const shortId = sessionId.slice(0, 8)
    const result = await prepareWorktree({
      sourceDir: workingDir,
      ownerId: shortId,
      branch: targetBranch ?? `${this.getWorktreeBranchPrefix()}${shortId}`,
      // Caller-supplied branches may hold unique work and are never reset.
      generatedBranch: !targetBranch,
      baseBranch,
      ownedPath: session.worktreePath,
    })
    // The session may have been deleted while git was running.
    if (this.sessions.get(sessionId) !== session) return result
    if (!result.ok) {
      console.error(`[worktree] Failed to create worktree for session ${sessionId}: ${result.message}`)
      // Only a session that requires isolation is blocked by the failure; a
      // session moving out of the shared checkout simply stays where it is.
      if (isolated) this.setWorktreeState(session, 'failed', result.message)
      return result
    }

    const previousDir = session.workingDir
    session.groupDir = result.repoRoot  // Group under original repo in sidebar
    session.workingDir = result.path
    session.worktreePath = result.path
    session.worktreeBranch = result.branch
    if (result.baseRef) session.worktreeBase = result.baseRef
    session.executionMode = 'isolated'

    // Copy Claude CLI session data to the worktree's project storage dir.
    // startClaude() will use --resume (not --session-id) to continue the
    // session, which should find the JSONL globally. The copy here ensures
    // it's also available in the worktree's project dir as a safety net.
    if (session.claudeSessionId && previousDir !== result.path) {
      try {
        this.migrateClaudeSession(session.claudeSessionId, session.claudeSessionId, previousDir, result.path, session)
        console.log(`[worktree] Copied Claude session ${session.claudeSessionId} to worktree project dir`)
      } catch (err) {
        console.warn(`[worktree] Failed to migrate session data:`, err instanceof Error ? err.message : err)
      }
    }

    this.setWorktreeState(session, 'ready')
    return result
  }

  /** Record worktree readiness, persist it and tell clients. */
  private setWorktreeState(session: Session, state: WorktreeState, error?: string): void {
    session.worktreeState = state
    session.worktreeError = error
    session._worktreeReported = false
    this.persistToDisk()
    this._globalBroadcast?.({ type: 'sessions_updated' })
  }

  /**
   * Recreate a failed or missing worktree for an isolated session, then start
   * it and deliver any input held while it was unavailable. An existing
   * branch (and its commits) is checked out again rather than recreated.
   */
  async retryWorktree(sessionId: string): Promise<WorktreeResult> {
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, code: 'session_not_found', message: `Session ${sessionId} not found.` }
    if (session.executionMode !== 'isolated') {
      return { ok: false, code: 'git_failed', message: 'This session does not use an isolated worktree.' }
    }
    if (session.worktreeState === 'preparing') {
      return { ok: false, code: 'git_failed', message: 'A worktree is already being prepared.' }
    }
    const generated = `${this.getWorktreeBranchPrefix()}${sessionId.slice(0, 8)}`
    const branch = session.worktreeBranch && session.worktreeBranch !== generated ? session.worktreeBranch : undefined
    const repoDir = session.groupDir ?? session.workingDir
    const result = await this.prepareSessionWorktree(sessionId, repoDir, branch)
    if (result.ok) this.resumeAfterWorktreeChange(session, `Worktree ready: ${result.path}`)
    return result
  }

  /**
   * Explicitly switch an isolated session to the shared checkout. This is the
   * only way an isolated session runs outside its worktree; the worktree and
   * its branch, if any, are left untouched.
   */
  useExistingCheckout(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session || session.executionMode !== 'isolated') return false
    if (session.worktreeState === 'preparing') return false
    const checkout = session.groupDir ?? session.workingDir
    if (session.claudeProcess?.isAlive()) this.stopClaude(sessionId)
    session.executionMode = 'existing-checkout'
    session.workingDir = checkout
    session.worktreePath = undefined
    session.worktreeState = undefined
    session.worktreeError = undefined
    this.persistToDisk()
    this._globalBroadcast?.({ type: 'sessions_updated' })
    this.resumeAfterWorktreeChange(session, `Switched to the shared checkout: ${checkout}`)
    return true
  }

  /**
   * A new isolated session's worktree is ready: say where it branched from,
   * then start the agent with any input sent while it was being prepared.
   */
  startPreparedSession(sessionId: string, result: WorktreeCreated): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    const from = result.baseRef ? ` (branched from ${result.baseRef})` : ''
    this.resumeAfterWorktreeChange(session, `Worktree ready: ${result.path}${from}`)
  }

  /** Announce a working-directory change, then start the session with any held input. */
  private resumeAfterWorktreeChange(session: Session, notice: string): void {
    const msg: WsServerMessage = { type: 'system_message', subtype: 'notification', text: notice }
    this.addToHistory(session, msg)
    this.broadcast(session, msg)
    const held = session._heldInputs ?? []
    session._heldInputs = undefined
    if (held.length === 0) this.startClaude(session.id)
    else this.sendInput(session.id, held.join('\n\n'))
  }

  /**
   * Archive a session: stop its process, cancel any pending start, and hide it
   * from the active list. Its transcript, provider session, worktree and branch
   * are kept, so {@link resumeSession} continues exactly where it left off.
   */
  archiveSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session || session.source === 'orchestrator') return false
    if (session.archivedAt) return true
    session.archivedAt = new Date().toISOString()
    session._heldInputs = undefined
    session._stoppedByUser = true
    session.coordinator.teardown()
    this.stopClaude(sessionId)
    session.isProcessing = false
    this.emitStopped(sessionId, 'archived')
    const msg: WsServerMessage = {
      type: 'system_message',
      subtype: 'notification',
      text: 'Session archived. Its worktree and branch are kept; resume it from the Archive tab.',
    }
    this.addToHistory(session, msg)
    this.broadcast(session, msg)
    this.persistToDisk()
    this._globalBroadcast?.({ type: 'sessions_updated' })
    return true
  }

  /**
   * Return an archived session to the active list. The process is not started
   * here; it starts on the next input, after the usual isolation checks.
   */
  resumeSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session?.archivedAt) return false
    session.archivedAt = undefined
    session._stoppedByUser = false
    session._lastActivityAt = Date.now()
    this.persistToDisk()
    this._globalBroadcast?.({ type: 'sessions_updated' })
    return true
  }

  /**
   * Report what removing a session's working files would affect. Removal is
   * safe only with no uncommitted or untracked files and no other session
   * working inside the worktree. Commits are always kept on the branch.
   */
  async getRemovalPreflight(sessionId: string): Promise<WorktreeRemovalPreflight | null> {
    const session = this.sessions.get(sessionId)
    if (!session) return null
    const worktreePath = session.worktreePath ?? null
    if (!worktreePath || session.worktreeState === 'removed') {
      return { worktreePath, exists: false, modified: [], untracked: [], uniqueCommits: null, referencedBy: [], safe: false, blockers: ['This session has no working files to remove.'] }
    }
    const inspection = await inspectWorktree(worktreePath)
    const inside = (dir: string) => dir === worktreePath || dir.startsWith(worktreePath + path.sep)
    const referencedBy = [...this.sessions.values()]
      .filter(s => s.id !== sessionId && inside(s.workingDir))
      .map(s => s.id)
    const blockers: string[] = []
    if (!inspection.exists) blockers.push('The worktree no longer exists.')
    if (inspection.modified.length) blockers.push(`${inspection.modified.length} file(s) have uncommitted changes.`)
    if (inspection.untracked.length) blockers.push(`${inspection.untracked.length} untracked file(s) would be lost.`)
    if (referencedBy.length) blockers.push(`${referencedBy.length} other session(s) are working in this worktree.`)
    return {
      worktreePath,
      branch: inspection.branch ?? session.worktreeBranch,
      exists: inspection.exists,
      modified: inspection.modified,
      untracked: inspection.untracked,
      uniqueCommits: inspection.uniqueCommits,
      referencedBy,
      safe: blockers.length === 0,
      blockers,
    }
  }

  /**
   * Remove an archived session's working files after a fresh preflight. The
   * branch, transcript and session record are kept, so resuming and retrying
   * recreates the worktree from the branch. Never forces removal.
   */
  async removeSessionWorktree(sessionId: string): Promise<{ removed: boolean; preflight: WorktreeRemovalPreflight | null; reason?: string }> {
    const session = this.sessions.get(sessionId)
    if (!session) return { removed: false, preflight: null, reason: 'Session not found.' }
    if (!session.archivedAt) return { removed: false, preflight: null, reason: 'Archive the session before removing its working files.' }
    await this.stopClaudeAndWait(sessionId)
    const preflight = await this.getRemovalPreflight(sessionId)
    if (!preflight?.safe || !preflight.worktreePath) {
      return { removed: false, preflight, reason: preflight?.blockers.join(' ') ?? 'Nothing to remove.' }
    }
    const { removed, reason } = await removeWorktree(preflight.worktreePath, session.groupDir ?? preflight.worktreePath)
    if (!removed) return { removed: false, preflight, reason }
    session.worktreeState = 'removed'
    session.worktreeError = undefined
    session._worktreeReported = false
    this.persistToDisk()
    this._globalBroadcast?.({ type: 'sessions_updated' })
    return { removed: true, preflight }
  }

  /**
   * Resolve the Claude CLI project storage directory for a given working dir.
   * Claude encodes the absolute path by replacing `/` with `-`.
   */
  private claudeProjectPath(cwd: string): string {
    const encoded = cwd.replace(/\//g, '-')
    return path.join(homedir(), '.claude', 'projects', encoded)
  }

  /**
   * Copy Claude CLI session data from the original project storage to
   * the target directory's project storage.  When oldId === newId the
   * file is copied without renaming, preserving internal sessionId fields.
   * Claude CLI determines session storage from the CWD, so for worktree
   * migrations the JSONL must be placed in the worktree's project dir.
   */
  private migrateClaudeSession(oldId: string, newId: string, originalDir: string, targetDir: string, session?: Session): void {
    const srcProjectDir = this.claudeProjectPath(originalDir)
    const dstProjectDir = this.claudeProjectPath(targetDir)
    const srcJsonl = path.join(srcProjectDir, `${oldId}.jsonl`)

    if (!existsSync(srcJsonl)) {
      console.warn(`[worktree] No session JSONL at ${srcJsonl}, conversation history will not be preserved`)
      if (session) {
        const warningMsg: WsServerMessage = {
          type: 'system_message',
          subtype: 'notification',
          text: 'Conversation history could not be preserved during worktree migration. The session will continue without prior context.',
        }
        this.addToHistory(session, warningMsg)
        this.broadcast(session, warningMsg)
      }
      return
    }

    // Claude CLI determines session storage from the CWD, not CLAUDE_PROJECT_DIR.
    // The worktree has a different CWD, so we must copy the JSONL into the
    // worktree's project storage directory for --session-id to find it.
    mkdirSync(dstProjectDir, { recursive: true })
    copyFileSync(srcJsonl, path.join(dstProjectDir, `${newId}.jsonl`))
    console.log(`[worktree] Copied session JSONL ${oldId} → ${newId} (${srcProjectDir} → ${dstProjectDir})`)

    // Copy session subdirectory (subagents/, tool-results/) if it exists
    const srcSessionDir = path.join(srcProjectDir, oldId)
    if (existsSync(srcSessionDir) && statSync(srcSessionDir).isDirectory()) {
      this.copyDirRecursive(srcSessionDir, path.join(dstProjectDir, newId))
      console.log(`[worktree] Copied session subdirectory ${oldId} → ${newId}`)
    }
  }

  /** Recursively copy a directory. */
  private copyDirRecursive(src: string, dst: string): void {
    mkdirSync(dst, { recursive: true })
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      const srcPath = path.join(src, entry.name)
      const dstPath = path.join(dst, entry.name)
      if (entry.isDirectory()) {
        this.copyDirRecursive(srcPath, dstPath)
      } else {
        copyFileSync(srcPath, dstPath)
      }
    }
  }

  /**
   * Remove a session's worktree if it is clean. Git refuses to remove a
   * worktree with modified or untracked files; such a worktree is retained
   * rather than force-deleted. The branch is always kept. Runs
   * asynchronously and never throws — session deletion must not be blocked
   * by cleanup. Retries once in case of a transient failure (e.g. a lock).
   */
  private cleanupWorktree(worktreePath: string, repoDir: string, attempt = 1): void {
    const MAX_CLEANUP_ATTEMPTS = 2
    const RETRY_DELAY_MS = 3000

    void (async () => {
      const { removed, reason } = await removeWorktree(worktreePath, repoDir)
      if (removed) {
        console.log(`[worktree] Cleaned up worktree: ${worktreePath}`)
      } else if (attempt < MAX_CLEANUP_ATTEMPTS) {
        console.warn(`[worktree] Could not remove worktree ${worktreePath} (attempt ${attempt}/${MAX_CLEANUP_ATTEMPTS}): ${reason} — retrying in ${RETRY_DELAY_MS}ms`)
        setTimeout(() => this.cleanupWorktree(worktreePath, repoDir, attempt + 1), RETRY_DELAY_MS)
      } else {
        console.warn(`[worktree] Retained worktree ${worktreePath}: ${reason}`)
      }
    })()
  }

  /** Get the configured worktree branch prefix (defaults to 'wt/'). */
  getWorktreeBranchPrefix(): string {
    return this.archive.getSetting('worktree_branch_prefix', 'wt/')
  }

  /** Set the worktree branch prefix. */
  setWorktreeBranchPrefix(prefix: string): void {
    this.archive.setSetting('worktree_branch_prefix', prefix)
  }

  /** Register a listener called when any session's Claude process exits.
   *  The `willRestart` flag indicates whether the session will be auto-restarted. */
  onSessionExit(listener: (sessionId: string, code: number | null, signal: string | null, willRestart: boolean) => void): () => void {
    this._exitListeners.push(listener)
    return () => {
      const idx = this._exitListeners.indexOf(listener)
      if (idx >= 0) this._exitListeners.splice(idx, 1)
    }
  }

  /** Register a listener called when any session emits a prompt (permission request or question). */
  onSessionPrompt(listener: (sessionId: string, promptType: 'permission' | 'question', toolName: string | undefined, requestId: string | undefined) => void): () => void {
    this._promptListeners.push(listener)
    return () => {
      const idx = this._promptListeners.indexOf(listener)
      if (idx >= 0) this._promptListeners.splice(idx, 1)
    }
  }

  /** Register a listener called when a pending prompt stops pending — answered,
   *  auto-denied, or timed out. Fires once per resolved requestId. */
  onSessionPromptResolved(listener: (sessionId: string, requestId: string) => void): () => void {
    this._promptResolvedListeners.push(listener)
    return () => {
      const idx = this._promptResolvedListeners.indexOf(listener)
      if (idx >= 0) this._promptResolvedListeners.splice(idx, 1)
    }
  }

  /** Register a listener called when a session is deliberately stopped by a
   *  user, archived, or deleted. Unlike {@link onSessionExit} this fires even
   *  though the process's own listeners were detached before it was killed. */
  onSessionStopped(listener: (sessionId: string, reason: SessionStopReason) => void): () => void {
    this._stopListeners.push(listener)
    return () => {
      const idx = this._stopListeners.indexOf(listener)
      if (idx >= 0) this._stopListeners.splice(idx, 1)
    }
  }

  private emitPromptResolved(sessionId: string, requestId: string): void {
    for (const listener of this._promptResolvedListeners) {
      try { listener(sessionId, requestId) } catch { /* listener error */ }
    }
  }

  private emitStopped(sessionId: string, reason: SessionStopReason): void {
    for (const listener of this._stopListeners) {
      try { listener(sessionId, reason) } catch { /* listener error */ }
    }
  }

  /** Register a listener called when any session completes a turn (result event). */
  onSessionResult(listener: (sessionId: string, isError: boolean) => void): () => void {
    this._resultListeners.push(listener)
    return () => {
      const idx = this._resultListeners.indexOf(listener)
      if (idx >= 0) this._resultListeners.splice(idx, 1)
    }
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id)
  }

  /** Get all sessions that have pending prompts (waiting for approval or answer). */
  getPendingPrompts(): Array<{
    sessionId: string
    sessionName: string
    source: string
    prompts: Array<{ requestId: string; promptType: 'permission' | 'question'; toolName: string; toolInput: Record<string, unknown> }>
  }> {
    return this.promptRouter.getPendingPrompts()
  }

  /** Clear the isProcessing flag for a session and broadcast the update. */
  clearProcessingFlag(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session && session.isProcessing) {
      session.isProcessing = false
      this._globalBroadcast?.({ type: 'sessions_updated' })
    }
  }

  private serializeSession(s: Session): SessionInfo {
    return {
      id: s.id,
      name: s.name,
      created: s.created,
      active: s.claudeProcess?.isAlive() ?? false,
      isProcessing: s.isProcessing,
      workingDir: s.workingDir,
      groupDir: s.groupDir,
      worktreePath: s.worktreePath,
      executionMode: s.executionMode,
      worktreeState: s.worktreeState,
      worktreeError: s.worktreeError,
      worktreeBranch: s.worktreeBranch,
      worktreeBase: s.worktreeBase,
      reviewBase: s.reviewBase,
      archivedAt: s.archivedAt,
      controller: s.controller,
      connectedClients: s.clients.size,
      lastActivity: new Date(s._lastActivityAt).toISOString(),
      lastTurnAt: s.lastTurnAt,
      source: s.source,
      provider: s.provider,
      model: s.model,
      place: describePlace(s.groupDir ?? s.workingDir),
      ...(s.addDirs?.length ? { attached: describeAttached(s.addDirs) } : {}),
      ...canvasField(this.canvas.summary(s.id)),
    }
  }

  /** The Codekin session an OpenCode session belongs to (OpenCode's Canvas tools name it). */
  findOpenCodeSession(openCodeSessionId: string): string | undefined {
    for (const s of this.sessions.values()) {
      if (s.provider !== 'opencode') continue
      if (s.claudeSessionId === openCodeSessionId || s.claudeProcess?.getSessionId() === openCodeSessionId) return s.id
    }
    return undefined
  }

  list(): SessionInfo[] {
    return Array.from(this.sessions.values())
      .filter((s) => s.source !== 'orchestrator' && !s.archivedAt)
      .map((s) => this.serializeSession(s))
  }

  /** Archived sessions (resumable, with their worktrees kept), newest first. */
  listArchived(): SessionInfo[] {
    return Array.from(this.sessions.values())
      .filter((s) => !!s.archivedAt)
      .sort((a, b) => (b.archivedAt ?? '').localeCompare(a.archivedAt ?? ''))
      .map((s) => this.serializeSession(s))
  }

  /** List ALL sessions including orchestrator — used by orchestrator cleanup endpoints. */
  listAll(): SessionInfo[] {
    return Array.from(this.sessions.values())
      .map((s) => this.serializeSession(s))
  }

  rename(sessionId: string, newName: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    session.name = newName
    this.persistToDiskDebounced()
    // Broadcast to all clients in this session
    this.broadcast(session, { type: 'session_name_update', sessionId, name: newName })
    return true
  }

  /** Add a WebSocket client to a session. Returns the session or undefined if not found.
   *  Re-broadcasts any pending approval/control prompts so the joining client sees them. */
  join(sessionId: string, ws: WebSocket): Session | undefined {
    const session = this.sessions.get(sessionId)
    if (!session) return undefined

    // Cancel pending auto-deny from leave grace period
    if (session._leaveGraceTimer) {
      clearTimeout(session._leaveGraceTimer)
      session._leaveGraceTimer = null
    }

    session.clients.add(ws)
    session._lastActivityAt = Date.now()

    // Re-broadcast pending tool approval prompts (PreToolUse hook path)
    for (const pending of session.pendingToolApprovals.values()) {
      if (pending.promptMsg) {
        console.log(`[session] re-broadcasting pending tool approval on join: ${pending.toolName}`)
        this.broadcast(session, pending.promptMsg)
      }
    }

    // Re-broadcast pending control request prompts (AskUserQuestion, Bash fallback)
    for (const pending of session.pendingControlRequests.values()) {
      if (pending.promptMsg) {
        console.log(`[session] re-broadcasting pending control request on join: ${pending.toolName}`)
        this.broadcast(session, pending.promptMsg)
      }
    }

    // Approvals denied while nobody was watching (a timed-out prompt) are in
    // the transcript, but a returning user scrolls past history — say so up front.
    const missed = session._missedAutoDenials
    if (missed && missed.length > 0) {
      session._missedAutoDenials = []
      const message = missed.length === 1
        ? `While you were away: ${missed[0]}`
        : `While you were away, ${missed.length} approval requests were automatically denied — see the transcript.`
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'error', message }))
    }

    return session
  }

  /**
   * Sessions a person drives keep their pending prompts when the last viewer
   * leaves: a phone that locks or switches apps drops its socket, and the
   * prompt must still be there when it comes back (join re-sends it).
   * Agent sessions are answered by their orchestrator. Only unattended
   * automation (webhook, workflow, stepflow, orchestrator) is auto-denied,
   * so a viewer who glanced at it does not leave it blocked.
   */
  private keepsPromptsWhenUnwatched(session: Session): boolean {
    // Routine steps run while nobody watches: their prompts wait for the
    // user (who is notified) until the step's own timeout.
    return session.source === 'manual' || session.source === 'agent' || session.source === 'routine'
  }

  /** Remove a WebSocket client from a session. Unattended sessions auto-deny pending prompts once the last client has been gone for a grace period. */
  leave(sessionId: string, ws: WebSocket): void {
    const session = this.sessions.get(sessionId)
    if (session) {
      session.clients.delete(ws)

      // If no clients remain, wait a grace period before auto-denying.
      // This prevents false denials when the user is just refreshing the page.
      // The grace period must be long enough for the client to complete its
      // reconnect flow: zombie retry pings (up to 6s) + auth check + WS handshake.
      if (session.clients.size === 0) {
        if (this.keepsPromptsWhenUnwatched(session)) {
          const pending = session.pendingControlRequests.size + session.pendingToolApprovals.size
          if (pending > 0) {
            console.log(`[session] last client left, keeping ${pending} pending prompt(s) until a client rejoins`)
          }
          return
        }
        if (session._leaveGraceTimer) clearTimeout(session._leaveGraceTimer)

        session._leaveGraceTimer = setTimeout(() => {
          session._leaveGraceTimer = null
          // Re-check: if still no clients after grace period, auto-deny
          if (session.clients.size === 0) {
            const deniedTools: string[] = []
            if (session.pendingControlRequests.size > 0) {
              console.log(`[session] last client left, auto-denying ${session.pendingControlRequests.size} pending control requests`)
              for (const [requestId, pending] of session.pendingControlRequests) {
                deniedTools.push(pending.toolName)
                session.claudeProcess?.sendControlResponse(requestId, 'deny')
              }
              const deniedIds = [...session.pendingControlRequests.keys()]
              session.pendingControlRequests.clear()
              for (const id of deniedIds) this.emitPromptResolved(sessionId, id)
            }
            if (session.pendingToolApprovals.size > 0) {
              console.log(`[session] last client left, auto-denying ${session.pendingToolApprovals.size} pending tool approval(s)`)
              for (const [reqId, pending] of session.pendingToolApprovals) {
                deniedTools.push(pending.toolName)
                pending.resolve({ allow: false, always: false })
                this.broadcast(session, { type: 'prompt_dismiss', requestId: reqId })
              }
              const deniedIds = [...session.pendingToolApprovals.keys()]
              session.pendingToolApprovals.clear()
              for (const id of deniedIds) this.emitPromptResolved(sessionId, id)
            }
            // Record the auto-denial in history so a rejoining user can see
            // why Claude stopped instead of being silently confused.
            if (deniedTools.length > 0) {
              this.addToHistory(session, {
                type: 'system_message',
                subtype: 'error',
                text: `All clients disconnected — automatically denied ${deniedTools.length} pending approval request(s): ${[...new Set(deniedTools)].join(', ')}.`,
              })
            }
          }
        }, 10_000)
      }
    }
  }

  /** Delete a session: kill its process, notify clients, remove from memory and disk. */
  delete(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false

    // Prevent auto-restart when deleting — coordinator.teardown() cancels all
    // lifecycle timers (restart, API retry) and sets userStopped.
    session._stoppedByUser = true
    session.coordinator.teardown()
    if (session._namingTimer) clearTimeout(session._namingTimer)
    if (session._leaveGraceTimer) clearTimeout(session._leaveGraceTimer)

    // Kill claude process if running — remove listeners first to prevent the
    // exit handler from triggering an auto-restart on a deleted session.
    // Wait for the process to fully exit before worktree cleanup so we don't
    // run `git worktree remove` while Claude is still performing git operations.
    const exitPromise = session.claudeProcess
      ? (() => {
          const cp = session.claudeProcess
          cp.removeAllListeners()
          cp.stop()
          session.claudeProcess = null
          return cp.waitForExit()
        })()
      : Promise.resolve()

    this.archiveSessionIfWorthSaving(session)
    this.emitStopped(sessionId, 'deleted')

    // Clean up git worktree if this session used one — deferred until process exits
    if (session.worktreePath) {
      const wtPath = session.worktreePath
      const repoDir = session.groupDir ?? session.workingDir
      void exitPromise.then(() => this.cleanupWorktree(wtPath, repoDir))
    }

    // Clean up webhook workspace directory if applicable
    if (session.source === 'webhook' || session.source === 'stepflow') {
      cleanupWorkspace(sessionId)
    }

    // Notify connected clients
    this.broadcast(session, { type: 'session_deleted', message: 'Session was deleted' })

    // Disconnect all clients from this session
    session.clients.clear()

    this.sessions.delete(sessionId)
    this.canvas.removeSession(sessionId)
    this.previews.removeSession(sessionId)
    this.appToolCalls.forgetSession(sessionId)
    this.persistToDisk()
    this._globalBroadcast?.({ type: 'sessions_updated' })
    return true
  }

  /**
   * Archive a session if it has enough output to be worth saving (>= 150 chars).
   * Skips sessions with trivially short or empty output to avoid cluttering the archive.
   */
  private archiveSessionIfWorthSaving(session: Session): void {
    const totalOutputLength = session.outputHistory
      .filter((m): m is { type: 'output'; data: string } => m.type === 'output')
      .reduce((sum, m) => sum + m.data.length, 0)
    if (totalOutputLength < 150) return // Too short to be meaningful session output

    // If session was never named (still has hub: prefix), derive a name from the
    // first user message or fall back to a short ID-based placeholder.
    let archiveName = session.name
    if (archiveName.startsWith('hub:')) {
      const firstUserMsg = (session._namingUserInput ?? session._lastUserInput)?.slice(0, 60)?.trim()
      archiveName = firstUserMsg || `session-${session.id.slice(0, 8)}`
    }
    try {
      this.archive.archive({
        id: session.id,
        name: archiveName,
        workingDir: session.workingDir,
        groupDir: session.groupDir,
        source: session.source,
        created: session.created,
        outputHistory: session.outputHistory,
      })
    } catch (err) {
      console.error('[session-manager] Failed to archive session:', err)
    }
  }

  // ---------------------------------------------------------------------------
  // Claude process lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Spawn (or re-spawn) a Claude CLI process for a session.
   * Delegates to SessionLifecycle.
   */
  startClaude(sessionId: string): boolean {
    return this.sessionLifecycle.startClaude(sessionId)
  }

  /**
   * Wait for a session's Claude process to emit its system_init event.
   * Delegates to SessionLifecycle.
   */
  waitForReady(sessionId: string, timeoutMs = 30_000): Promise<boolean> {
    return this.sessionLifecycle.waitForReady(sessionId, timeoutMs)
  }

  /** Broadcast a message and add it to the session's output history. */
  private broadcastAndHistory(session: Session, msg: WsServerMessage): void {
    this.addToHistory(session, msg)
    this.broadcast(session, msg)
  }

  /**
   * Wire PlanManager events for a session.
   * Called once at session creation (not per-process, since PlanManager outlives restarts).
   * Idempotent — guards against double-wiring on restore + restart.
   */
  private wirePlanManager(session: Session): void {
    if (session._planManagerWired) return
    session._planManagerWired = true

    const pm = session.planManager

    pm.on('planning_mode', (active) => {
      this.broadcastAndHistory(session, { type: 'planning_mode', active })
    })
  }

  private onSystemInit(cp: CodingProcess, session: Session, model: string): void {
    session.claudeSessionId = cp.getSessionId()
    const previousModel = session._lastReportedModel
    session._lastReportedModel = model
    // Only show the model message on first init or when the model changes.
    if (!previousModel || previousModel !== model) {
      this.broadcastAndHistory(session, { type: 'system_message', subtype: 'init', text: `Model: ${model}`, model })
    }
  }

  private onTextEvent(session: Session, sessionId: string, text: string): void {
    this.broadcastAndHistory(session, { type: 'output', data: text })
    if (session.name.startsWith('hub:') && !session._namingTimer) {
      this.scheduleSessionNaming(sessionId)
    }
  }

  private onThinkingEvent(session: Session, summary: string): void {
    this.broadcast(session, { type: 'thinking', summary })
  }

  private onToolOutputEvent(session: Session, content: string, isError: boolean): void {
    this.broadcastAndHistory(session, { type: 'tool_output', content, isError })
  }

  private onImageEvent(session: Session, base64: string, mediaType: string): void {
    this.broadcastAndHistory(session, { type: 'image', base64, mediaType })
  }

  private onToolActiveEvent(session: Session, toolName: string, toolInput: string | undefined): void {
    this.broadcastAndHistory(session, { type: 'tool_active', toolName, toolInput })
  }

  private onToolDoneEvent(session: Session, toolName: string, summary: string | undefined): void {
    this.broadcastAndHistory(session, { type: 'tool_done', toolName, summary })
  }


  /**
   * Handle a Claude process 'result' event: update session state, apply API
   * retry logic for transient errors, broadcast result to clients, and trigger
   * session naming on first completed turn.
   */
  private handleClaudeResult(session: Session, sessionId: string, result: string, isError: boolean): void {
    session.isProcessing = false
    session.lastTurnAt = new Date().toISOString()
    session._claudeTurnCount++
    this._globalBroadcast?.({ type: 'sessions_updated' })

    // Headless conversation cap: long-lived background sessions (orchestrator,
    // workflow, etc.) accumulate context across every resume, and cache-read
    // tokens grow with that context. Once a headless session has gone past
    // MAX_HEADLESS_CONVERSATION_TURNS, drop claudeSessionId so the next process
    // spawn starts a fresh Claude conversation and the per-call cost resets.
    if (
      isHeadlessSession(session) &&
      session.claudeSessionId &&
      session._claudeTurnCount > MAX_HEADLESS_CONVERSATION_TURNS
    ) {
      console.warn(`[headless-cap] session=${sessionId} source=${session.source} turns=${session._claudeTurnCount} > ${MAX_HEADLESS_CONVERSATION_TURNS} — clearing claudeSessionId so next spawn starts fresh`)
      session.claudeSessionId = null
      session._claudeTurnCount = 0
    }

    // Attempt API retry for transient errors — returns true if a retry was scheduled
    if (isError && this.handleApiRetry(session, sessionId, result)) {
      return
    }

    // Warn about context window pressure at turn thresholds
    this.checkContextWarning(session)

    this.finalizeResult(session, sessionId, result, isError)
    this.applyPendingEffort(session)
  }

  /**
   * Emit a notification when the session has had enough turns that Claude's
   * context window may start compressing older messages. Uses simple turn-count
   * heuristic — imprecise but zero-risk and protocol-independent.
   */
  private checkContextWarning(session: Session): void {
    const turns = session._claudeTurnCount

    if (turns === CONTEXT_WARNING_TURN_THRESHOLD) {
      const msg: WsServerMessage = {
        type: 'system_message',
        subtype: 'notification',
        text: `This session has ${turns} turns. Claude may begin compressing older messages from its context window. Earlier parts of the conversation may no longer be fully available to Claude.`,
      }
      this.broadcastAndHistory(session, msg)
    } else if (turns === CONTEXT_CRITICAL_TURN_THRESHOLD) {
      const msg: WsServerMessage = {
        type: 'system_message',
        subtype: 'notification',
        text: `This session has ${turns} turns. Claude's context window is likely under pressure — older messages may have been compressed or dropped. Consider starting a new session for best results.`,
      }
      this.broadcastAndHistory(session, msg)
    }
  }

  /**
   * Detect transient API errors and schedule an automatic retry.
   * Returns true if a retry was scheduled (caller should skip result broadcast).
   */
  private handleApiRetry(session: Session, sessionId: string, result: string): boolean {
    if (!session._lastUserInput || !this.isRetryableApiError(result)) {
      session._apiRetry.count = 0
      session._apiRetry.scheduled = false
      return false
    }

    // Skip retry if the original input is older than 60 seconds — context has likely moved on
    if (session._lastUserInputAt && Date.now() - session._lastUserInputAt > 60_000) {
      console.log(`[api-retry] skipping stale retry for session=${sessionId} (input age=${Math.round((Date.now() - session._lastUserInputAt) / 1000)}s)`)
      session._apiRetry.count = 0
      session._apiRetry.scheduled = false
      return false
    }

    if (session._apiRetry.count < MAX_API_RETRIES) {
      // Prevent duplicate scheduling from concurrent error paths
      if (session._apiRetry.scheduled) return true

      session._apiRetry.count++
      const attempt = session._apiRetry.count
      const delay = API_RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1)

      const retryMsg: WsServerMessage = {
        type: 'system_message',
        subtype: 'restart',
        text: `API error (transient). Retrying automatically in ${delay / 1000}s (attempt ${attempt}/${MAX_API_RETRIES})...`,
      }
      this.addToHistory(session, retryMsg)
      this.broadcast(session, retryMsg)

      console.log(`[api-retry] session=${sessionId} attempt=${attempt}/${MAX_API_RETRIES} delay=${delay}ms error=${result.slice(0, 200)}`)

      // Delegate timer management to the coordinator.  The coordinator ties
      // the retry to the current process generation — if the process restarts
      // or stops before the timer fires, the retry is silently dropped.
      session._apiRetry.scheduled = true
      session.coordinator.scheduleApiRetry(delay, () => {
        session._apiRetry.scheduled = false
        if (!session.claudeProcess?.isAlive() || session._stoppedByUser) return
        console.log(`[api-retry] resending message for session=${sessionId} attempt=${attempt}`)
        session.claudeProcess.sendMessage(session._lastUserInput!)
      })
      return true
    }

    // All retries exhausted
    const exhaustedMsg: WsServerMessage = {
      type: 'system_message',
      subtype: 'error',
      text: `API error persisted after ${MAX_API_RETRIES} retries. ${result}`,
    }
    this.addToHistory(session, exhaustedMsg)
    this.broadcast(session, exhaustedMsg)
    session._apiRetry.count = 0
    session._apiRetry.scheduled = false
    return false
  }

  /**
   * Broadcast the turn result, suppress orchestrator noise, notify listeners,
   * and trigger session naming if needed.
   */
  private finalizeResult(session: Session, sessionId: string, result: string, isError: boolean): void {
    session._apiRetry.count = 0
    session._apiRetry.scheduled = false
    session.coordinator.cancelApiRetry()
    session._lastUserInput = undefined
    session._lastUserInputAt = undefined

    if (isError) {
      const msg: WsServerMessage = { type: 'system_message', subtype: 'error', text: result }
      this.addToHistory(session, msg)
      this.broadcast(session, msg)
    }

    // Suppress noise from orchestrator/agent sessions
    if ((session.source === 'orchestrator' || session.source === 'agent') && !isError) {
      const turnText = this.extractCurrentTurnText(session)
      // Short canned responses like "no response requested" — skip archiving
      if (turnText && turnText.length < 80 && /^(no response requested|please approve|nothing to do|no action needed|acknowledged)[.!]?$/i.test(turnText.trim())) {
        this.stripCurrentTurnOutput(session)
        console.log(`[noise-filter] suppressed orchestrator noise: "${turnText.trim().slice(0, 60)}"`)
      }
    }

    const resultMsg: WsServerMessage = { type: 'result' }
    this.addToHistory(session, resultMsg)
    this.broadcast(session, resultMsg)

    for (const listener of this._resultListeners) {
      try { listener(sessionId, isError) } catch { /* listener error */ }
    }

    // If session is still unnamed after first response, name it now
    if (session.name.startsWith('hub:') && session._namingAttempts === 0) {
      if (session._namingTimer) {
        clearTimeout(session._namingTimer)
        delete session._namingTimer
      }
      void this.sessionNaming.executeSessionNaming(sessionId)
    }
  }

  /** Handle Claude process exit. Delegates to SessionLifecycle. @internal — used by tests. */
  handleClaudeExit(...args: Parameters<SessionLifecycle['handleClaudeExit']>): void {
    this.sessionLifecycle.handleClaudeExit(...args)
  }

  /**
   * Send user input to a session's Claude process.
   * Auto-starts Claude if not running, with session context for continuity.
   */
  sendInput(sessionId: string, data: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    session._lastActivityAt = Date.now()
    // Archived sessions take no input until they are explicitly resumed.
    if (session.archivedAt) {
      const msg: WsServerMessage = { type: 'system_message', subtype: 'error', text: 'This session is archived. Resume it from the Archive tab to continue.' }
      this.broadcast(session, msg)
      return
    }

    // An isolated session without a usable worktree must not start anywhere
    // else. Hold the input until the user retries or switches checkout.
    if (isIsolationBlocked(session)) {
      session._heldInputs = [...(session._heldInputs ?? []), data]
      if (session.worktreeState !== 'preparing') {
        this.sessionLifecycle.reportWorktreeUnavailable(session)
      }
      return
    }

    // Reset stopped-by-user flag so idle-reaped sessions can auto-start
    session._stoppedByUser = false
    session.coordinator.clearUserStopped()

    // --- Phase 1: ensure process is alive ---
    if (!session.claudeProcess?.isAlive()) {
      // Race guard: prevent concurrent startClaude calls when multiple sendInput
      // requests arrive for an inactive session.  The coordinator's requestStart
      // mutex handles this for async paths; _isStarting guards the sync path.
      if (session._isStarting) return
      session._isStarting = true
      // Claude not running (e.g. after server restart or idle reap) — auto-start first.
      try {
        this.startClaude(sessionId)
      } finally {
        session._isStarting = false
      }
    }

    // --- Phase 2: determine message content (with context injection if needed) ---
    let messageToSend = data

    // An org session's first message carries the org manifest (prefixed below).
    const orgManifest = session.pendingOrgManifest
    if (orgManifest) {
      delete session.pendingOrgManifest
      this.persistToDiskDebounced()
    }

    // A carry-context provider switch left a handoff waiting: inject it into
    // the first message under the new provider (takes precedence over the
    // display-buffer summary — it is built from the real transcript).
    if (session.pendingHandoff) {
      messageToSend = buildHandoffInjection(session.pendingHandoff) + '\n\n' + data
      delete session.pendingHandoff
      this.persistToDiskDebounced()
    } else if (!session.claudeSessionId) {
      // If we auto-started above and have no saved claudeSessionId, Claude CLI
      // starts a fresh session without conversation history.  Inject a context
      // summary so the new process has awareness of prior conversation.
      const context = this.buildSessionContext(session)
      if (context) {
        messageToSend = context + '\n\n' + data
      }
    }
    // Attach/detach notes since the last message (see attached-places.ts).
    const placeNotes = session.pendingPlaceNotes
    if (placeNotes?.length) {
      delete session.pendingPlaceNotes
      this.persistToDiskDebounced()
      messageToSend = placeNotes.join('\n\n') + '\n\n' + messageToSend
    }
    if (orgManifest) messageToSend = orgManifest + '\n\n' + messageToSend

    // Track turn count; retry naming on subsequent interactions if still unnamed
    if (session._turnCount === 0 && session.name.startsWith('hub:')) {
      session._turnCount = 1
    } else if (session.name.startsWith('hub:')) {
      // Session still unnamed after initial attempt — retry on user interaction
      this.retrySessionNamingOnInteraction(sessionId)
    }

    session._lastUserInput = messageToSend
    session._lastUserInputAt = Date.now()
    if (!session._namingUserInput) session._namingUserInput = data
    session._apiRetry.count = 0
    session.lastTurnAt = new Date().toISOString()
    if (!session.isProcessing) {
      session.isProcessing = true
      this._globalBroadcast?.({ type: 'sessions_updated' })
    }

    // --- Phase 3: send, waiting for readiness if needed ---
    if (session.claudeProcess && !session.claudeProcess.isReady()) {
      void this.waitForReady(sessionId).then((ready) => {
        if (ready) session.claudeProcess?.sendMessage(messageToSend)
        // If not ready (process exited), message stays in _lastUserInput
        // and will be re-sent on auto-restart
      })
    } else {
      session.claudeProcess?.sendMessage(messageToSend)
    }
  }

  /**
   * Route a user's prompt response to the correct handler.
   * Delegates to PromptRouter.
   */
  sendPromptResponse(sessionId: string, value: string | string[], requestId?: string): PromptResponseOutcome {
    return this.promptRouter.sendPromptResponse(sessionId, value, requestId)
  }

  /**
   * Called by the PermissionRequest hook HTTP endpoint. Sends a prompt to clients
   * and returns a Promise that resolves when the user approves/denies.
   * Delegates to PromptRouter.
   */
  requestToolApproval(sessionId: string, toolName: string, toolInput: Record<string, unknown>): Promise<{ allow: boolean; always: boolean; answer?: string }> {
    return this.promptRouter.requestToolApproval(sessionId, toolName, toolInput)
  }

  getSessionProvider(sessionId: string): string {
    return this.sessions.get(sessionId)?.provider ?? 'claude'
  }

  /** Update the provider for a session and restart with the new provider process. */
  setProvider(sessionId: string, provider: CodingProvider, carryContext = false): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    if (session.provider === provider) return true

    const doSwitch = () => {
      session.provider = provider
      // Model IDs and effort levels belong to a harness; let the newly
      // selected harness use its defaults.
      session.model = undefined
      session.effort = undefined
      session.claudeSessionId = null
      this.persistToDiskDebounced()
      // Sidebar/provider-derived UI (model list, permission modes) keys off the
      // session's provider — refresh clients.
      this._globalBroadcast?.({ type: 'sessions_updated' })
    }
    const finish = () => {
      if (session.claudeProcess?.isAlive()) {
        void session.coordinator.requestReconfigure(doSwitch)
      } else {
        doSwitch()
      }
    }

    if (!carryContext) {
      finish()
      return true
    }

    // Capture source identity before the switch clears claudeSessionId.
    const source = {
      codekinSessionId: session.id,
      provider: session.provider,
      workingDir: session.worktreePath ?? session.workingDir,
      harnessSessionId: session.claudeSessionId,
    }
    this.broadcastAndHistory(session, { type: 'system_message', subtype: 'notification', text: `Preparing handoff from ${session.provider} — distilling session context...` })
    // When the rate-limit breaker is open, skip the claude -p distillation
    // (it would hang until timeout) — generateHandoff falls back to the raw
    // transcript extract.
    const distill = this.isRateLimited() ? () => Promise.reject(new Error('rate limited')) : undefined
    void generateHandoff(source, distill)
      .then((handoff) => {
        if (handoff) {
          session.pendingHandoff = handoff
          this.broadcastAndHistory(session, { type: 'system_message', subtype: 'notification', text: `Handoff ready${handoff.distilled ? '' : ' (raw transcript extract — distillation unavailable)'}. It will be shared with ${provider} on your next message.` })
        } else {
          this.broadcastAndHistory(session, { type: 'system_message', subtype: 'notification', text: 'No transcript found for handoff — falling back to the recent-history summary.' })
        }
      })
      .catch((err: unknown) => {
        console.warn(`[handoff] generation failed for session ${sessionId}:`, err instanceof Error ? err.message : err)
      })
      .finally(finish)
    return true
  }

  /**
   * Update the model for a session and restart the CLI with the new model.
   * `effort` (when not undefined) is applied in the same restart — null clears
   * it back to the harness default; undefined leaves the effort unchanged.
   */
  setModel(sessionId: string, model: string, effort?: string | null): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    const newModel = model || undefined
    const newEffort = effort === undefined ? session.effort : (effort || undefined)
    if (session.model === newModel && session.effort === newEffort) return true
    if (session.model === newModel) return this.setEffort(sessionId, newEffort ?? null)
    // When no process is running, just assign the model directly.
    // When a process IS alive, always reconfigure (stop + restart) so the CLI
    // actually uses the new model — even if session.model was previously unset.
    if (!session.claudeProcess?.isAlive()) {
      session.model = newModel
      session.effort = newEffort
      this.persistToDiskDebounced()
    } else {
      void session.coordinator.requestReconfigure(() => {
        session.model = newModel
        session.effort = newEffort
        session._configRestartPending = false
        this.persistToDiskDebounced()
      })
    }
    return true
  }

  /**
   * Update the reasoning effort for a session (null = harness default).
   * Harnesses that take effort per turn (Codex) apply it live; the rest
   * (Claude's --effort is a spawn flag) restart via the coordinator, the same
   * way a model change does — but never mid-turn: while a turn is running the
   * new level is recorded and the restart waits for the turn's result.
   */
  setEffort(sessionId: string, effort: string | null): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    const newEffort = effort || undefined
    if (session.effort === newEffort) return true
    const proc = session.claudeProcess
    if (!proc?.isAlive() || proc.setEffort) {
      session.effort = newEffort
      proc?.setEffort?.(newEffort)
      this.persistToDiskDebounced()
    } else if (session.isProcessing) {
      session.effort = newEffort
      session._configRestartPending = true
      this.persistToDiskDebounced()
    } else {
      this.restartForEffort(session, newEffort)
    }
    return true
  }

  /**
   * Attach a folder beside the session's primary place (attached-places.ts).
   * Harnesses that take extra folders at spawn restart between turns.
   */
  attachDir(sessionId: string, rawPath: unknown): { ok: true; attached: string[] } | { ok: false; status: number; error: string } {
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, status: 404, error: 'Session not found' }
    const roots = [session.groupDir ?? session.workingDir, session.workingDir, ...(session.worktreePath ? [session.worktreePath] : [])]
    const checked = validateAttachPath(rawPath, roots, session.addDirs ?? [])
    if (!checked.ok) return { ok: false, status: 400, error: checked.error }
    const note = buildPlaceNote({
      action: 'attached', path: checked.path, sessionId: session.id,
      worktrees: session.executionMode === 'isolated', branchPrefix: this.getWorktreeBranchPrefix(),
    })
    return { ok: true, attached: this.applyAttached(session, [...(session.addDirs ?? []), checked.path], note, `Attached ${checked.path}`) }
  }

  /** Detach a folder attached with attachDir(). */
  detachDir(sessionId: string, rawPath: unknown): { ok: true; attached: string[] } | { ok: false; status: number; error: string } {
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, status: 404, error: 'Session not found' }
    if (typeof rawPath !== 'string') return { ok: false, status: 400, error: 'path must be a string' }
    const dirs = session.addDirs ?? []
    if (!dirs.includes(rawPath)) return { ok: false, status: 404, error: 'That folder is not attached to this session' }
    const note = buildPlaceNote({ action: 'detached', path: rawPath, sessionId: session.id, worktrees: false, branchPrefix: '' })
    return { ok: true, attached: this.applyAttached(session, dirs.filter(d => d !== rawPath), note, `Detached ${rawPath}`) }
  }

  /**
   * Move a scratch session's folder into `rawParent` and repoint the session
   * (Keep this work? → Move to a folder…). Between turns only. Claude's
   * conversation storage is copied to the new folder's project directory;
   * Codex resumes its thread with the new cwd. Grok and OpenCode tie a
   * conversation to its folder, so they start a fresh one in the new folder
   * and carry the old one over like a provider switch: a handoff from the
   * transcript (Grok), else the recent-history summary (OpenCode, or no
   * transcript found) on the next message.
   */
  async moveSessionFolder(sessionId: string, rawParent: unknown): Promise<{ ok: true; path: string } | { ok: false; status: number; error: string }> {
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, status: 404, error: 'Session not found' }
    const provider = session.provider ?? 'claude'
    const resumesInPlace = provider === 'claude' || provider === 'codex'
    const source = session.workingDir
    invalidatePlace(source)
    if (session.groupDir || session.worktreePath || describePlace(source).kind !== 'scratch') {
      return { ok: false, status: 409, error: 'Only a scratch folder can be moved' }
    }
    if (session.isProcessing) return { ok: false, status: 409, error: 'Wait for the current turn to finish' }
    const checked = validateMoveTarget(rawParent, source)
    if (!checked.ok) return { ok: false, status: 400, error: checked.error }

    const wasAlive = session.claudeProcess?.isAlive() ?? false
    await this.stopClaudeAndWait(sessionId)
    // Grok/OpenCode: read the transcript before anything moves. A raw extract
    // is ready at once; the distilled document replaces it if it's done
    // before the next message.
    const handoffSource = !resumesInPlace && session.claudeSessionId
      ? { codekinSessionId: session.id, provider, workingDir: source, harnessSessionId: session.claudeSessionId }
      : null
    const rawHandoff = handoffSource
      ? await generateHandoff(handoffSource, () => Promise.reject(new Error('raw extract first'))).catch(() => null)
      : null
    try {
      moveDir(source, checked.target)
    } catch (err) {
      if (wasAlive) this.startClaude(sessionId)
      return { ok: false, status: 500, error: `Could not move the folder: ${err instanceof Error ? err.message : String(err)}` }
    }
    if (provider === 'claude' && session.claudeSessionId) {
      try {
        this.migrateClaudeSession(session.claudeSessionId, session.claudeSessionId, source, checked.target, session)
      } catch (err) {
        console.warn('[move] Failed to copy Claude session data:', err instanceof Error ? err.message : err)
      }
    }
    session.workingDir = checked.target
    if (!resumesInPlace) {
      // A fresh conversation in the new folder; sendInput prefixes the
      // handoff, or the history summary when there is none.
      session.claudeSessionId = null
      if (rawHandoff) session.pendingHandoff = rawHandoff
    }
    invalidatePlace(source)
    invalidatePlace(checked.target)
    this.persistToDisk()
    const label = provider === 'grok' ? 'Grok' : provider === 'gemini' ? 'Gemini' : 'OpenCode'
    this.queuePlaceNote(session.id, [
      '<codekin-place-moved>',
      `The user moved this session's folder from ${source} to ${checked.target}. Your working directory is now ${checked.target}; the old path no longer exists.`,
      '</codekin-place-moved>',
    ].join('\n'), resumesInPlace
      ? `Moved to ${checked.target}`
      : `Moved to ${checked.target}. ${label} starts a new conversation there and gets a summary of this one with your next message.`)
    if (rawHandoff && handoffSource && !this.isRateLimited()) {
      void generateHandoff({ ...handoffSource, transcriptPath: rawHandoff.transcriptPath })
        .then((distilled) => {
          // Only while the raw extract is still waiting to be sent.
          if (distilled?.distilled && session.pendingHandoff === rawHandoff) {
            session.pendingHandoff = distilled
            this.persistToDiskDebounced()
          }
        })
        .catch(() => { /* the raw extract stands */ })
    }
    if (wasAlive) this.startClaude(sessionId)
    return { ok: true, path: checked.target }
  }

  /**
   * Tell the agent about a change to its place before the next message
   * (published, …), show `text` in the transcript and refresh session lists.
   */
  queuePlaceNote(sessionId: string, note: string, text: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    session.pendingPlaceNotes = [...(session.pendingPlaceNotes ?? []), note]
    this.persistToDiskDebounced()
    this.broadcastAndHistory(session, { type: 'system_message', subtype: 'notification', text })
    this._globalBroadcast?.({ type: 'sessions_updated' })
  }

  private applyAttached(session: Session, dirs: string[], note: string, text: string): string[] {
    session.addDirs = dirs.length ? dirs : undefined
    session.pendingPlaceNotes = [...(session.pendingPlaceNotes ?? []), note]
    this.persistToDiskDebounced()
    this.broadcastAndHistory(session, { type: 'system_message', subtype: 'notification', text })
    this._globalBroadcast?.({ type: 'sessions_updated' })
    // Claude and Codex take extra folders at spawn: restart, keeping the
    // conversation, but never mid-turn (the restart waits for the result).
    if (takesDirsAtSpawn(session.provider) && session.claudeProcess?.isAlive()) {
      if (session.isProcessing) session._configRestartPending = true
      else this.restartForEffort(session, session.effort)
    }
    return dirs
  }

  /** Restart the CLI on `effort` (applied between the stop and the start). */
  private restartForEffort(session: Session, effort: string | undefined): void {
    session._configRestartPending = false
    void session.coordinator.requestReconfigure(() => {
      session.effort = effort
      session._configRestartPending = false
      this.persistToDiskDebounced()
    })
  }

  /**
   * Apply an effort change deferred by setEffort() once the turn is over.
   * A process that already exited will pick the level up on its next spawn.
   */
  private applyPendingEffort(session: Session): void {
    if (!session._configRestartPending) return
    if (!session.claudeProcess?.isAlive()) {
      session._configRestartPending = false
      return
    }
    this.restartForEffort(session, session.effort)
  }

  /**
   * Called by PromptRouter when the user approves a plan. Transitions the
   * session out of plan mode (plan → acceptEdits) WITHOUT restarting the
   * process — the CLI already exits plan mode itself when ExitPlanMode is
   * allowed, and a restart here would kill the implementation turn that is
   * just starting. Without this transition, every post-approval file edit
   * would prompt the user, and any later restart would re-spawn the CLI
   * with --permission-mode plan mid-implementation.
   */
  private onPlanApproved(session: Session): void {
    if (session.permissionMode !== 'plan') return
    const target: import('./types.js').PermissionMode = 'acceptEdits'
    // Best-effort: align the CLI's native mode in-place. The PreToolUse hook
    // is the actual permission gate, so a NACK here is harmless.
    void session.claudeProcess?.setPermissionMode?.(target)
    session.permissionMode = target
    this.persistToDiskDebounced()
    this.applyPermissionModeBroadcast(session, target, 'Plan approved — permission mode changed to: acceptEdits')
  }

  /** Broadcast + persist a permission mode change as both a human-readable and structured message. */
  private applyPermissionModeBroadcast(session: Session, permissionMode: import('./types.js').PermissionMode, text: string): void {
    this.broadcastAndHistory(session, { type: 'system_message', subtype: 'notification', text })
    this.broadcastAndHistory(session, { type: 'permission_mode_changed', permissionMode })
  }

  /**
   * Update the permission mode for a session. Prefers an in-place stream-json
   * control request (no restart, keeps in-flight turns and pending approvals
   * alive); falls back to a process restart when the provider doesn't support
   * runtime mode changes or the CLI rejects the request.
   */
  setPermissionMode(sessionId: string, permissionMode: import('./types.js').PermissionMode): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    const previousMode = session.permissionMode

    // Audit log for dangerous mode changes
    if (permissionMode === 'bypassPermissions' || permissionMode === 'dangerouslySkipPermissions') {
      console.warn(`[security] Session ${sessionId} ("${session.name}") activated ${permissionMode} mode (was: ${previousMode ?? 'default'})`)
    }

    const modeLabel = permissionMode === 'bypassPermissions' ? 'Bypass permissions (all tools auto-accepted)' : permissionMode
    // Apply the new mode to session state and notify clients. Called only
    // after the change actually took effect (in-place ACK, restart, or no
    // process running) so the UI never reports a mode that failed to apply.
    const apply = () => {
      session.permissionMode = permissionMode
      // Keep PlanManager in sync with manual mode changes: entering plan mode
      // arms the ExitPlanMode approval gate (the CLI won't emit EnterPlanMode
      // when spawned directly in plan mode); leaving it clears plan state.
      if (permissionMode === 'plan') {
        session.planManager.onEnterPlanMode()
      } else if (previousMode === 'plan') {
        session.planManager.reset()
      }
      this.persistToDiskDebounced()
      this.applyPermissionModeBroadcast(session, permissionMode, `Permission mode changed to: ${modeLabel}`)
    }

    if (session.claudeProcess?.isAlive()) {
      const inPlace = session.claudeProcess.setPermissionMode?.(permissionMode)
      if (inPlace) {
        void inPlace.then((ok) => {
          if (ok) {
            apply()
          } else {
            console.log(`[permission-mode] in-place change rejected, falling back to restart (mode=${permissionMode})`)
            void session.coordinator.requestReconfigure(apply)
          }
        })
      } else {
        void session.coordinator.requestReconfigure(apply)
      }
    } else {
      apply()
    }
    return true
  }

  /** Stop the Claude process for a session. Delegates to SessionLifecycle. */
  stopClaude(sessionId: string): void {
    this.sessionLifecycle.stopClaude(sessionId)
  }

  /**
   * The user's Stop button: end the running turn now. The agent's process is
   * stopped (the next message restarts it and resumes the conversation), the
   * session stops counting as busy, and the transcript records the stop so it
   * is visible that it took effect. Unlike {@link stopSession}, stop listeners
   * are not told: the session stays in service, so a Joe child's task is not
   * cancelled. Returns false when nothing was running.
   */
  interruptSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session?.claudeProcess) return false
    const wasProcessing = session.isProcessing
    this.stopClaude(sessionId)
    session.planManager.reset()
    if (wasProcessing) {
      const msg: WsServerMessage = { type: 'system_message', subtype: 'notification', text: 'Stopped. Send a message to continue.' }
      this.addToHistory(session, msg)
      this.broadcast(session, msg)
    }
    this.persistToDiskDebounced()
    return true
  }

  /**
   * A user-initiated stop: stop the process and tell stop listeners, so
   * supervisors (e.g. the orchestrator's child manager) settle immediately
   * instead of waiting for a timeout. Internal restarts use {@link stopClaude}.
   */
  stopSession(sessionId: string): boolean {
    if (!this.sessions.has(sessionId)) return false
    this.stopClaude(sessionId)
    this.emitStopped(sessionId, 'stopped')
    return true
  }

  /**
   * Stop the Claude process and wait for it to fully exit before resolving.
   * Delegates to SessionLifecycle.
   */
  async stopClaudeAndWait(sessionId: string): Promise<void> {
    return this.sessionLifecycle.stopClaudeAndWait(sessionId)
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** Check if an error result text matches a transient API error worth retrying. */
  private isRetryableApiError(text: string): boolean {
    return API_RETRY_PATTERNS.some((pattern) => pattern.test(text))
  }

  /** Extract the concatenated text output from the current turn (after the last 'result' in history). */
  private extractCurrentTurnText(session: Session): string {
    let text = ''
    for (let i = session.outputHistory.length - 1; i >= 0; i--) {
      const msg = session.outputHistory[i]
      if (msg.type === 'result') break
      if (msg.type === 'output') text = msg.data + text
    }
    return text
  }

  /** Remove output messages from the current turn in history (after the last 'result'). */
  private stripCurrentTurnOutput(session: Session): void {
    let cutIndex = session.outputHistory.length
    for (let i = session.outputHistory.length - 1; i >= 0; i--) {
      const msg = session.outputHistory[i]
      if (msg.type === 'result') break
      if (msg.type === 'output') {
        cutIndex = i
      }
    }
    // Remove output entries from cutIndex onwards (keep non-output entries like tool events)
    session.outputHistory = session.outputHistory.filter((msg, idx) => idx < cutIndex || msg.type !== 'output')
  }

  /**
   * Build a condensed text summary of a session's conversation history.
   * Used as context when auto-starting Claude for sessions without a saved
   * Claude session ID (so the CLI can't resume from its own storage).
   * Caps output at ~4000 chars, keeping the most recent exchanges.
   */
  private buildSessionContext(session: Session): string | null {
    const history = session.outputHistory
    if (history.length === 0) return null

    const lines: string[] = []
    let assistantText = ''

    for (const msg of history) {
      switch (msg.type) {
        case 'user_echo':
          // Flush any accumulated assistant text
          if (assistantText) {
            const trimmed = assistantText.trim()
            if (trimmed) lines.push(`Assistant: ${trimmed.slice(0, 500)}${trimmed.length > 500 ? '...' : ''}`)
            assistantText = ''
          }
          lines.push(`User: ${msg.text}`)
          break

        case 'output':
          assistantText += msg.data
          break

        case 'tool_active':
          lines.push(`[Tool: ${msg.toolName}]`)
          break

        case 'tool_done':
          if (msg.summary) lines.push(`[Tool result: ${msg.summary.slice(0, 200)}]`)
          break

        case 'result':
          if (assistantText) {
            const trimmed = assistantText.trim()
            if (trimmed) lines.push(`Assistant: ${trimmed.slice(0, 500)}${trimmed.length > 500 ? '...' : ''}`)
            assistantText = ''
          }
          break
      }
    }

    // Flush remaining
    if (assistantText) {
      const trimmed = assistantText.trim()
      if (trimmed) lines.push(`Assistant: ${trimmed.slice(0, 500)}${trimmed.length > 500 ? '...' : ''}`)
    }

    if (lines.length === 0) return null

    // Cap total context size
    let context = lines.join('\n')
    if (context.length > 4000) { // Truncate to keep context injection reasonable
      // Keep the most recent exchanges
      while (context.length > 4000 && lines.length > 2) {
        lines.shift()
        context = lines.join('\n')
      }
    }

    return `[This session was interrupted by a server restart. Here is the previous conversation for context:]\n${context}\n[End of previous context. The user's new message follows.]`
  }

  /** Max size of a single output chunk in the history buffer. */
  private static readonly MAX_OUTPUT_CHUNK = 50_000 // 50KB

  /**
   * Append a message to a session's output history for replay.
   * Merges consecutive 'output' chunks up to MAX_OUTPUT_CHUNK to save space,
   * and splits oversized outputs into multiple entries to bound replay cost.
   */
  addToHistory(session: Session, msg: WsServerMessage): void {
    if (msg.type === 'output') {
      const last = session.outputHistory[session.outputHistory.length - 1]
      if (last?.type === 'output' && (last as { type: 'output'; data: string }).data.length < SessionManager.MAX_OUTPUT_CHUNK) {
        (last as { type: 'output'; data: string }).data += msg.data
        this.persistToDiskDebounced()
        return
      }
      // Split oversized output into bounded chunks
      if (msg.data.length > SessionManager.MAX_OUTPUT_CHUNK) {
        for (let i = 0; i < msg.data.length; i += SessionManager.MAX_OUTPUT_CHUNK) {
          session.outputHistory.push({ type: 'output', data: msg.data.slice(i, i + SessionManager.MAX_OUTPUT_CHUNK) })
        }
        this.trimHistory(session)
        this.persistToDiskDebounced()
        return
      }
    }
    session.outputHistory.push(msg)
    this.trimHistory(session)
    this.persistToDiskDebounced()
  }

  /** Drop the oldest entries past MAX_HISTORY, keeping positions absolute (see history-window.ts). */
  private trimHistory(session: Session): void {
    const excess = session.outputHistory.length - MAX_HISTORY
    if (excess <= 0) return
    session.outputHistory.splice(0, excess)
    session._historyBase = (session._historyBase ?? 0) + excess
  }

  /** Tell every client the session list changed (e.g. a controller change). */
  notifySessionsUpdated(): void {
    this._globalBroadcast?.({ type: 'sessions_updated' })
  }

  /** Send a message to all connected clients of a session, with back-pressure protection. */
  broadcast(session: Session, msg: WsServerMessage): void {
    const data = JSON.stringify(msg)
    for (const ws of session.clients) {
      if (ws.readyState === 1) { // WebSocket.OPEN
        if (ws.bufferedAmount > 1_048_576) { // 1MB high-water mark
          console.warn('[broadcast] dropping message, client buffer full')
          continue
        }
        ws.send(data)
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Diff viewer — delegates to DiffManager
  // ---------------------------------------------------------------------------

  /**
   * Run git diff in a session's workingDir and return structured results.
   * `root` names one of the session's attached folders to diff instead; it
   * has no review base, review comments or PR (those belong to the session's
   * own repository).
   */
  async getDiff(sessionId: string, view: DiffView = 'all', root?: string): Promise<WsServerMessage> {
    const session = this.sessions.get(sessionId)
    if (!session) return { type: 'diff_error', message: 'Session not found', scope: view }
    if (root !== undefined) {
      const attached = this.attachedDiffRoot(session, root)
      if (!attached.ok) return { type: 'diff_error', message: attached.error, scope: view }
      return attached.org ? getOrgDiff(this.diffManager, root, session.id, view) : this.diffManager.getDiff(root, view)
    }
    if (this.isOrgSession(session)) return getOrgDiff(this.diffManager, session.workingDir, session.id, view)
    return this.diffManager.getDiff(session.workingDir, view, await this.reviewBaseFor(session, view))
  }

  /**
   * The base a branch view compares against, in priority order: the user's
   * choice, the branch's single open pull request (from the cached lookup;
   * never a network call), the ref the worktree was created from, else
   * undefined (the repository default).
   */
  private async reviewBaseFor(session: Session, view: DiffView): Promise<ReviewBasePreference | undefined> {
    if (session.reviewBase) return { ref: session.reviewBase, source: 'user' }
    if (view !== 'branch' && view !== 'committed') return undefined
    const prBase = await cachedPrBaseFor(session.workingDir)
    if (prBase) return { ref: prBase, source: 'pr' }
    return session.worktreeBase ? { ref: session.worktreeBase, source: 'worktree' } : undefined
  }

  // ---------------------------------------------------------------------------
  // Review comments (anchored feedback drafts, sent to the agent in one batch)
  // ---------------------------------------------------------------------------

  /** The session's review comments, with drafts checked for staleness. */
  async listReviewComments(sessionId: string): Promise<ReviewComment[] | null> {
    const session = this.sessions.get(sessionId)
    if (!session) return null
    return Promise.all((session.reviewComments ?? []).map(async c =>
      c.status === 'draft' ? { ...c, stale: await isAnchorStale(session.workingDir, c.anchor) } : c))
  }

  /** Tell every client of the session (every device) the current comments. */
  private async broadcastReviewComments(session: Session): Promise<void> {
    const comments = await this.listReviewComments(session.id)
    if (comments) this.broadcast(session, { type: 'review_comments', sessionId: session.id, comments })
  }

  /** Store a draft comment on lines the server reads itself. Returns an error message, or null. */
  async addReviewComment(sessionId: string, input: AnchorInput, body: unknown, author: ReviewAuthor): Promise<string | null> {
    const session = this.sessions.get(sessionId)
    if (!session) return 'Session not found'
    const comments = session.reviewComments ?? []
    if (comments.length >= MAX_COMMENTS_PER_SESSION) return `This session already has ${MAX_COMMENTS_PER_SESSION} review comments. Delete some first.`
    try {
      const text = checkBody(body)
      const anchor = await createAnchor(session.workingDir, input)
      session.reviewComments = [...(session.reviewComments ?? []), newComment(anchor, text, author)]
    } catch (err) {
      return anchorErrorMessage(err) ?? 'Could not save the comment.'
    }
    this.persistToDiskDebounced()
    await this.broadcastReviewComments(session)
    return null
  }

  /** Edit a draft's text (its author or the owner only). */
  async updateReviewComment(sessionId: string, commentId: string, body: unknown, author: ReviewAuthor): Promise<string | null> {
    const session = this.sessions.get(sessionId)
    const comment = session?.reviewComments?.find(c => c.id === commentId)
    if (!session || !comment) return 'Comment not found'
    if (!canModify(comment, author)) return 'Only the author can edit this comment.'
    if (comment.status !== 'draft') return 'Sent comments cannot be edited.'
    try {
      comment.body = checkBody(body)
    } catch (err) {
      return anchorErrorMessage(err) ?? 'Could not update the comment.'
    }
    comment.updatedAt = new Date().toISOString()
    this.persistToDiskDebounced()
    await this.broadcastReviewComments(session)
    return null
  }

  /** Delete a comment (its author or the owner only). */
  async deleteReviewComment(sessionId: string, commentId: string, author: ReviewAuthor): Promise<string | null> {
    const session = this.sessions.get(sessionId)
    const comment = session?.reviewComments?.find(c => c.id === commentId)
    if (!session || !comment) return 'Comment not found'
    if (!canModify(comment, author)) return 'Only the author can delete this comment.'
    session.reviewComments = session.reviewComments?.filter(c => c.id !== commentId)
    this.persistToDiskDebounced()
    await this.broadcastReviewComments(session)
    return null
  }

  /**
   * Send draft comments (all, or `ids`) to the agent as one prompt through
   * the normal input path. Drafts whose code changed are refused unless
   * `includeStale`, in which case they go with their original excerpt.
   */
  async sendReviewFeedback(sessionId: string, opts: { ids?: string[]; includeStale?: boolean }): Promise<string | null> {
    const session = this.sessions.get(sessionId)
    if (!session) return 'Session not found'
    if (session.archivedAt) return 'This session is archived. Resume it before sending feedback.'
    const drafts = (session.reviewComments ?? []).filter(c => c.status === 'draft' && (!opts.ids || opts.ids.includes(c.id)))
    if (drafts.length === 0) return 'There are no draft comments to send.'
    const checked = await Promise.all(drafts.map(async comment => ({ comment, stale: await isAnchorStale(session.workingDir, comment.anchor) })))
    const staleCount = checked.filter(c => c.stale).length
    if (staleCount && !opts.includeStale) {
      return `${staleCount} comment(s) point at code that has changed since they were written. Re-select those lines, or send them with their original code.`
    }
    const prompt = buildFeedbackPrompt(checked)
    const echo: WsServerMessage = { type: 'user_echo', text: prompt }
    this.addToHistory(session, echo)
    this.broadcast(session, echo)
    this.sendInput(sessionId, prompt)
    const sentAt = new Date().toISOString()
    for (const { comment } of checked) {
      comment.status = 'sent'
      comment.sentAt = sentAt
    }
    this.persistToDiskDebounced()
    await this.broadcastReviewComments(session)
    return null
  }

  /** Whether the session has anything to review (uncommitted files, branch commits). */
  async getChangeSummary(sessionId: string): Promise<{ uncommittedFiles: number; branchCommits: number | null } | null> {
    const session = this.sessions.get(sessionId)
    if (!session) return null
    const own = this.isOrgSession(session)
      ? await getOrgChangeSummary(this.diffManager, session.workingDir, session.id)
      : await this.diffManager.getChangeSummary(session.workingDir, await this.reviewBaseFor(session, 'branch'))
    // Uncommitted files in attached repositories count too; their branches are not this session's.
    let attachedFiles = 0
    for (const root of session.addDirs ?? []) {
      const attached = this.attachedDiffRoot(session, root)
      if (!attached.ok) continue
      const s = attached.org
        ? await getOrgChangeSummary(this.diffManager, root, session.id)
        : await this.diffManager.getChangeSummary(root)
      attachedFiles += s.uncommittedFiles
    }
    return attachedFiles ? { ...own, uncommittedFiles: own.uncommittedFiles + attachedFiles } : own
  }

  /** Pull request status for the session's branch (cached; `refresh` forces a lookup). */
  async getPrStatus(sessionId: string, refresh = false): Promise<PrStatus | null> {
    const session = this.sessions.get(sessionId)
    if (!session) return null
    return getPrStatus(session.workingDir, { refresh })
  }

  /**
   * Set (or clear, with null) the ref this session's branch views compare
   * against. Returns an error message when the ref is not a commit here.
   */
  async setReviewBase(sessionId: string, base: string | null): Promise<string | null> {
    const session = this.sessions.get(sessionId)
    if (!session) return 'Session not found'
    if (base !== null && !(await isValidReviewBase(base, session.workingDir))) {
      return `"${base}" is not a branch or commit in this repository.`
    }
    session.reviewBase = base ?? undefined
    this.persistToDiskDebounced()
    return null
  }

  /** Discard changes in a session's workingDir per the given scope and paths. */
  async discardChanges(
    sessionId: string,
    scope: DiffScope,
    paths?: string[],
    statuses?: Record<string, DiffFileStatus>,
    root?: string,
  ): Promise<WsServerMessage> {
    const session = this.sessions.get(sessionId)
    if (!session) return { type: 'diff_error', message: 'Session not found' }
    if (root !== undefined) {
      const attached = this.attachedDiffRoot(session, root)
      if (!attached.ok) return { type: 'diff_error', message: attached.error, scope }
      return attached.org
        ? discardOrgChanges(this.diffManager, root, session.id, scope, paths, statuses)
        : this.diffManager.discardChanges(root, scope, paths, statuses)
    }
    if (this.isOrgSession(session)) return discardOrgChanges(this.diffManager, session.workingDir, session.id, scope, paths, statuses)
    return this.diffManager.discardChanges(session.workingDir, scope, paths, statuses)
  }

  /** An attached folder Changes can show: a git repository, or an org folder (its clones). */
  private attachedDiffRoot(session: Session, root: string): { ok: true; org: boolean } | { ok: false; error: string } {
    if (!session.addDirs?.includes(root)) return { ok: false, error: 'That folder is not attached to this session' }
    const place = describePlace(root)
    if (place.kind === 'org') return { ok: true, org: true }
    if (!place.git) return { ok: false, error: 'That folder is not a git repository' }
    return { ok: true, org: false }
  }

  /** An org session (<repos root>/<owner>): its Changes span the repositories in its folder. */
  private isOrgSession(session: Session): boolean {
    return describePlace(session.groupDir ?? session.workingDir).kind === 'org'
  }

  /** Graceful shutdown: complete in-progress tasks, persist state, kill all processes.
   *  Returns a promise that resolves once all Claude processes have exited. */
  shutdown(): Promise<void> {
    if (this._idleReaperInterval) {
      clearInterval(this._idleReaperInterval)
      this._idleReaperInterval = null
    }
    // Complete in-progress tasks for active sessions before persisting.
    // This handles self-deploy: the commit/push task was the last step, and
    // the server restart means it succeeded. Without this, restored sessions
    // show a stale todo panel with the last task stuck as in_progress.
    for (const session of this.sessions.values()) {
      if (session.claudeProcess?.isAlive()) {
        this.completeInProgressTasks(session)
      }
    }

    // Persist BEFORE killing processes so wasActive flag captures which were running.
    // Final: history writes still queued are done now, synchronously.
    this.sessionPersistence.persistToDisk({ final: true })
    this._approvalManager.persistRepoApprovals()

    // Kill all Claude child processes and wait for them to exit so their
    // session locks are released before the next server start.
    // Mark all sessions as stopped-by-user and remove exit listeners BEFORE
    // sending SIGTERM — otherwise handleClaudeExit fires, sees stoppedByUser
    // is false, and injects a spurious "Restarting (attempt 1/3)" message.
    const exitPromises: Promise<void>[] = []
    for (const session of this.sessions.values()) {
      if (session.claudeProcess?.isAlive()) {
        session._stoppedByUser = true
        session.coordinator.teardown()
        const cp = session.claudeProcess
        cp.removeAllListeners()
        exitPromises.push(cp.waitForExit())
        cp.stop()
      }
    }

    this.archive.shutdown()
    // Dev servers Codekin started for previews stop with it.
    exitPromises.push(this.previews.shutdown())

    // Wait for all processes to exit, but cap at 6s (stop() SIGKILL is at 5s)
    return Promise.race([
      Promise.all(exitPromises).then(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 6000)),
    ])
  }

  /**
   * Mark all in_progress tasks as completed in a session's outputHistory.
   * Called during graceful shutdown so the todo panel doesn't show stale
   * in-progress state after session restore.
   */
  private completeInProgressTasks(session: Session): void {
    // Walk backwards to find the last todo_update
    for (let i = session.outputHistory.length - 1; i >= 0; i--) {
      const msg = session.outputHistory[i]
      if (msg.type === 'todo_update') {
        const tasks = (msg as { type: 'todo_update'; tasks: TaskItem[] }).tasks
        const hasInProgress = tasks.some(t => t.status === 'in_progress')
        if (hasInProgress) {
          const completedTasks: TaskItem[] = tasks.map(t =>
            t.status === 'in_progress' ? { ...t, status: 'completed' as const } : t
          )
          // Append a new todo_update so history is preserved
          session.outputHistory.push({ type: 'todo_update', tasks: completedTasks })
        }
        break
      }
    }
  }

  /**
   * Auto-restart Claude processes for sessions that were active before a server
   * restart. Each session is started with a staggered delay to avoid flooding.
   * Claude CLI resumes with full conversation history via --session-id.
   */
  restoreActiveSessions(): void {
    const toRestore: Session[] = []
    for (const session of this.sessions.values()) {
      // Joe's manager restores it using the saved harness choice. This generic
      // path must not revive a legacy implicit-Claude session before selection.
      if (session.source === 'orchestrator') continue
      if (session._wasActiveBeforeRestart && session.claudeSessionId && session.source !== 'webhook' && !session.archivedAt) {
        toRestore.push(session)
      }
    }

    if (toRestore.length === 0) return
    console.log(`Auto-restoring ${toRestore.length} previously active session(s)...`)

    toRestore.forEach((session, i) => {
      // Stagger starts by 1 second each to avoid overwhelming the system
      setTimeout(() => {
        if (session.claudeProcess?.isAlive()) return // already running

        // startClaude uses --resume when claudeSessionId exists (which it always
        // does here — the restore loop filters on it), so Claude CLI picks up
        // the full conversation history from its JSONL automatically.
        console.log(`[restore] Starting Claude for session ${session.id} (${session.name}) (claudeSessionId=${session.claudeSessionId})`)
        this.startClaude(session.id)

        const msg: WsServerMessage = {
          type: 'system_message',
          subtype: 'restart',
          text: 'Session auto-restored after server restart.',
        }
        this.addToHistory(session, msg)
        this.broadcast(session, msg)

        // Clear the flag
        session._wasActiveBeforeRestart = false
      }, i * 1000)
    })
  }
}

/** The session list's `canvas` field: omitted when the session has no items. */
function canvasField(summary: { items: number; pinnedBehind: boolean } | undefined): { canvas?: { items: number; pinnedBehind: boolean } } {
  return summary ? { canvas: summary } : {}
}
