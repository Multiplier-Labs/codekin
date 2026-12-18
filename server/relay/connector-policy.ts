/**
 * Connector-side permission enforcement (spec §5.2, §10).
 *
 * The hub already decides who may reach a machine, but the connector checks
 * again here against grants pushed to it, because the machine — not the
 * hosted service — is the last word on what runs locally. A relay that is
 * compromised or buggy can misroute a request; it cannot make this file
 * approve a shell command for a viewer.
 *
 * Owners bypass these checks: they already have unrestricted local access.
 */

import type { GrantMap, SessionPermission } from './shares.js'

export type ChannelRole = 'owner' | 'grantee'

export interface ChannelPolicy {
  role: ChannelRole
  /** Session id → permissions. Empty for owners, who are not restricted. */
  grants: GrantMap
  /** Relay user behind the channel; stamped on review comments as their author. */
  userId?: string
}

export interface PolicyDecision {
  allowed: boolean
  /** Why it was refused — surfaced to the browser and the audit log. */
  reason?: string
  /** Permission that was missing, for audit metadata. */
  permission?: SessionPermission
}

const ALLOW: PolicyDecision = { allowed: true }

/**
 * Tool classification for approval prompts. Anything unrecognized counts as
 * mutating: a new tool should require the stricter grant until someone
 * decides otherwise, not the weaker one.
 */
const READONLY_TOOLS = new Set([
  'Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'NotebookRead', 'TodoWrite', 'Task',
])
// Matched case-insensitively: OpenCode names its shell permission `bash`.
const SHELL_TOOLS = new Set(['bash', 'bashoutput', 'killshell'])

/**
 * Permission needed to answer a prompt. A question's answer is free text the
 * agent acts on, so it needs the same right as sending a prompt; tool
 * approvals go by the tool.
 */
export function permissionForPrompt(toolName: string | undefined): SessionPermission {
  if (toolName === 'AskUserQuestion') return 'send_prompt'
  return permissionForTool(toolName)
}

export function permissionForTool(toolName: string | undefined): SessionPermission {
  if (toolName && SHELL_TOOLS.has(toolName.toLowerCase())) return 'approve_shell'
  if (toolName && READONLY_TOOLS.has(toolName)) return 'approve_readonly_tool'
  return 'approve_mutating_tool'
}

/**
 * A proxied path split into the exact pieces that are authorized and then
 * executed. Both gates and the outgoing fetch read these same values, so the
 * URL that was checked is the URL that runs.
 */
export interface CanonicalPath {
  pathname: string
  /** Query string including its leading `?`, or empty. */
  search: string
}

/**
 * Validate a proxied path and return its canonical form, or null when it is
 * ambiguous. A path is ambiguous when anything downstream — WHATWG URL
 * parsing in `fetch`, or Express routing — could read it as a different
 * route than the one authorized: dot segments (literal or percent-encoded),
 * encoded slashes or backslashes, empty segments, fragments, and characters
 * URL parsing would rewrite. Such paths are refused rather than normalized:
 * the frontend never needs them, and refusing leaves no second spelling of
 * a route to reason about.
 */
export function canonicalizePath(path: unknown): CanonicalPath | null {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) return null
  // Printable ASCII only; no fragment, no backslash.
  if (!/^[\x21-\x7e]*$/.test(path) || path.includes('#') || path.includes('\\')) return null

  const q = path.indexOf('?')
  const pathname = q === -1 ? path : path.slice(0, q)
  const search = q === -1 ? '' : path.slice(q)

  if (/%(2e|2f|5c|00)/i.test(pathname)) return null
  const segments = pathname.split('/').slice(1)
  // Empty segments (`a//b`) are refused; a single trailing slash is the one
  // empty segment allowed, and grantees are held to exact routes anyway.
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (seg === '.' || seg === '..') return null
    if (seg === '' && i !== segments.length - 1) return null
  }

  let parsed: URL
  try {
    parsed = new URL(path, 'http://127.0.0.1')
  } catch {
    return null
  }
  if (parsed.pathname !== pathname || parsed.search !== search) {
    // `?` alone parses to an empty search; accept that one harmless case.
    if (!(parsed.pathname === pathname && search === '?' && parsed.search === '')) return null
  }
  return { pathname, search }
}

/**
 * REST routes a grantee may reach at all — deliberately tiny and matched
 * exactly (method and path), because a grantee's real surface is the session
 * stream, not the machine's API. Prefix matching is what let a view grant
 * reach unrelated routes: Express treats `/api/sessions/list/` and
 * `/api/sessions/list` as one route, and anything under a prefix is a route
 * nobody reviewed for grantees.
 *
 * `/api/sessions/list` is allowed but its response is filtered to granted
 * sessions (see filterSessionList), so names and working directories of
 * unshared sessions never leave the machine. `/api/approvals` is absent: it
 * manages repo-wide approval rules, which is machine policy, not session
 * participation. `/api/upload` writes into the screenshots directory only,
 * which is why it can be granted without a path check.
 */
const GRANTEE_ROUTES: ReadonlyArray<{ methods: readonly string[]; path: string }> = [
  { methods: ['GET', 'HEAD'], path: '/api/health' },
  { methods: ['GET', 'HEAD'], path: '/api/sessions/list' },
  { methods: ['POST'], path: '/auth-verify' },
  { methods: ['POST'], path: '/api/upload' },
]

/**
 * Route identity as Express would see it: case-insensitive, trailing slash
 * ignored. Used where under-matching would leak (response filtering), never
 * where over-matching would grant.
 */
function routeKey(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '')
  return (trimmed || '/').toLowerCase()
}

/** Response bodies that must be narrowed before a grantee may see them. */
export function needsSessionListFilter(policy: ChannelPolicy, path: string): boolean {
  if (policy.role !== 'grantee') return false
  const canonical = canonicalizePath(path)
  // An unparsable path never reaches here (it is refused first); if it
  // somehow did, filtering is the safe answer.
  if (!canonical) return true
  return routeKey(canonical.pathname).startsWith('/api/sessions')
}

/**
 * Reduce a `/api/sessions/list` body to the sessions a grantee holds a share
 * for. Returns null when the body is not the expected shape, so the caller
 * can refuse rather than pass through something it could not filter.
 */
export function filterSessionList(policy: ChannelPolicy, body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { sessions?: unknown }
    if (!Array.isArray(parsed.sessions)) return null
    const granted = parsed.sessions.filter(
      (s): s is { id: string } =>
        typeof s === 'object' && s !== null && typeof (s as { id?: unknown }).id === 'string' &&
        Object.hasOwn(policy.grants, (s as { id: string }).id),
    )
    return JSON.stringify({ ...parsed, sessions: granted })
  } catch {
    return null
  }
}

/** Whether a grantee may issue this proxied REST call. */
export function checkRestPolicy(policy: ChannelPolicy, method: string, path: string): PolicyDecision {
  const canonical = canonicalizePath(path)
  if (!canonical) return { allowed: false, reason: 'Malformed path' }
  if (policy.role === 'owner') return ALLOW

  const upper = method.toUpperCase()
  const { pathname } = canonical
  const route = GRANTEE_ROUTES.find(r => r.path === pathname && r.methods.includes(upper))
  if (!route) {
    return { allowed: false, reason: `${upper} ${pathname} is owner-only` }
  }
  if (route.path === '/api/upload' && !hasAnyPermission(policy, 'upload_file')) {
    return { allowed: false, reason: 'Uploading files is not granted', permission: 'upload_file' }
  }
  return ALLOW
}

/** True when the user holds a permission on at least one granted session. */
function hasAnyPermission(policy: ChannelPolicy, permission: SessionPermission): boolean {
  return Object.values(policy.grants).some(perms => perms.includes(permission))
}

export function hasPermission(policy: ChannelPolicy, sessionId: string | null, permission: SessionPermission): boolean {
  if (!sessionId || !Object.hasOwn(policy.grants, sessionId)) return false
  return policy.grants[sessionId].includes(permission)
}

export interface ChannelState {
  /** Session this channel has joined, if any. */
  sessionId: string | null
  /** requestId → toolName, from prompts the local server sent on this channel. */
  pendingPrompts: Map<string, string | undefined>
}

export function newChannelState(): ChannelState {
  return { sessionId: null, pendingPrompts: new Map() }
}

/** Cap on remembered prompts, so a long session cannot grow this unbounded. */
const MAX_TRACKED_PROMPTS = 64

/**
 * Record what the local server sent so later client frames can be judged
 * against it — specifically which tool an approval prompt was for.
 */
export function observeServerFrame(state: ChannelState, frame: string): void {
  const msg = parseFrame(frame)
  if (!msg) return

  if (msg.type === 'prompt' && typeof msg.requestId === 'string') {
    // A replayed prompt (on rejoin) is already tracked and needs no room.
    if (!state.pendingPrompts.has(msg.requestId) && state.pendingPrompts.size >= MAX_TRACKED_PROMPTS) {
      const oldest = state.pendingPrompts.keys().next().value
      if (oldest !== undefined) state.pendingPrompts.delete(oldest)
    }
    // A question's answer is free text however the prompt names its tool
    // (the local server may send none), so record it as one.
    const toolName = msg.promptType === 'question'
      ? 'AskUserQuestion'
      : typeof msg.toolName === 'string' ? msg.toolName : undefined
    state.pendingPrompts.set(msg.requestId, toolName)
    return
  }
  if (msg.type === 'prompt_dismiss' && typeof msg.requestId === 'string') {
    state.pendingPrompts.delete(msg.requestId)
  }
}

/**
 * Server frame types that describe the machine rather than a session, and
 * so are never relayed to a grantee. `webhook_event` names repos, branches
 * and CI workflows, and is fanned out into every session's stream.
 */
const MACHINE_WIDE_FRAME_TYPES = new Set(['webhook_event'])

/**
 * Whether a frame may reach a grantee at all, judged on grants alone. Frames
 * tagged with another session's id are refused: the local server fans some
 * frames out to every socket (an approval prompt for a session with no
 * viewer, carrying its tool input), and a grantee's channel is one of those
 * sockets. Untagged frames are either session-scoped — the local server only
 * sends those to the session this socket joined, which the grantee could
 * only join with a grant — or content-free notices such as `sessions_updated`.
 *
 * Shared with the relay, which applies it too so that connectors predating
 * this check do not leak through the hosted service.
 */
export function isServerFrameVisible(grants: GrantMap, frame: string): boolean {
  const msg = parseFrame(frame)
  if (!msg || typeof msg.type !== 'string') return false
  if (MACHINE_WIDE_FRAME_TYPES.has(msg.type)) return false
  if (msg.sessionId !== undefined && msg.sessionId !== null) {
    return typeof msg.sessionId === 'string' && Object.hasOwn(grants, msg.sessionId)
  }
  return true
}

/**
 * Whether a frame from the local server may be relayed on this channel.
 * Owners see everything. A grantee additionally sees session-tagged frames
 * only for the session the channel has joined, so a prompt for another of
 * their shared sessions is not answered from the wrong session's grant.
 */
export function checkServerFrame(policy: ChannelPolicy, state: ChannelState, frame: string): boolean {
  if (policy.role === 'owner') return true
  if (!isServerFrameVisible(policy.grants, frame)) return false
  const msg = parseFrame(frame)
  if (typeof msg?.sessionId === 'string' && msg.sessionId !== state.sessionId) return false
  // Untagged output is session content too. An earlier successful join is
  // not continuing authority after its grant expires or is revoked.
  if (!hasPermission(policy, state.sessionId, 'view')) return false
  // Preview state carries the proxy's key, and server output can carry
  // anything the dev server prints: the owner's only.
  if (typeof msg?.type === 'string' && msg.type.startsWith('preview_')) return false
  // A snapshot shows the owner's running app, and its console record can
  // carry anything the app logs: the owner's only, like the preview.
  if (msg?.type === 'canvas_item' && (msg as { item?: { source?: { type?: unknown } } }).item?.source?.type === 'snapshot') return false
  // Code, review comments and PR details are part of the diff: a grantee
  // without view_diff must not receive them, even as a broadcast.
  if (typeof msg?.type === 'string' && (DIFF_FRAME_TYPES.has(msg.type) || isFileCanvasItem(msg))) {
    const granted = state.sessionId ? policy.grants[state.sessionId] : undefined
    if (!granted?.includes('view_diff')) return false
  }
  return true
}

/**
 * A Canvas item's content read from a file: opened by the user from the
 * repository, or a revision an agent showed by path. Code, so diff-gated.
 */
function isFileCanvasItem(msg: LocalFrame): boolean {
  if (msg.type !== 'canvas_item') return false
  const m = msg as { revision?: unknown; item?: { source?: { type?: unknown }; revisions?: Array<{ n?: unknown; fromFile?: unknown }> } }
  if (m.item?.source?.type === 'file') return true
  return !!m.item?.revisions?.some(r => r.n === m.revision && r.fromFile === true)
}

/** Prompt options that save a standing approval rule in the owner's project. */
const STANDING_APPROVAL_OPTIONS = new Set(['always_allow', 'approve_pattern'])

/**
 * The frame as a grantee should see it. Prompts lose their "always allow"
 * and pattern options: a grantee may not answer with them (see
 * checkClientFrame), and the browser auto-approves after a countdown
 * whenever "always allow" is offered, so an idle grantee tab would
 * otherwise approve the owner's tool calls by itself. For everyone, preview
 * state loses the proxy's port and key (withoutPreviewEntry). Other frames
 * pass through unchanged.
 */
export function adaptServerFrame(policy: ChannelPolicy, frame: string): string {
  if (policy.role === 'owner') return withoutPreviewEntry(frame)
  const msg = parseFrame(frame) as (LocalFrame & { options?: unknown }) | null
  if (msg?.type !== 'prompt' || !Array.isArray(msg.options)) return frame
  const options = (msg.options as unknown[]).filter(
    o => !(typeof o === 'object' && o !== null && STANDING_APPROVAL_OPTIONS.has((o as { value?: unknown }).value as string)),
  )
  return options.length === msg.options.length ? frame : JSON.stringify({ ...msg, options })
}

/**
 * A browser on the far side of a relay can't reach this machine's preview
 * proxy, so the proxy's port and entry key (its secret) are no use to it and
 * don't leave the machine. Grantees never get preview frames at all
 * (checkServerFrame).
 */
function withoutPreviewEntry(frame: string): string {
  if (!frame.includes('"preview_state"')) return frame
  const msg = parseFrame(frame) as (LocalFrame & { preview?: unknown }) | null
  if (msg?.type !== 'preview_state' || typeof msg.preview !== 'object' || msg.preview === null) return frame
  const preview = msg.preview as Record<string, unknown>
  if (!('entry' in preview) && !('proxyPort' in preview) && !('publicOrigin' in preview)) return frame
  const rest = { ...preview }
  delete rest.entry
  delete rest.proxyPort
  delete rest.publicOrigin
  return JSON.stringify({ ...msg, preview: rest })
}

/** Server frames that carry diff content, review data or a file's bytes. */
const DIFF_FRAME_TYPES = new Set(['diff_result', 'review_comments', 'pr_status', 'change_summary', 'canvas_original_chunk'])

/**
 * Whether a frame from the browser may be forwarded to the local server, and
 * what it does to the channel's state.
 *
 * Grantees are confined to the sessions shared with them: they may only join
 * a granted session, and every action is checked against that session's
 * permissions.
 */
export function checkClientFrame(policy: ChannelPolicy, state: ChannelState, frame: string): PolicyDecision {
  const msg = parseFrame(frame)
  if (!msg || typeof msg.type !== 'string') {
    return { allowed: false, reason: 'Unparsable frame' }
  }

  // Track the joined session for both roles; the owner path needs it for audit.
  if (msg.type === 'join_session') {
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : null
    if (policy.role === 'grantee' && (!sessionId || !Object.hasOwn(policy.grants, sessionId))) {
      return { allowed: false, reason: 'That session has not been shared with you' }
    }
    state.sessionId = sessionId
    return ALLOW
  }
  if (msg.type === 'leave_session') {
    state.sessionId = null
    return ALLOW
  }

  if (policy.role === 'owner') return ALLOW

  switch (msg.type) {
    case 'ping':
    case 'resize':
      return ALLOW

    case 'get_diff':
      return requirePermission(policy, state, 'view_diff', 'Viewing diffs is not granted')

    // Review comments: reading is part of viewing the diff; drafting and
    // sending feed the agent, so they need the same right as a prompt.
    case 'review_comments_get':
      return requirePermission(policy, state, 'view_diff', 'Viewing review comments is not granted')
    case 'review_comment_add':
    case 'review_comment_update':
    case 'review_comment_delete':
    case 'review_feedback_send':
      return requirePermission(policy, state, 'send_prompt', 'Writing review feedback is not granted')

    // Status of this session's own pull request — part of reviewing its
    // changes, not a general GitHub proxy.
    case 'get_pr_status':
      return requirePermission(policy, state, 'view_diff', 'Viewing pull request status is not granted')

    case 'get_change_summary':
      return requirePermission(policy, state, 'view_diff', 'Viewing changes is not granted')

    // Canvas: reading is part of viewing the session. Opening a repository
    // file reads code (view_diff) and adds it to the shared session
    // (send_prompt). Pinning and deleting fall through to owner-only.
    case 'canvas_list':
    case 'canvas_get':
      return requirePermission(policy, state, 'view', 'Viewing this session is not granted')
    // An original is a file from the owner's machine, kept as it is: gated
    // like files opened from the repository.
    case 'canvas_original_get': {
      const view = requirePermission(policy, state, 'view', 'Viewing this session is not granted')
      return view.allowed ? requirePermission(policy, state, 'view_diff', 'Downloading files is not granted') : view
    }

    // Older transcript of the joined session: the same right as the join's replay.
    case 'load_history':
      return requirePermission(policy, state, 'view', 'Viewing this session is not granted')
    case 'canvas_open_file': {
      const read = requirePermission(policy, state, 'view_diff', 'Viewing files is not granted')
      return read.allowed ? requirePermission(policy, state, 'send_prompt', 'Adding to this session is not granted') : read
    }
    // An MCP App calling a tool runs it on the owner's machine: owner-only
    // (mcp_app_call falls through), like the tools the agent runs.
    // Previews: the proxy is only reachable on the machine (or its network),
    // never through the relay. Starting, stopping and restarting run commands
    // and fall through to owner-only; a grantee may not even list them.
    // Snapshots (preview_snapshot) run a browser on the machine: owner-only too.

    case 'input':
      return requirePermission(policy, state, 'send_prompt', 'Sending prompts is not granted')

    case 'stop':
      return requirePermission(policy, state, 'stop_session', 'Stopping the session is not granted')

    case 'prompt_response': {
      // Only an answer to a prompt relayed on this channel, and still open,
      // can be judged: its tool decides the permission. Without that, the
      // local server would route the answer to whatever prompt happens to be
      // pending (possibly a shell command) or deliver it to the agent as a
      // plain message, neither of which this check could have classified.
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : null
      if (!requestId || !state.pendingPrompts.has(requestId)) {
        return { allowed: false, reason: 'That prompt is no longer waiting for an answer' }
      }
      // "Always allow" and pattern approvals save a standing rule in the
      // owner's project that outlives this share; a grantee answers once.
      const toolName = state.pendingPrompts.get(requestId)
      const decision = Array.isArray(msg.value) ? (msg.value as unknown[])[0] : msg.value
      if (typeof decision === 'string' && STANDING_APPROVAL_OPTIONS.has(decision)) {
        return { allowed: false, reason: 'Only the owner can save an always-allow rule; approve this once instead' }
      }
      if (toolName !== 'AskUserQuestion') {
        // An approval is one decision. Extra elements are free text the
        // local server may pass to the agent (a plan rejection's feedback),
        // which needs the right to send prompts, not just to approve.
        const value: unknown = msg.value
        const strings = typeof value === 'string' ||
          (Array.isArray(value) && value.length > 0 && value.every(v => typeof v === 'string'))
        if (!strings) return { allowed: false, reason: 'Answer this prompt with one of its choices' }
        if (Array.isArray(value) && value.length > 1) {
          const message = requirePermission(policy, state, 'send_prompt', 'Adding a message to this answer is not granted')
          if (!message.allowed) return message
        }
        // Approving a plan moves the session out of plan mode for good, a
        // permission-mode change that is the owner's; rejecting it is not.
        if (toolName === 'ExitPlanMode' && decision !== 'deny') {
          return { allowed: false, reason: 'Only the owner can approve a plan' }
        }
      }
      const needed = permissionForPrompt(toolName)
      const result = requirePermission(policy, state, needed, `Answering this prompt is not granted (${needed})`)
      // One answer per prompt: a replay cannot reach the local server, which
      // would otherwise treat an answer to a settled prompt as a message.
      if (result.allowed) state.pendingPrompts.delete(requestId)
      return result
    }

    // Everything else changes the session's shape or the machine's state:
    // creating sessions, switching models or providers, changing permission
    // mode, discarding changes, moving to a worktree. Owner-only.
    default:
      return { allowed: false, reason: `"${msg.type}" is owner-only` }
  }
}

function requirePermission(
  policy: ChannelPolicy,
  state: ChannelState,
  permission: SessionPermission,
  reason: string,
): PolicyDecision {
  if (!state.sessionId) {
    return { allowed: false, reason: 'Join a shared session first', permission }
  }
  if (!hasPermission(policy, state.sessionId, permission)) {
    return { allowed: false, reason, permission }
  }
  return ALLOW
}

interface LocalFrame {
  type?: string
  sessionId?: unknown
  requestId?: unknown
  toolName?: unknown
  promptType?: unknown
  value?: unknown
}

function parseFrame(text: string): LocalFrame | null {
  try {
    const parsed = JSON.parse(text) as LocalFrame
    return typeof parsed === 'object' && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

/** Review frames get their author from the channel, never from the browser. */
const REVIEW_FRAME_TYPES = new Set(['review_comments_get', 'review_comment_add', 'review_comment_update', 'review_comment_delete', 'review_feedback_send'])

/**
 * Stamp the channel's identity onto a review frame (replacing any claimed
 * identity); other frames pass through unchanged.
 */
export function stampReviewIdentity(policy: ChannelPolicy, data: string): string {
  let msg: unknown
  try {
    msg = JSON.parse(data)
  } catch {
    return data
  }
  if (!msg || typeof msg !== 'object' || !REVIEW_FRAME_TYPES.has(String((msg as { type?: unknown }).type))) return data
  return JSON.stringify({ ...msg, relayUser: policy.userId ?? 'unknown', relayRole: policy.role })
}
