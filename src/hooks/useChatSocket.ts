/**
 * Core WebSocket hook for Codekin chat sessions.
 *
 * Manages session join/leave/create, sending user input and prompt responses,
 * and converting raw WsServerMessage events into ChatMessage[] for the UI.
 *
 * Text streaming is batched via requestAnimationFrame for ~60fps rendering
 * without flooding React state updates on every small text delta.
 *
 * Transport lifecycle (connect/reconnect/auth/ping) is delegated to
 * useWsConnection, keeping this hook focused on session-level concerns.
 */

import { useRef, useCallback, useEffect, useState } from 'react'
import type { WsClientMessage, WsServerMessage, ChatMessage, TaskItem, PermissionMode } from '../types'
import { usePromptState } from './usePromptState'
import { useWsConnection } from './useWsConnection'
import { getPref, setPref } from '../lib/prefs'
import { track } from '../lib/analytics'

/** A model chosen explicitly for a new session (with its effort, if any). */
export interface CreateSessionModel {
  model?: string
  effort?: string
}

/** Max chat messages kept in the browser before trimming older entries. */
const MAX_BROWSER_MESSAGES = 500

/** A page of earlier messages that has not arrived by then can be asked for again. */
const LOAD_EARLIER_TIMEOUT_MS = 15_000

/** The joined session's replay position in its server history (see server/history-window.ts). */
interface EarlierHistory {
  sessionId: string
  /** Absolute position of the oldest history entry shown. */
  start: number
  hasMore: boolean
  loading: boolean
}

/** Shown in the chat while the socket is down (e.g. the Codekin server restarted). */
const DISCONNECT_TEXT = 'Connection to Codekin lost. Reconnecting…'
/** Persistent marker added once the session rejoins after a drop. */
const RECONNECT_TEXT = 'Reconnected to Codekin'
/**
 * How long a drop must last before the chat says so. Phones drop the socket
 * on every screen lock and usually rejoin within a second or two of waking;
 * announcing each of those reads as instability.
 */
const DISCONNECT_NOTICE_DELAY_MS = 3_000

/** Monotonically increasing counter for stable React keys across trims. */
let msgKeyCounter = 0
function nextKey(): string { return `m${++msgKeyCounter}` }

interface UseChatSocketOptions {
  token: string
  onSessionCreated?: (sessionId: string, agent: import('../types').CodingProvider) => void
  onSessionJoined?: (sessionId: string) => void
  onSessionRenamed?: (sessionId: string, name: string) => void
  onSessionsUpdated?: () => void
  onError?: (msg: string) => void
  /** Called for every raw incoming WsServerMessage (for external consumers like useDiff). */
  onRawMessage?: (msg: WsServerMessage) => void
}

/**
 * Core message application logic — mutates `messages` array in place.
 * Returns true if the array was modified (element added or existing element changed).
 * Both processMessage (immutable wrapper) and rebuildFromHistory use this
 * to eliminate the duplicated switch logic.
 */
function applyMessageMut(messages: ChatMessage[], msg: WsServerMessage): boolean {
  const last = messages.length > 0 ? messages[messages.length - 1] : undefined

  switch (msg.type) {
    case 'output':
      if (last && last.type === 'assistant' && !last.complete) {
        last.text += msg.data
      } else {
        messages.push({ type: 'assistant', text: msg.data, complete: false, ts: Date.now(), key: nextKey() })
      }
      return true

    case 'result':
      if (last && last.type === 'assistant' && !last.complete) {
        last.complete = true
        return true
      }
      return false

    case 'system_message':
      messages.push({ type: 'system', subtype: msg.subtype, text: msg.text, model: msg.model, key: nextKey() })
      return true

    case 'user_echo':
      messages.push({ type: 'user', text: msg.text, ts: Date.now(), key: nextKey() })
      return true

    case 'joe_message':
      messages.push({
        type: 'joe',
        role: msg.role,
        text: msg.text,
        requestId: msg.requestId,
        milestone: msg.milestone,
        instruction: msg.instruction,
        notice: msg.notice,
        task: msg.task,
        ts: Date.parse(msg.ts) || Date.now(),
        key: msg.id,
      })
      return true

    case 'claude_started':
      messages.push({ type: 'system', subtype: 'init', text: 'Session started', key: nextKey() })
      return true

    case 'tool_active':
      if (last && last.type === 'tool_group') {
        last.tools.push({ name: msg.toolName, active: true })
      } else {
        messages.push({ type: 'tool_group', tools: [{ name: msg.toolName, active: true }], key: nextKey() })
      }
      return true

    case 'tool_done':
      if (last && last.type === 'tool_group') {
        for (let i = last.tools.length - 1; i >= 0; i--) {
          if (last.tools[i].name === msg.toolName && last.tools[i].active) {
            last.tools[i] = { name: msg.toolName, summary: msg.summary, active: false }
            break
          }
        }
        return true
      }
      return false

    case 'tool_output':
      messages.push({ type: 'tool_output', content: msg.content, isError: msg.isError, key: nextKey() })
      return true

    case 'image':
      messages.push({ type: 'image', base64: msg.base64, mediaType: msg.mediaType, key: nextKey() })
      return true

    case 'planning_mode':
      messages.push({ type: 'planning_mode', active: msg.active, key: nextKey() })
      return true

    case 'canvas_event':
      messages.push({ type: 'canvas_card', itemId: msg.itemId, kind: msg.kind, title: msg.title, revision: msg.revision, action: msg.action, key: nextKey() })
      return true

    default:
      return false
  }
}

/**
 * Immutable reducer: applies a single WsServerMessage to the ChatMessage array.
 * Used for real-time message processing (one event at a time).
 * Wraps applyMessageMut with defensive cloning to preserve React immutability.
 */

export function processMessage(messages: ChatMessage[], msg: WsServerMessage): ChatMessage[] {
  // Clone the array; defensively clone the last element if it could be mutated in-place
  const clone = [...messages]
  const lastIdx = clone.length - 1
  if (lastIdx >= 0) {
    const last = clone[lastIdx]
    if (last.type === 'assistant' && !last.complete) {
      clone[lastIdx] = { ...last }
    } else if (last.type === 'tool_group') {
      clone[lastIdx] = { ...last, tools: [...last.tools] }
    }
  }

  const modified = applyMessageMut(clone, msg)
  return modified ? clone : messages
}

/**
 * Cap message list to `max` (MAX_BROWSER_MESSAGES unless the reader loaded
 * earlier messages), prepending a trim notice if truncated.
 */
export function trimMessages(msgs: ChatMessage[], max = MAX_BROWSER_MESSAGES): ChatMessage[] {
  if (msgs.length <= max) return msgs
  return [
    { type: 'system', subtype: 'trim', text: 'Older messages trimmed', key: nextKey() } as ChatMessage,
    ...msgs.slice(-max + 1),
  ]
}

/**
 * O(n) rebuild from history buffer — avoids O(n²) array cloning of
 * calling processMessage() in a loop. Delegates to applyMessageMut
 * which operates directly on the mutable array.
 */
export function rebuildFromHistory(buffer: WsServerMessage[]): ChatMessage[] {
  const messages: ChatMessage[] = []
  for (const msg of buffer) {
    applyMessageMut(messages, msg)
  }
  return messages
}

/** Quiet period before an effort change is sent, so stepping through levels costs one restart. */
export const EFFORT_SEND_DELAY_MS = 400

export function useChatSocket({
  token,
  onSessionCreated,
  onSessionJoined,
  onSessionRenamed,
  onSessionsUpdated,
  onError,
  onRawMessage,
}: UseChatSocketOptions) {
  const callbacksRef = useRef({ onSessionCreated, onSessionJoined, onSessionRenamed, onSessionsUpdated, onError, onRawMessage })
  useEffect(() => {
    callbacksRef.current = { onSessionCreated, onSessionJoined, onSessionRenamed, onSessionsUpdated, onError, onRawMessage }
  })

  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [planningMode, setPlanningMode] = useState(false)
  const [isProcessing, setIsProcessing] = useState(false)
  const [tasks, setTasks] = useState<TaskItem[]>([])
  const [currentModel, setCurrentModel] = useState<string | null>(() => getPref('claudeModel') ?? null)
  /** Reasoning effort of the joined session (null = the harness default). */
  const [currentEffort, setCurrentEffort] = useState<string | null>(null)
  /** Provider of the currently joined session, synced from session_joined. */
  const [sessionProvider, setSessionProvider] = useState<import('../types').CodingProvider | null>(null)
  /** Mirror of currentModel for callbacks that must not re-create on every model change. */
  const currentModelRef = useRef(currentModel)
  useEffect(() => { currentModelRef.current = currentModel }, [currentModel])
  const [currentPermissionMode, setCurrentPermissionMode] = useState<PermissionMode>(() =>
    getPref('permissionMode') ?? 'acceptEdits'
  )
  const [thinkingSummary, setThinkingSummary] = useState<string | null>(null)
  const promptState = usePromptState()
  const currentSessionId = useRef<string | null>(null)
  /** Whether the create now awaiting its `session_created` asked for a worktree. */
  const createAskedWorktree = useRef(false)
  /** Message cap: MAX_BROWSER_MESSAGES, raised by each page of earlier messages the reader loads. */
  const capRef = useRef(MAX_BROWSER_MESSAGES)
  /**
   * Where the joined session's replay starts in its server history, and
   * whether older entries can be loaded. Null for a new session, or a server
   * that replays a fixed count with no paging.
   */
  const [earlier, setEarlierState] = useState<EarlierHistory | null>(null)
  const earlierRef = useRef<EarlierHistory | null>(null)
  const setEarlier = useCallback((next: EarlierHistory | null) => {
    earlierRef.current = next
    setEarlierState(next)
  }, [])
  /** True once a drop has been announced in the chat, until the session rejoins. */
  const wasDisconnectedRef = useRef(false)
  /** Pending announcement of a drop; cancelled if the session rejoins first. */
  const disconnectNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [renderSessionId, setRenderSessionId] = useState<string | null>(null)
  const activePrompt = promptState.getActive(renderSessionId)
  const promptQueueSize = promptState.getQueueSize(renderSessionId)

  // ---------------------------------------------------------------------------
  // Streaming performance: batch consecutive text deltas and flush once per
  // animation frame. Without this, each small delta (often just a few chars)
  // triggers a full React render cycle, causing jank at high token throughput.
  // ---------------------------------------------------------------------------
  const pendingTextRef = useRef('')
  const rafRef = useRef<number | null>(null)

  const flushPendingText = useCallback(() => {
    rafRef.current = null
    const text = pendingTextRef.current
    if (!text) return
    pendingTextRef.current = ''
    setMessages(prev => {
      const last = prev[prev.length - 1]
      if (last && last.type === 'assistant' && !last.complete) {
        const updated = [...prev]
        updated[updated.length - 1] = { ...last, text: last.text + text }
        return trimMessages(updated, capRef.current)
      }
      return trimMessages([...prev, { type: 'assistant', text, complete: false, ts: Date.now(), key: nextKey() }], capRef.current)
    })
  }, [])

  const flushBeforeStructuralMessage = useCallback(() => {
    if (pendingTextRef.current) {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      flushPendingText()
    }
  }, [flushPendingText])

  // ---------------------------------------------------------------------------
  // Message handler — processes all WsServerMessage types from the connection
  // ---------------------------------------------------------------------------
  const handleMessage = useCallback((msg: WsServerMessage) => {
    callbacksRef.current.onRawMessage?.(msg)
    switch (msg.type) {
      case 'thinking':
        setThinkingSummary(msg.summary)
        setIsProcessing(true)
        break

      case 'output': {
        setThinkingSummary(null)
        setIsProcessing(true)
        pendingTextRef.current += msg.data
        if (!rafRef.current) {
          rafRef.current = requestAnimationFrame(flushPendingText)
        }
        break
      }

      case 'result':
        setIsProcessing(false)
        setThinkingSummary(null)
        flushBeforeStructuralMessage()
        setMessages(prev => trimMessages(processMessage(prev, msg), capRef.current))
        break

      case 'system_message':
        if (msg.subtype === 'init' && msg.model) {
          setCurrentModel(msg.model)
          setPref('claudeModel', msg.model)
        }
        flushBeforeStructuralMessage()
        setMessages(prev => trimMessages(processMessage(prev, msg), capRef.current))
        break

      case 'user_echo':
      case 'joe_message':
        flushBeforeStructuralMessage()
        setMessages(prev => trimMessages(processMessage(prev, msg), capRef.current))
        break

      case 'tool_active':
        setThinkingSummary(null)
        setIsProcessing(true)
        flushBeforeStructuralMessage()
        setMessages(prev => trimMessages(processMessage(prev, msg), capRef.current))
        break

      case 'tool_done':
        flushBeforeStructuralMessage()
        setMessages(prev => trimMessages(processMessage(prev, msg), capRef.current))
        break

      case 'tool_output':
        flushBeforeStructuralMessage()
        setMessages(prev => trimMessages(processMessage(prev, msg), capRef.current))
        break

      case 'image':
      case 'canvas_event':
        flushBeforeStructuralMessage()
        setMessages(prev => trimMessages(processMessage(prev, msg), capRef.current))
        break

      case 'planning_mode':
        setPlanningMode(msg.active)
        setMessages(prev => trimMessages(processMessage(prev, msg), capRef.current))
        break

      // Structured server-driven mode change (plan approval, fallback restart,
      // another client switching modes) — keeps the toolbar in sync.
      case 'permission_mode_changed':
        setCurrentPermissionMode(msg.permissionMode)
        break

      case 'todo_update':
        setTasks(msg.tasks)
        break

      // Prompt handling: permission requests and questions from Claude's control protocol.
      // See server/types.ts:ClaudeControlRequest — prompt responses require a control_response
      // wrapper sent via the 'prompt_response' WsClientMessage type, not a regular 'input' message.
      case 'prompt': {
        const sid = msg.sessionId ?? currentSessionId.current
        if (!sid) break
        promptState.enqueue(msg, sid)
        if (sid === currentSessionId.current) {
          setIsProcessing(false)
          setThinkingSummary(null)
        }
        break
      }

      case 'prompt_dismiss': {
        promptState.dismiss(msg.requestId)
        break
      }

      // Our answer went nowhere. Sending it turned the spinner on; the server
      // says whether the agent is actually still working.
      case 'prompt_response_dropped':
        setIsProcessing(msg.processing)
        flushBeforeStructuralMessage()
        setMessages(prev => trimMessages(processMessage(prev, { type: 'system_message', subtype: 'error', text: msg.reason }), capRef.current))
        break

      case 'session_created':
        currentSessionId.current = msg.sessionId
        setRenderSessionId(msg.sessionId)
        setMessages([])
        setTasks([])
        capRef.current = MAX_BROWSER_MESSAGES
        setEarlier(null)
        setIsProcessing(false)
        setThinkingSummary(null)
        // Adopt the new session's harness and model right away. Until the
        // sessions list catches up, the previous session's model (or the
        // default harness's) would otherwise be pushed onto this one.
        setSessionProvider(msg.provider ?? null)
        setCurrentModel(msg.model ?? null)
        setCurrentEffort(msg.effort ?? null)
        track('session_created', { agent: msg.provider ?? 'claude', worktree: createAskedWorktree.current })
        callbacksRef.current.onSessionCreated?.(msg.sessionId, msg.provider ?? 'claude')
        break

      case 'session_joined': {
        currentSessionId.current = msg.sessionId
        setRenderSessionId(msg.sessionId)
        setIsProcessing(false)
        setThinkingSummary(null)
        // Sync model, provider, and permission mode from server state
        if (msg.model) {
          setCurrentModel(msg.model)
          setPref('claudeModel', msg.model)
        }
        setSessionProvider(msg.provider ?? null)
        setCurrentEffort(msg.effort ?? null)
        // Show the joined session's mode without making it the default for
        // new sessions — only an explicit choice (setPermissionMode) does that.
        if (msg.permissionMode) setCurrentPermissionMode(msg.permissionMode)
        let rebuilt: ChatMessage[] = []
        let restoredPlanMode = false
        let restoredTasks: TaskItem[] = []
        if (msg.outputBuffer?.length) {
          rebuilt = rebuildFromHistory(msg.outputBuffer)
          for (const bufferedMsg of msg.outputBuffer) {
            if (bufferedMsg.type === 'planning_mode') {
              restoredPlanMode = bufferedMsg.active
            }
            if (bufferedMsg.type === 'todo_update') {
              restoredTasks = bufferedMsg.tasks
            }
          }
        }
        // If we rejoined after a connection drop (e.g. server restart), append a
        // persistent marker so the user sees that the outage happened — the
        // transient DISCONNECT_TEXT bubble is wiped by this history rebuild.
        if (disconnectNoticeTimer.current) {
          clearTimeout(disconnectNoticeTimer.current)
          disconnectNoticeTimer.current = null
        }
        if (wasDisconnectedRef.current) {
          wasDisconnectedRef.current = false
          rebuilt.push({ type: 'system', subtype: 'init', text: RECONNECT_TEXT, key: nextKey() })
        }
        // Prefer the server's authoritative plan state over the value
        // reconstructed from (possibly truncated) history.
        setPlanningMode(msg.planState ? msg.planState !== 'idle' : restoredPlanMode)
        setTasks(restoredTasks)
        capRef.current = MAX_BROWSER_MESSAGES
        setEarlier(typeof msg.historyStart === 'number'
          ? { sessionId: msg.sessionId, start: msg.historyStart, hasMore: !!msg.historyHasMore, loading: false }
          : null)
        setMessages(trimMessages(rebuilt, capRef.current))
        callbacksRef.current.onSessionJoined?.(msg.sessionId)
        break
      }

      // Earlier messages the reader asked for: rebuilt on their own and put
      // above the transcript. A page for another session or position is stale.
      case 'history_page': {
        const cur = earlierRef.current
        if (!cur || msg.sessionId !== currentSessionId.current || msg.sessionId !== cur.sessionId || msg.before !== cur.start) break
        const older = rebuildFromHistory(msg.entries)
        capRef.current += older.length
        setMessages(prev => (prev[0]?.type === 'system' && prev[0].subtype === 'trim') ? prev : [...older, ...prev])
        setEarlier({ ...cur, start: msg.start, hasMore: msg.hasMore && msg.start < msg.before, loading: false })
        break
      }

      case 'claude_started':
        setMessages(prev => trimMessages(processMessage(prev, msg), capRef.current))
        break

      case 'claude_stopped':
      case 'exit': {
        setIsProcessing(false)
        setThinkingSummary(null)
        const sid = currentSessionId.current
        if (sid) promptState.clearForSession(sid)
        break
      }

      case 'error':
        callbacksRef.current.onError?.(msg.message)
        break

      case 'session_deleted':
        setMessages(prev => trimMessages([...prev, { type: 'system', subtype: 'error', text: 'Session was deleted', key: nextKey() }], capRef.current))
        break

      case 'connected':
      case 'pong':
        break

      case 'session_name_update':
        callbacksRef.current.onSessionRenamed?.(msg.sessionId, msg.name)
        break

      case 'sessions_updated':
        callbacksRef.current.onSessionsUpdated?.()
        break

      case 'worktree_created':
        // Trigger a sessions refresh so sidebar picks up the new worktreePath
        callbacksRef.current.onSessionsUpdated?.()
        break

      case 'info':
        break

    }
  }, [flushPendingText, flushBeforeStructuralMessage, promptState, setEarlier])

  const handleMessageRef = useRef(handleMessage)
  useEffect(() => { handleMessageRef.current = handleMessage }, [handleMessage])

  // ---------------------------------------------------------------------------
  // Connection layer — delegates transport to useWsConnection
  // ---------------------------------------------------------------------------
  const onDisconnect = useCallback(() => {
    setIsProcessing(false)
    setThinkingSummary(null)
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    // Surface a visible notice when the connection stays down (e.g. the
    // Codekin server restarted). Only while viewing a session, and de-duped so
    // repeated close events don't stack. Cleared/replaced once the session
    // rejoins; a drop that rejoins within the delay is never announced.
    if (currentSessionId.current && !disconnectNoticeTimer.current) {
      disconnectNoticeTimer.current = setTimeout(() => {
        disconnectNoticeTimer.current = null
        if (!currentSessionId.current) return
        wasDisconnectedRef.current = true
        setMessages(prev => {
          const last = prev[prev.length - 1]
          if (prev.length > 0 && last.type === 'system' && last.subtype === 'exit' && last.text === DISCONNECT_TEXT) return prev
          return trimMessages([...prev, { type: 'system', subtype: 'exit', text: DISCONNECT_TEXT, key: nextKey() }], capRef.current)
        })
      }, DISCONNECT_NOTICE_DELAY_MS)
    }
  }, [])

  useEffect(() => () => {
    if (disconnectNoticeTimer.current) clearTimeout(disconnectNoticeTimer.current)
  }, [])

  const onHealthPong = useCallback((sendFn: (msg: WsClientMessage) => void) => {
    const sid = currentSessionId.current
    if (sid) sendFn({ type: 'join_session', sessionId: sid })
  }, [])

  const { connState, send, disconnect, restoreSession, reconnect } = useWsConnection({
    token,
    onMessageRef: handleMessageRef,
    onDisconnect,
    onHealthPong,
  })

  // ---------------------------------------------------------------------------
  // Session-level operations
  // ---------------------------------------------------------------------------

  /**
   * An effort pick not yet sent. Stepping through levels (⌘⇧E) updates the
   * picker at once but sends only the level the user settles on — for Claude
   * every set_effort is a CLI restart.
   */
  const pendingEffort = useRef<{ effort: string | null; timer: ReturnType<typeof setTimeout> } | null>(null)

  /** Send a pending effort now — before anything that changes which session it lands on. */
  const flushEffort = useCallback(() => {
    const pending = pendingEffort.current
    if (!pending) return
    clearTimeout(pending.timer)
    pendingEffort.current = null
    send({ type: 'set_effort', effort: pending.effort })
  }, [send])

  useEffect(() => () => {
    if (pendingEffort.current) clearTimeout(pendingEffort.current.timer)
  }, [])

  const joinSession = useCallback((sessionId: string) => {
    flushEffort()
    send({ type: 'join_session', sessionId })
  }, [send, flushEffort])

  const createSession = useCallback((name: string, workingDir: string, useWorktree?: boolean, permissionMode?: PermissionMode, provider?: import('../types').CodingProvider, explicit?: CreateSessionModel) => {
    flushEffort()
    createAskedWorktree.current = useWorktree === true
    // A caller that chose the model itself (the new-session composer) passes
    // it for any provider.
    if (explicit?.model) {
      send({ type: 'create_session', name, workingDir, useWorktree, permissionMode, provider, model: explicit.model, ...(explicit.effort ? { effort: explicit.effort } : {}) })
      return
    }
    // Otherwise pass the model the picker is currently showing, so the CLI
    // starts on it instead of on the server's own default (which the picker
    // then flips to when the init message arrives). Only for Claude sessions
    // and only for Claude model IDs — passing a cross-provider model (e.g. a
    // Claude model to an OpenCode session) causes a spurious model message.
    const model = currentModelRef.current
    const carryModel = (provider ?? 'claude') === 'claude' && model?.startsWith('claude-') ? model : undefined
    // The effort remembered for that model travels with it.
    const carryEffort = carryModel ? getPref('modelEfforts')?.[carryModel] : undefined
    send({ type: 'create_session', name, workingDir, useWorktree, permissionMode, provider, model: carryModel, ...(carryEffort ? { effort: carryEffort } : {}) })
  }, [send, flushEffort])

  const sendInput = useCallback((data: string, displayText?: string) => {
    send({ type: 'input', data, ...(displayText ? { displayText } : {}) } as WsClientMessage)
    setIsProcessing(true)
    const sid = currentSessionId.current
    if (sid) promptState.clearForSession(sid)
  }, [send, promptState])

  /** Address Agent Joe in the joined session; the coding agent is not involved. */
  const askJoe = useCallback((text: string) => {
    send({ type: 'ask_joe', text })
  }, [send])

  const sendPromptResponse = useCallback((value: string | string[]) => {
    const requestId = activePrompt?.requestId
    send({ type: 'prompt_response', value, requestId } as WsClientMessage)
    // Only the decision on a tool approval: answers to the agent's questions are the user's words.
    if (activePrompt?.promptType === 'permission' && (value === 'allow' || value === 'always_allow' || value === 'deny')) {
      track('tool_approval_answered', { decision: value })
    }
    if (requestId) promptState.dismiss(requestId)
    setIsProcessing(true)
  }, [send, activePrompt?.requestId, activePrompt?.promptType, promptState])

  const leaveSession = useCallback(() => {
    flushEffort()
    send({ type: 'leave_session' })
    currentSessionId.current = null
    setRenderSessionId(null)
    setIsProcessing(false)
    setThinkingSummary(null)
    // No prompt clearing — prompts are session-scoped and persist for when user returns
  }, [send, flushEffort])

  const clearMessages = useCallback(() => {
    setMessages([])
  }, [])

  /** Ask for the page of history before the oldest message shown. */
  const loadEarlier = useCallback(() => {
    const cur = earlierRef.current
    if (!cur || !cur.hasMore || cur.loading || cur.sessionId !== currentSessionId.current) return
    setEarlier({ ...cur, loading: true })
    send({ type: 'load_history', before: cur.start })
    setTimeout(() => {
      const now = earlierRef.current
      if (now?.loading && now.sessionId === cur.sessionId && now.start === cur.start) setEarlier({ ...now, loading: false })
    }, LOAD_EARLIER_TIMEOUT_MS)
  }, [send, setEarlier])

  // A client-side trim drops messages between the loaded pages and the
  // newest ones, so paging would leave a gap: the trim notice shows instead.
  const trimmed = messages[0]?.type === 'system' && messages[0].subtype === 'trim'
  const canLoadEarlier = !!earlier && earlier.hasMore && earlier.sessionId === renderSessionId && !trimmed
  const loadingEarlier = canLoadEarlier && earlier.loading

  /**
   * Switch the session's model. Pass `effort` to change effort in the same
   * restart (null = harness default); omit it to leave effort as it is.
   */
  const setModel = useCallback((model: string, effort?: string | null) => {
    if (effort !== undefined && pendingEffort.current) {
      // set_model carries the effort itself; the pending one is superseded.
      clearTimeout(pendingEffort.current.timer)
      pendingEffort.current = null
    } else {
      flushEffort()
    }
    send({ type: 'set_model', model, ...(effort !== undefined ? { effort } : {}) })
    setCurrentModel(model)
    if (effort !== undefined) setCurrentEffort(effort)
    setPref('claudeModel', model)
  }, [send, flushEffort])

  /**
   * Change the session's reasoning effort (null = harness default). Shown at
   * once; sent after EFFORT_SEND_DELAY_MS without a further change.
   */
  const setEffort = useCallback((effort: string | null) => {
    setCurrentEffort(effort)
    if (pendingEffort.current) clearTimeout(pendingEffort.current.timer)
    pendingEffort.current = { effort, timer: setTimeout(flushEffort, EFFORT_SEND_DELAY_MS) }
  }, [flushEffort])

  const moveToWorktree = useCallback(() => {
    send({ type: 'move_to_worktree' })
  }, [send])

  /** Recreate the joined session's failed or missing worktree. */
  const retryWorktree = useCallback(() => {
    send({ type: 'retry_worktree' })
  }, [send])

  /** Explicitly run the joined isolated session in the shared checkout. */
  const switchToSharedCheckout = useCallback(() => {
    send({ type: 'use_existing_checkout' })
  }, [send])

  /** Switch the session's coding provider. With carryContext, the server
   *  distills the current transcript into a handoff for the new provider. */
  const setProvider = useCallback((provider: import('../types').CodingProvider, carryContext?: boolean) => {
    send({ type: 'set_provider', provider, carryContext })
    // Optimistic — the server confirms via sessions_updated, but the composer
    // control should reflect the choice immediately.
    if (sessionProvider !== provider) {
      setCurrentModel(null)
      setCurrentEffort(null)  // the server clears it too — levels are per harness
    }
    setSessionProvider(provider)
  }, [send, sessionProvider])

  const setPermissionMode = useCallback((mode: PermissionMode) => {
    send({ type: 'set_permission_mode', permissionMode: mode })
    setCurrentPermissionMode(mode)
    setPref('permissionMode', mode)
  }, [send])

  return {
    connState,
    messages,
    tasks,
    planningMode,
    isProcessing,
    thinkingSummary,
    waitingSessions: promptState.waitingSessions,
    activePrompt,
    promptQueueSize,
    currentModel,
    currentEffort,
    sessionProvider,
    send,
    joinSession,
    createSession,
    sendInput,
    askJoe,
    sendPromptResponse,
    leaveSession,
    clearMessages,
    canLoadEarlier,
    loadingEarlier,
    loadEarlier,
    disconnect,
    reconnect,
    restoreSession,
    setModel,
    setEffort,
    setProvider,
    currentPermissionMode,
    setPermissionMode,
    moveToWorktree,
    retryWorktree,
    switchToSharedCheckout,
  }
}
