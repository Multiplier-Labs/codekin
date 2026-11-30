/**
 * Agent Client Protocol (ACP) wire shapes and the pure mappings every ACP
 * harness shares (Grok Build, Gemini CLI). Agent-specific mappings live in
 * that agent's module (grok-acp.ts, gemini-acp.ts). Kept free of I/O so it
 * can be tested against captured fixtures.
 */

import type { PermissionMode, TaskItem } from './types.js'

// ---------------------------------------------------------------------------
// Wire types (subset — only what we consume)
// ---------------------------------------------------------------------------

/** A parsed JSON-RPC 2.0 message from an ACP agent's stdout. */
export interface AcpMessage {
  id?: number | string
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

/** The fields of a `tool_call` / `tool_call_update` / permission `toolCall` we read. */
export interface AcpToolCall {
  toolCallId?: string
  title?: string
  kind?: string
  status?: string
  rawInput?: Record<string, unknown>
  content?: unknown
  locations?: Array<{ path?: unknown; line?: unknown }>
  _meta?: Record<string, unknown>
}

export interface AcpPermissionOption {
  optionId: string
  name?: string
  kind: string
}

export interface NormalizedTool {
  /** Codekin tool name (Bash, Edit, Write, Read, Grep, …) — matches the approval registry. */
  name: string
  /** Input in the shape Codekin's approval and summary code expects. */
  input: Record<string, unknown>
}

export const str = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined

// ---------------------------------------------------------------------------
// Tool content
// ---------------------------------------------------------------------------

/** Concatenate the text blocks of an ACP tool `content` array. Diffs and other blocks are skipped. */
export function toolContentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const b = block as { type?: string; content?: { type?: string; text?: unknown } }
    if (b.type === 'content' && b.content?.type === 'text' && typeof b.content.text === 'string') {
      parts.push(b.content.text)
    }
  }
  return parts.join('')
}

/** Changed file paths from an ACP tool `content` array (diff blocks). */
export function toolContentPaths(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  return content
    .filter((b): b is { type: string; path: string } =>
      !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'diff' && typeof (b as { path?: unknown }).path === 'string')
    .map(b => b.path)
}

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

/**
 * Choose the ACP option that answers a permission request.
 *
 * Agents' `allow_always` options are broader than Codekin's per-pattern
 * “Always allow” (Grok: every bash command; Gemini: the command's root for
 * the rest of the session), so Codekin never selects them: `allow_always`
 * answers `allow_once` and Codekin's own approval registry remembers the
 * pattern.
 */
export function pickPermissionOption(
  options: AcpPermissionOption[],
  behavior: 'allow' | 'deny' | 'allow_always',
): string | null {
  const wantKind = behavior === 'deny' ? 'reject_once' : 'allow_once'
  const exact = options.find(o => o.kind === wantKind)
  if (exact) return exact.optionId
  if (behavior === 'deny') {
    // Never widen scope when allowing; a reject of any scope is still a reject.
    return options.find(o => o.kind.startsWith('reject'))?.optionId ?? null
  }
  return null
}

/** Whether a Codekin permission mode means "approve everything" in the agent. */
export function isYoloMode(mode: PermissionMode | undefined): boolean {
  return mode === 'bypassPermissions' || mode === 'dangerouslySkipPermissions'
}

// ---------------------------------------------------------------------------
// Turn results
// ---------------------------------------------------------------------------

/**
 * Map a `session/prompt` stop reason to Codekin's `result` event. `cancelled`
 * covers a user stop (and, for Grok, a denied tool) and is a normal end of
 * turn, not an error.
 */
export function resultForStopReason(stopReason: unknown, label: string): { text: string; isError: boolean } {
  switch (stopReason) {
    case 'end_turn':
    case 'cancelled':
      return { text: '', isError: false }
    case 'max_tokens':
      return { text: `${label} stopped: the response hit the output token limit.`, isError: true }
    case 'max_turn_requests':
      return { text: `${label} stopped: the turn hit its tool-call limit.`, isError: true }
    case 'refusal':
      return { text: `${label} declined to continue this request.`, isError: true }
    default:
      return { text: typeof stopReason === 'string' ? `${label} stopped: ${stopReason}` : '', isError: typeof stopReason === 'string' }
  }
}

// ---------------------------------------------------------------------------
// Plans and models
// ---------------------------------------------------------------------------

/** Map ACP `plan` entries to Codekin tasks. */
export function planEntriesToTasks(entries: unknown): TaskItem[] | null {
  if (!Array.isArray(entries)) return null
  const tasks: TaskItem[] = []
  entries.forEach((e, i) => {
    const entry = e as { content?: unknown; status?: unknown }
    if (typeof entry?.content !== 'string') return
    const status = entry.status === 'in_progress' ? 'in_progress' : entry.status === 'completed' ? 'completed' : 'pending'
    tasks.push({ id: String(i + 1), subject: entry.content, status })
  })
  return tasks
}

export interface AcpModelInfo {
  id: string
  name: string
  description: string
  isDefault: boolean
  contextTokens?: number
  /** Reasoning efforts the model accepts (`_meta.reasoningEfforts`); absent when it has none. */
  efforts?: { id: string; description?: string }[]
  /** Effort the model uses when none is set (`_meta.reasoningEffort`). */
  defaultEffort?: string
}

interface AcpModelMeta {
  totalContextTokens?: unknown
  supportsReasoningEffort?: unknown
  reasoningEffort?: unknown
  reasoningEfforts?: unknown
}

/** Effort levels from a model's `_meta`, or [] when it takes none. */
function effortsFromMeta(meta: AcpModelMeta | undefined): { id: string; description?: string }[] {
  if (!meta || meta.supportsReasoningEffort === false || !Array.isArray(meta.reasoningEfforts)) return []
  const efforts: { id: string; description?: string }[] = []
  for (const e of meta.reasoningEfforts as Array<{ id?: unknown; value?: unknown; description?: unknown } | null>) {
    const id = typeof e?.value === 'string' ? e.value : typeof e?.id === 'string' ? e.id : undefined
    if (!id) continue
    efforts.push({ id, ...(typeof e?.description === 'string' && e.description ? { description: e.description } : {}) })
  }
  return efforts
}

/**
 * Read the model list from an ACP `models` state object — the shape of the
 * `session/new` response's `models` (and Grok's `initialize`
 * `_meta.modelState`). Per-model `_meta` extras are Grok's; others omit them.
 */
export function modelsFromState(state: unknown): AcpModelInfo[] {
  const s = state as { currentModelId?: unknown; availableModels?: unknown } | null
  if (!s || !Array.isArray(s.availableModels)) return []
  const current = typeof s.currentModelId === 'string' ? s.currentModelId : undefined
  const models: AcpModelInfo[] = []
  for (const m of s.availableModels) {
    const model = m as { modelId?: unknown; name?: unknown; description?: unknown; _meta?: AcpModelMeta }
    if (typeof model?.modelId !== 'string') continue
    const efforts = effortsFromMeta(model._meta)
    const defaultEffort = model._meta?.reasoningEffort
    models.push({
      id: model.modelId,
      name: typeof model.name === 'string' ? model.name : model.modelId,
      description: typeof model.description === 'string' ? model.description : '',
      isDefault: model.modelId === current,
      ...(typeof model._meta?.totalContextTokens === 'number' ? { contextTokens: model._meta.totalContextTokens } : {}),
      ...(efforts.length > 0 ? { efforts } : {}),
      ...(efforts.length > 0 && typeof defaultEffort === 'string' && efforts.some(e => e.id === defaultEffort) ? { defaultEffort } : {}),
    })
  }
  return models
}

/** Short first-sentence summary of streamed reasoning (same rule as the Codex/OpenCode adapters). */
export function summarizeThought(text: string): string {
  const match = text.match(/^(.+?[.!?\n])/)
  return match && match[1].length <= 120
    ? match[1].replace(/\n/g, ' ').trim()
    : text.slice(0, 80).trim()
}
