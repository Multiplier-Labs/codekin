/**
 * Grok Build's ACP dialect: the parts of its wire shapes that differ from
 * plain ACP (tool metadata under `_meta["x.ai/tool"]`, always-approve via
 * `_meta.yoloMode`, usage under `_meta.usage`). Shared ACP mappings live in
 * acp-wire.ts and are re-exported here for existing callers.
 *
 * Shapes verified against grok 1.0.44 (`grok agent --no-leader stdio`); see
 * docs/GROK-BUILD-INTEGRATION-SPEC.md § Spike results.
 */

import type { PermissionMode, SessionUsage } from './types.js'
import {
  type AcpModelInfo,
  type AcpToolCall,
  type NormalizedTool,
  isYoloMode,
  resultForStopReason as acpResultForStopReason,
  str,
} from './acp-wire.js'

export {
  type AcpMessage,
  type AcpPermissionOption,
  type AcpToolCall,
  type NormalizedTool,
  isYoloMode,
  modelsFromState,
  pickPermissionOption,
  planEntriesToTasks,
  summarizeThought,
  toolContentPaths,
  toolContentText,
} from './acp-wire.js'

export type GrokModelInfo = AcpModelInfo

/** Grok's per-tool metadata, carried on `tool_call` and permission requests. */
interface GrokToolMeta {
  name?: string
  kind?: string
  label?: string
  read_only?: boolean
}

function grokToolMeta(call: AcpToolCall): GrokToolMeta {
  const meta = call._meta?.['x.ai/tool']
  return meta && typeof meta === 'object' ? meta as GrokToolMeta : {}
}

/**
 * Map a Grok tool call to a Codekin tool name and input.
 *
 * The first `tool_call` carries only the raw tool name (`title`) and
 * `_meta["x.ai/tool"]`; later updates and permission requests carry the ACP
 * `kind` and a `rawInput.variant`. Any of them is enough to classify.
 */
export function normalizeGrokTool(call: AcpToolCall): NormalizedTool {
  const meta = grokToolMeta(call)
  const raw = call.rawInput ?? {}
  const variant = str(raw.variant)
  const kind = call.kind ?? meta.kind
  const grokName = meta.name ?? call.title ?? 'tool'

  const filePath = str(raw.file_path) ?? str(raw.target_file) ?? str(raw.path)

  if (variant === 'Bash' || kind === 'execute') {
    const input: Record<string, unknown> = { command: str(raw.command) ?? '' }
    if (str(raw.description)) input.description = raw.description
    return { name: 'Bash', input }
  }
  if (variant === 'Write' || kind === 'write' || grokName === 'write') {
    return { name: 'Write', input: filePath ? { file_path: filePath } : {} }
  }
  if (variant === 'SearchReplace' || kind === 'edit') {
    const input: Record<string, unknown> = filePath ? { file_path: filePath } : {}
    if (str(raw.old_string) !== undefined) input.old_string = raw.old_string
    if (str(raw.new_string) !== undefined) input.new_string = raw.new_string
    return { name: 'Edit', input }
  }
  if (variant === 'ReadFile' || kind === 'read') {
    return { name: 'Read', input: filePath ? { file_path: filePath } : {} }
  }
  if (kind === 'search') {
    const input: Record<string, unknown> = {}
    if (str(raw.pattern) ?? str(raw.query)) input.pattern = raw.pattern ?? raw.query
    if (filePath) input.path = filePath
    return { name: 'Grep', input }
  }
  if (kind === 'fetch') {
    return { name: 'WebFetch', input: str(raw.url) ? { url: raw.url } : {} }
  }
  // MCP and Grok-specific tools keep Grok's own name; pass the raw input
  // through (minus the variant tag) so the approval prompt can show it.
  const { variant: _variant, ...rest } = raw
  void _variant
  return { name: grokName, input: rest }
}

/** The `_meta` sent on `session/new` / `session/load` for a permission mode. */
export function sessionMetaForMode(mode: PermissionMode | undefined): Record<string, unknown> | undefined {
  return isYoloMode(mode) ? { yoloMode: true } : undefined
}

/** The Grok session mode id (`session/set_mode`) for a Codekin permission mode. */
export function grokModeIdFor(mode: PermissionMode | undefined): 'plan' | 'default' {
  return mode === 'plan' ? 'plan' : 'default'
}

/**
 * Map a `session/prompt` stop reason to Codekin's `result` event.
 * `cancelled` covers both a user stop and a denied tool — Grok ends the turn
 * when a permission is rejected — so it is reported as a normal (non-error)
 * end of turn.
 */
export function resultForStopReason(stopReason: unknown): { text: string; isError: boolean } {
  return acpResultForStopReason(stopReason, 'Grok')
}

/** 1 USD = 10^10 cost ticks in Grok's usage reports. */
const USD_TICKS = 1e10

/** Extract per-turn usage from a `session/prompt` result's `_meta.usage`, if present. */
export function usageFromPromptResult(result: unknown): SessionUsage | null {
  const usage = (result as { _meta?: { usage?: Record<string, unknown> } } | null)?._meta?.usage
  if (!usage || typeof usage.inputTokens !== 'number' || typeof usage.outputTokens !== 'number') return null
  const out: SessionUsage = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }
  if (typeof usage.costUsdTicks === 'number') out.costUsd = usage.costUsdTicks / USD_TICKS
  return out
}
