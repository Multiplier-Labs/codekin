/**
 * WebSocket message handler — extracted from ws-server.ts for testability.
 *
 * Handles all client→server WebSocket message types (create_session, join_session,
 * input, prompt_response, etc.) via a typed context object instead of closure state.
 */

import { realpathSync as fsRealpathSync } from 'fs'
import { homedir as osHomedir } from 'os'
import { resolve as pathResolve } from 'path'
import type { WebSocket } from 'ws'
import { getDefaultClaudeModel, triggerCliProbeIfNeeded } from './anthropic-models.js'
import { REPOS_ROOT } from './config.js'
import { isDiffView } from './diff-manager.js'
import { isOrchestratorSession, setOrchestratorModel, setOrchestratorProvider } from './orchestrator-manager.js'
import type { ReviewAuthor } from './review-comments.js'
import type { SessionManager } from './session-manager.js'
import { VALID_PERMISSION_MODES, VALID_PROVIDERS } from './types.js'
import type { CodingProvider } from './coding-process.js'
import type { WsClientMessage, WsServerMessage } from './types.js'
import { isGitWorkTree } from './places.js'
import { orgManifestFor } from './org-manifest.js'
import { randomUUID } from 'crypto'
import { joinWindow, pageBefore } from './history-window.js'

/** Closure state passed to handleWsMessage from the ws.on('connection') scope. */
export interface WsHandlerContext {
  ws: WebSocket
  sessions: SessionManager
  clientSessions: Map<WebSocket, string>
  send: (msg: WsServerMessage) => void
  /** Routes @Joe messages; absent in contexts without Joe (tests, quiet mode). */
  joe?: { askJoe: (sessionId: string, text: string) => unknown }
}

/**
 * Who wrote a review comment. The relay connector stamps relayUser/relayRole
 * on every review frame from a remote browser (overwriting anything the
 * browser sent); a direct local client is the machine owner.
 */
function reviewAuthor(msg: { relayUser?: string; relayRole?: 'owner' | 'grantee' }): ReviewAuthor {
  return msg.relayRole === 'grantee'
    ? { id: typeof msg.relayUser === 'string' && msg.relayUser ? msg.relayUser : 'unknown', role: 'grantee' }
    : { id: typeof msg.relayUser === 'string' && msg.relayUser ? msg.relayUser : 'owner', role: 'owner' }
}

/** Route a single parsed client message to the appropriate session manager method. */
/** Model ID families that unmistakably belong to one harness. */
const MODEL_FAMILIES: Partial<Record<CodingProvider, RegExp>> = {
  claude: /^claude-/i,
  codex: /^(gpt-|o\d|codex-)/i,
  grok: /^grok-/i,
  gemini: /^gemini-/i,
}

/** Levels the Claude CLI accepts via `--effort`; anything else fails the spawn. */
const CLAUDE_EFFORT_LEVELS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

/**
 * Effort levels are short lowercase ids ('high', 'xhigh', 'ultra'). They end
 * up as a CLI argument, which must never look like a flag. Claude's set is
 * fixed, so it is checked exactly: a persisted level the CLI rejects would
 * fail every restart of the session. Other harnesses advertise per-model
 * levels at runtime, so only the shape is checked for them.
 */
export function validEffort(effort: unknown, provider?: CodingProvider): effort is string {
  if (typeof effort !== 'string' || !/^[a-z][a-z0-9_-]{0,23}$/.test(effort)) return false
  return provider !== 'claude' || CLAUDE_EFFORT_LEVELS.has(effort)
}

/**
 * False when `model` is recognisably another harness's model. Unrecognised IDs
 * pass — models are discovered dynamically and aliases (`opus`, Bedrock IDs,
 * OpenCode's `provider/model`) must keep working.
 */
export function modelFitsProvider(model: string, provider: CodingProvider): boolean {
  return Object.entries(MODEL_FAMILIES).every(
    ([family, pattern]) => family === provider || !pattern.test(model),
  )
}

export function handleWsMessage(msg: WsClientMessage, ctx: WsHandlerContext): void {
  const { ws, sessions, clientSessions, send } = ctx

  switch (msg.type) {
    // Create a new session, optionally in a git worktree, then start Claude.
    case 'create_session': {
      // Creation changes the signed channel's session even if validation
      // fails. Detach first, so subsequent frames can never act on the old
      // session under the new session's intent marker.
      const previous = clientSessions.get(ws)
      if (previous) sessions.leave(previous, ws)
      clientSessions.delete(ws)
      // Bounds-check: workingDir must be under home or REPOS_ROOT
      const home = osHomedir()
      const allowedRoots = [home, REPOS_ROOT]
      let resolvedDir: string
      try {
        resolvedDir = fsRealpathSync(pathResolve(msg.workingDir))
      } catch {
        send({ type: 'error', message: 'workingDir could not be resolved (path does not exist or is inaccessible)' })
        break
      }
      if (!allowedRoots.some(root => resolvedDir === root || resolvedDir.startsWith(root + '/'))) {
        send({ type: 'error', message: 'workingDir is outside allowed directories' })
        break
      }

      if (msg.provider && !VALID_PROVIDERS.has(msg.provider)) {
        send({ type: 'error', message: `Invalid provider: ${msg.provider}` })
        break
      }
      if (msg.permissionMode && !VALID_PERMISSION_MODES.has(msg.permissionMode)) {
        send({ type: 'error', message: `Invalid permission mode: ${msg.permissionMode}` })
        break
      }
      // Default new Claude sessions to the latest known model so the CLI starts
      // on it directly. Without this the CLI picks a stale default (e.g. opus-4-6)
      // and the client's model-validation effect switches it post-start, which
      // restarts the process and drops the user's first message.
      const provider = msg.provider ?? 'claude'
      const model = msg.model ?? (provider === 'claude' ? getDefaultClaudeModel() : undefined)
      // Use the security-checked canonical path (not the raw msg.workingDir) so
      // grouping/archive behavior stays consistent with the resolved directory.
      // A worktree needs a git repository. A folder that isn't one runs in
      // place; the worktree preference is a default, not a demand, and
      // failing the create would strand the user's first message. Only a
      // repository root gets one; a subfolder of a repository runs in place.
      const useWorktree = !!msg.useWorktree && isGitWorkTree(resolvedDir)
      // An org session learns where it is from its first message. Its worktree
      // preference becomes one worktree per repository, made by the agent.
      const id = randomUUID()
      const orgManifest = orgManifestFor(resolvedDir, id, !!msg.useWorktree, sessions.getWorktreeBranchPrefix())
      const session = sessions.create(msg.name, resolvedDir, { id, model, effort: validEffort(msg.effort, provider) ? msg.effort : undefined, permissionMode: msg.permissionMode, allowedTools: msg.allowedTools, provider: msg.provider, useWorktree, orgManifest })
      session.clients.add(ws)
      clientSessions.set(ws, session.id)

      // Trigger background CLI probe to discover latest model IDs (once per day)
      triggerCliProbeIfNeeded()

      // Confirm at once so the client opens the chat; a worktree is made after.
      send({
        type: 'session_created',
        sessionId: session.id,
        sessionName: session.name,
        workingDir: session.workingDir,
        provider: session.provider ?? 'claude',
        model: session.model,
        ...(session.effort ? { effort: session.effort } : {}),
      })
      if (useWorktree) {
        // Create the worktree (fetching the default branch can take seconds),
        // then start the agent in it. Input sent meanwhile is held. An
        // isolated session never falls back to the shared checkout: on
        // failure it stays stopped (input is held) until the user retries or
        // switches.
        void sessions.prepareSessionWorktree(session.id, resolvedDir).then((result) => {
          if (sessions.get(session.id) !== session) return  // deleted meanwhile
          if (result.ok) {
            sessions.startPreparedSession(session.id, result)
          } else {
            send({
              type: 'system_message',
              subtype: 'error',
              text: `Could not create an isolated worktree: ${result.message} Nothing was started in the shared checkout. Retry, or switch this session to the shared checkout.`,
            })
          }
        })
      } else {
        sessions.startClaude(session.id)
      }
      break
    }

    // Join an existing session — leave the previous one first to avoid dual membership.
    // Sends back the full output history so the client can rebuild the chat view.
    case 'join_session': {
      const currentId = clientSessions.get(ws)
      if (currentId) {
        sessions.leave(currentId, ws)
      }
      const session = sessions.join(msg.sessionId, ws)
      if (session) {
        clientSessions.set(ws, session.id)
        const replay = joinWindow(session.outputHistory, session._historyBase ?? 0)
        send({
          type: 'session_joined',
          sessionId: session.id,
          sessionName: session.name,
          workingDir: session.workingDir,
          active: session.claudeProcess?.isAlive() ?? false,
          outputBuffer: replay.entries,
          historyStart: replay.start,
          historyHasMore: replay.hasMore,
          model: session.model,
          ...(session.effort ? { effort: session.effort } : {}),
          provider: session.provider,
          permissionMode: session.permissionMode,
          planState: session.planManager.state,
        })
      } else {
        // The old session was already left; keeping its mapping would let
        // later input/stop/prompt_response frames act on it, outside what
        // the relay's per-session policy checked them against.
        clientSessions.delete(ws)
        send({ type: 'error', message: 'Session not found' })
      }
      break
    }

    // Older history for the joined session, as the reader scrolls up.
    case 'load_history': {
      const sessionId = clientSessions.get(ws)
      const session = sessionId ? sessions.get(sessionId) : undefined
      if (!session || typeof msg.before !== 'number' || !Number.isFinite(msg.before)) break
      const page = pageBefore(session.outputHistory, session._historyBase ?? 0, Math.floor(msg.before))
      send({ type: 'history_page', sessionId: session.id, before: msg.before, start: page.start, entries: page.entries, hasMore: page.hasMore })
      break
    }

    // Cleanly leave the current session without destroying it (session stays alive for other clients).
    case 'leave_session': {
      const currentId = clientSessions.get(ws)
      if (currentId) {
        sessions.leave(currentId, ws)
        clientSessions.delete(ws)
        send({ type: 'session_left' })
      }
      break
    }

    // (Re)start the Claude process for the current session (e.g. after a stop or crash).
    case 'start_claude': {
      const sessionId = clientSessions.get(ws)
      if (sessionId) {
        sessions.startClaude(sessionId)
      } else {
        send({ type: 'error', message: 'Not in a session' })
      }
      break
    }

    // The Stop button (or Esc / Ctrl+C / a bare "stop"): interrupt the running
    // turn. The agent's process is stopped and the next input restarts it and
    // resumes the conversation. Deliberately not stopSession(): that tells
    // the stop listeners the session was taken out of service, which would
    // cancel a Joe child's task.
    case 'stop': {
      const sessionId = clientSessions.get(ws)
      if (sessionId) {
        sessions.interruptSession(sessionId)
      }
      break
    }

    // Forward user input to the Claude stdin pipe and echo back to all connected clients.
    case 'input': {
      const sessionId = clientSessions.get(ws)
      if (sessionId) {
        const session = sessions.get(sessionId)
        if (session) {
          const displayText = typeof msg.displayText === 'string' ? msg.displayText : undefined
          const echoMsg: WsServerMessage = { type: 'user_echo', text: displayText || msg.data }
          sessions.addToHistory(session, echoMsg)
          sessions.broadcast(session, echoMsg)
        }
        sessions.sendInput(sessionId, msg.data)
      }
      break
    }

    // An @Joe message: recorded in the session and delivered to Joe, never to the coding agent.
    case 'ask_joe': {
      const sessionId = clientSessions.get(ws)
      if (!sessionId || typeof msg.text !== 'string') break
      if (!ctx.joe) {
        send({ type: 'error', message: 'Agent Joe is not available on this server' })
        break
      }
      try {
        ctx.joe.askJoe(sessionId, msg.text)
      } catch (err) {
        send({ type: 'error', message: err instanceof Error ? err.message : 'Could not reach Joe' })
      }
      break
    }

    // Route a tool-approval or permission prompt response back to the Claude process.
    // The requestId ties it to a specific pending approval.
    case 'prompt_response': {
      const sessionId = clientSessions.get(ws)
      console.log(`[prompt_response] sessionId=${sessionId} value=${JSON.stringify(msg.value)} requestId=${msg.requestId}`)
      const outcome = sessionId
        ? sessions.sendPromptResponse(sessionId, msg.value, msg.requestId)
        : { delivered: false as const, reason: 'Join the session again, then answer the prompt.' }
      if (!outcome.delivered) {
        if (!sessionId) console.warn('[prompt_response] no session found for client')
        // Only to this client: it dismissed its prompt and shows the agent as
        // busy; whether it still is decides if its spinner keeps going.
        send({
          type: 'prompt_response_dropped',
          requestId: msg.requestId,
          reason: outcome.reason,
          processing: (sessionId ? sessions.get(sessionId)?.isProcessing : undefined) ?? false,
        })
      }
      break
    }

    // Change the model for the session. Basic sanity check on model ID format.
    case 'set_model': {
      const sessionId = clientSessions.get(ws)
      if (sessionId) {
        // Accept any non-empty model string — models are fetched dynamically
        // from the Anthropic API so we can't validate against a static list.
        if (!msg.model || typeof msg.model !== 'string') {
          send({ type: 'error', message: `Invalid model: ${msg.model}` })
          break
        }
        // Refuse a model that plainly belongs to another harness. A client
        // whose picker briefly showed the wrong harness must not be able to
        // start, say, a Claude session on a Codex model the CLI can't run.
        const provider = sessions.get(sessionId)?.provider ?? 'claude'
        if (!modelFitsProvider(msg.model, provider)) {
          send({ type: 'error', message: `Model ${msg.model} is not available for ${provider} sessions` })
          break
        }
        if (msg.effort !== undefined && msg.effort !== null && !validEffort(msg.effort, provider)) {
          send({ type: 'error', message: `Invalid effort: ${String(msg.effort)}` })
          break
        }
        sessions.setModel(sessionId, msg.model, msg.effort)
        // The orchestrator's model is a standing preference, not a per-session
        // one — its session is recreated on demand, so persist the choice.
        if (isOrchestratorSession(sessions.get(sessionId)?.source)) {
          setOrchestratorModel(sessions, msg.model)
        }
      }
      break
    }

    // Change the reasoning effort for the session (null = harness default).
    case 'set_effort': {
      const sessionId = clientSessions.get(ws)
      if (sessionId) {
        const provider = sessions.get(sessionId)?.provider ?? 'claude'
        if (msg.effort !== null && !validEffort(msg.effort, provider)) {
          send({ type: 'error', message: `Invalid effort: ${String(msg.effort)}` })
          break
        }
        sessions.setEffort(sessionId, msg.effort)
      }
      break
    }

    // Change the AI provider for the session. Stops old process and restarts with new provider.
    case 'set_provider': {
      const sessionId = clientSessions.get(ws)
      if (sessionId) {
        if (!VALID_PROVIDERS.has(msg.provider)) {
          send({ type: 'error', message: `Invalid provider: ${msg.provider}` })
          break
        }
        // The orchestrator's harness is a standing preference, not a per-session
        // one — its session is recreated on demand, so persist the choice.
        if (isOrchestratorSession(sessions.get(sessionId)?.source)) {
          setOrchestratorProvider(sessions, msg.provider)
        }
        sessions.setProvider(sessionId, msg.provider, msg.carryContext)
      }
      break
    }

    // Change the permission mode for the session. Validated against the server-side allowlist.
    case 'set_permission_mode': {
      const sessionId = clientSessions.get(ws)
      if (sessionId) {
        if (msg.permissionMode && !VALID_PERMISSION_MODES.has(msg.permissionMode)) {
          send({ type: 'error', message: `Invalid permission mode: ${msg.permissionMode}` })
          break
        }
        sessions.setPermissionMode(sessionId, msg.permissionMode)
      }
      break
    }

    // No-op: stream-json mode doesn't use a PTY, so terminal resize has no effect.
    // Kept as a recognized message type so the client doesn't need to guard against it.
    case 'resize':
      break

    // Health-check / keep-alive: client pings periodically and on visibility restore.
    case 'ping':
      send({ type: 'pong' })
      break

    // Compute git diff for the session's working directory and return structured results.
    // Diff responses carry the request and session they answer, so a client
    // that has since switched session or view can drop late results.
    case 'get_diff': {
      const sessionId = clientSessions.get(ws)
      const { requestId } = msg
      const view = msg.scope ?? 'all'
      if (!sessionId) { send({ type: 'diff_error', message: 'Not in a session', requestId }); break }
      if (!isDiffView(view)) { send({ type: 'diff_error', message: `Unknown diff view: ${String(view)}`, requestId, sessionId }); break }
      const root = typeof msg.root === 'string' ? msg.root : undefined
      void sessions.getDiff(sessionId, view, root).then(result => { send({ ...result, requestId, sessionId, ...(root ? { root } : {}) } as WsServerMessage) })
      break
    }

    case 'get_change_summary': {
      const sessionId = clientSessions.get(ws)
      if (!sessionId) break
      void sessions.getChangeSummary(sessionId).then(summary => {
        if (summary) send({ type: 'change_summary', sessionId, ...summary })
      })
      break
    }

    case 'get_pr_status': {
      const sessionId = clientSessions.get(ws)
      const { requestId } = msg
      if (!sessionId) { send({ type: 'error', message: 'Not in a session' }); break }
      void sessions.getPrStatus(sessionId, msg.refresh === true).then(status => {
        if (status) send({ type: 'pr_status', status, requestId, sessionId })
      })
      break
    }

    // --- Review comments: anchored drafts, sent to the agent as one prompt ---

    case 'review_comments_get': {
      const sessionId = clientSessions.get(ws)
      if (!sessionId) { send({ type: 'review_error', message: 'Not in a session' }); break }
      void sessions.listReviewComments(sessionId).then(comments => {
        if (comments) send({ type: 'review_comments', sessionId, comments })
      })
      break
    }

    case 'review_comment_add':
    case 'review_comment_update':
    case 'review_comment_delete':
    case 'review_feedback_send': {
      const sessionId = clientSessions.get(ws)
      if (!sessionId) { send({ type: 'review_error', message: 'Not in a session' }); break }
      const author = reviewAuthor(msg)
      const done = (error: string | null) => { if (error) send({ type: 'review_error', message: error, sessionId }) }
      if (msg.type === 'review_comment_add') {
        const { path, side, startLine, endLine, view, baseCommit, headCommit } = msg
        if (!isDiffView(view)) { done(`Unknown diff view: ${String(view)}`); break }
        void sessions.addReviewComment(sessionId, { path, side, startLine, endLine, view, baseCommit, headCommit }, msg.body, author).then(done)
      } else if (msg.type === 'review_comment_update') {
        void sessions.updateReviewComment(sessionId, msg.id, msg.body, author).then(done)
      } else if (msg.type === 'review_comment_delete') {
        void sessions.deleteReviewComment(sessionId, msg.id, author).then(done)
      } else {
        const ids = Array.isArray(msg.ids) ? msg.ids.filter((id): id is string => typeof id === 'string') : undefined
        void sessions.sendReviewFeedback(sessionId, { ids, includeStale: msg.includeStale === true }).then(done)
      }
      break
    }

    // --- Canvas: items beside the chat (docs/CANVAS-SPEC.md) ---

    case 'canvas_list': {
      const sessionId = clientSessions.get(ws)
      if (!sessionId) { send({ type: 'canvas_error', message: 'Not in a session' }); break }
      send(sessions.canvas.list(sessionId))
      break
    }

    case 'canvas_get': {
      const sessionId = clientSessions.get(ws)
      if (!sessionId) { send({ type: 'canvas_error', message: 'Not in a session' }); break }
      void sessions.canvas.get(sessionId, msg.itemId, msg.revision).then(send)
      break
    }

    case 'canvas_original_get': {
      const sessionId = clientSessions.get(ws)
      if (typeof msg.requestId !== 'string' || msg.requestId.length > 100) break
      if (!sessionId) { send({ type: 'canvas_original_chunk', sessionId: '', itemId: '', revision: 0, requestId: msg.requestId, offset: 0, error: 'Not in a session' }); break }
      void sessions.canvas.originalChunk(sessionId, msg.itemId, msg.revision, msg.offset, msg.requestId).then(send)
      break
    }

    case 'canvas_open_file':
    case 'canvas_pin':
    case 'canvas_delete': {
      const sessionId = clientSessions.get(ws)
      if (!sessionId) { send({ type: 'canvas_error', message: 'Not in a session' }); break }
      const done = (error: string | null) => { if (error) send({ type: 'canvas_error', message: error, sessionId }) }
      if (msg.type === 'canvas_open_file') void sessions.canvas.openFile(sessionId, msg.path, msg.root).then(done)
      else if (msg.type === 'canvas_pin') void sessions.canvas.pin(sessionId, msg.itemId, msg.revision).then(done)
      else void sessions.canvas.delete(sessionId, msg.itemId).then(done)
      break
    }

    case 'mcp_app_call': {
      const sessionId = clientSessions.get(ws)
      const { itemId, callId } = msg
      if (typeof callId !== 'string' || typeof itemId !== 'string') break
      if (!sessionId) { send({ type: 'mcp_app_result', sessionId: '', itemId, callId, error: 'Not in a session' }); break }
      void sessions.appToolCalls.call(sessionId, itemId, msg.tool, msg.arguments, msg.confirmed === true).then((outcome) => {
        send(outcome.ok
          ? { type: 'mcp_app_result', sessionId, itemId, callId, result: outcome.result }
          : { type: 'mcp_app_result', sessionId, itemId, callId, error: outcome.error, ...(outcome.needsConfirmation ? { needsConfirmation: true } : {}), ...(outcome.refused ? { refused: true } : {}) })
      }, (err: unknown) => {
        console.error('[mcp-app] tool call failed', err)
        send({ type: 'mcp_app_result', sessionId, itemId, callId, error: 'The tool call failed.' })
      })
      break
    }

    // --- Live preview: dev servers in Canvas (docs/CANVAS-SPEC.md §8) ---

    case 'preview_gateway_close':
    case 'preview_gateway_revoke': {
      const sessionId = clientSessions.get(ws)
      if (!sessionId) { send({ type: 'canvas_error', message: 'Not in a session' }); break }
      if (msg.type === 'preview_gateway_revoke') {
        const error = sessions.previews.revokeGateway(sessionId)
        if (error) send({ type: 'canvas_error', message: error, sessionId })
      } else if (typeof msg.itemId === 'string') {
        sessions.previews.closeGateway(sessionId, msg.itemId)
      }
      break
    }

    case 'preview_configs':
    case 'preview_open':
    case 'preview_launch':
    case 'preview_stop':
    case 'preview_restart':
    case 'preview_logs': {
      const sessionId = clientSessions.get(ws)
      if (!sessionId) { send({ type: 'canvas_error', message: 'Not in a session' }); break }
      const done = (error: string | null) => { if (error) send({ type: 'canvas_error', message: error, sessionId }) }
      const previews = sessions.previews
      if (msg.type === 'preview_configs') void previews.configs(sessionId).then(send)
      else if (msg.type === 'preview_logs') send(previews.logs(sessionId, msg.itemId))
      else if (typeof (msg.type === 'preview_launch' ? msg.name : msg.itemId) !== 'string') done('Missing preview.')
      else if (msg.type === 'preview_open') {
        const live = msg.live === 'gateway' ? 'gateway' as const : msg.live !== false
        void previews.open(sessionId, msg.itemId, { live, gateway: { parent: msg.parent, previewDomain: msg.previewDomain, consent: msg.consent } }).then(done)
      }
      else if (msg.type === 'preview_launch') void previews.launch(sessionId, msg.name, typeof msg.digest === 'string' ? msg.digest : undefined).then(done)
      else if (msg.type === 'preview_stop') void previews.stop(sessionId, msg.itemId).then(done)
      else void previews.restart(sessionId, msg.itemId).then(done)
      break
    }

    case 'preview_snapshot': {
      const sessionId = clientSessions.get(ws)
      if (!sessionId) { send({ type: 'canvas_error', message: 'Not in a session' }); break }
      if (typeof msg.itemId !== 'string') { send({ type: 'canvas_error', message: 'Missing preview.', sessionId }); break }
      const itemId = msg.itemId
      void sessions.previews.snapshot(sessionId, itemId, { path: msg.path, viewport: msg.viewport, fullPage: msg.fullPage }).then((r) => {
        send({ type: 'preview_snapshot_result', sessionId, itemId, ...r })
      })
      break
    }

    case 'set_review_base': {
      const sessionId = clientSessions.get(ws)
      const { requestId, scope: view } = msg
      if (!sessionId) { send({ type: 'diff_error', message: 'Not in a session', requestId }); break }
      if (!isDiffView(view)) { send({ type: 'diff_error', message: `Unknown diff view: ${String(view)}`, requestId, sessionId }); break }
      const base = typeof msg.base === 'string' && msg.base.trim() ? msg.base.trim() : null
      void sessions.setReviewBase(sessionId, base).then(async (error) => {
        if (error) { send({ type: 'diff_error', message: error, scope: view, requestId, sessionId }); return }
        const result = await sessions.getDiff(sessionId, view)
        send({ ...result, requestId, sessionId } as WsServerMessage)
      })
      break
    }

    // Move a running session into a git worktree mid-conversation.
    // Stops the Claude process first, creates the worktree, then restarts Claude in it.
    // Preserves the Claude session ID so the CLI resumes with full conversation context.
    // Recover an isolated session whose worktree failed or disappeared.
    case 'retry_worktree': {
      const sessionId = clientSessions.get(ws)
      if (!sessionId) { send({ type: 'error', message: 'Not in a session' }); break }
      void sessions.retryWorktree(sessionId).then((result) => {
        if (!result.ok) {
          send({ type: 'system_message', subtype: 'error', text: `Worktree retry failed: ${result.message}` })
        }
      })
      break
    }

    // Explicit, user-chosen switch of an isolated session to the shared checkout.
    case 'use_existing_checkout': {
      const sessionId = clientSessions.get(ws)
      if (!sessionId) { send({ type: 'error', message: 'Not in a session' }); break }
      if (!sessions.useExistingCheckout(sessionId)) {
        send({ type: 'error', message: 'Session cannot switch to the shared checkout right now' })
      }
      break
    }

    case 'move_to_worktree': {
      const sessionId = clientSessions.get(ws)
      if (!sessionId) { send({ type: 'error', message: 'Not in a session' }); break }
      const session = sessions.get(sessionId)
      if (!session) { send({ type: 'error', message: 'Session not found' }); break }
      if (session.worktreePath) { send({ type: 'error', message: 'Session is already in a worktree' }); break }

      const originalDir = session.workingDir
      // Wait for the old process to fully exit before creating the worktree
      // and restarting, to avoid "Session ID already in use" errors.
      void sessions.stopClaudeAndWait(sessionId).then(() => {
        // Keep claudeSessionId so Claude CLI resumes with full conversation
        // context after the restart.  stopClaudeAndWait() already awaits
        // process exit, so the session lock should be released.
        return sessions.prepareSessionWorktree(sessionId, originalDir)
      }).then((result) => {
        if (result.ok) {
          const wtName = result.path.split('/').pop() ?? result.path
          const createdMsg = { type: 'worktree_created' as const, worktreePath: result.path, workingDir: result.path }
          sessions.broadcast(session, createdMsg)
          const notifMsg = { type: 'system_message' as const, subtype: 'notification' as const, text: `Moved to worktree: ${wtName}` }
          sessions.addToHistory(session, notifMsg)
          sessions.broadcast(session, notifMsg)
        } else {
          send({ type: 'system_message', subtype: 'error', text: `Failed to create worktree: ${result.message} Continuing in the current checkout.` })
        }
        // Restart Claude — in the worktree on success, or where it already was
        // on failure (the session was not isolated before the move).
        sessions.startClaude(sessionId)
      }).catch((err) => {
        console.error('[worktree] move_to_worktree failed:', err)
        send({ type: 'system_message', subtype: 'error', text: 'Failed to move to worktree.' })
        sessions.startClaude(sessionId)
      })
      break
    }

    // Discard uncommitted changes (git checkout/clean) for specified paths in the session's repo.
    case 'discard_changes': {
      const sessionId = clientSessions.get(ws)
      if (sessionId) {
        const root = typeof msg.root === 'string' ? msg.root : undefined
        void sessions.discardChanges(sessionId, msg.scope, msg.paths, msg.statuses, root).then(result => { send({ ...result, sessionId, ...(root ? { root } : {}) } as WsServerMessage) })
      } else {
        send({ type: 'diff_error', message: 'Not in a session' })
      }
      break
    }

  }
}
