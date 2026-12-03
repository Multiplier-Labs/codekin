/**
 * Gemini CLI's ACP dialect: pure mappings from its wire shapes to Codekin's
 * tool names, permission modes, usage and errors. Kept free of I/O so it can
 * be tested against captured fixtures.
 *
 * Shapes verified against gemini-cli 0.71.1 (`gemini --acp`); see
 * docs/GEMINI-CLI-INTEGRATION.md. The ones that shape this module:
 * - Tool calls carry no `rawInput`. The native tool name is the
 *   `toolCallId` prefix (`run_shell_command__run_shell_command_<ts>_<n>`),
 *   the shell command is the `title`, edits carry a `diff` content block, and
 *   paths arrive in `locations`.
 * - MCP permission requests name the server and tool in
 *   `_meta["gemini-cli"].mcp`.
 * - A mode change is announced as an ordinary `agent_message_chunk` with the
 *   text `[MODE_UPDATE] <mode>`, and stream retries as a chunk flagged
 *   `_meta.retry`; neither belongs in the transcript.
 */

import type { PermissionMode, SessionUsage } from './types.js'
import { type AcpToolCall, type NormalizedTool, isYoloMode, str, summarizeThought } from './acp-wire.js'

/** Gemini's session mode ids (`session/new` → `modes.availableModes`). */
export type GeminiModeId = 'default' | 'autoEdit' | 'plan' | 'yolo'

/** The Gemini session mode for a Codekin permission mode. */
export function geminiModeIdFor(mode: PermissionMode | undefined): GeminiModeId {
  if (isYoloMode(mode)) return 'yolo'
  if (mode === 'acceptEdits') return 'autoEdit'
  if (mode === 'plan') return 'plan'
  return 'default'
}

const NATIVE_NAME = /^[A-Za-z0-9_.-]+$/

/** The native tool name from a `toolCallId` (`<name>__<name>_<ts>_<n>`), if it has that form. */
export function geminiToolName(call: AcpToolCall): string | undefined {
  const id = call.toolCallId
  if (!id) return undefined
  const sep = id.indexOf('__')
  if (sep <= 0) return undefined
  const name = id.slice(0, sep)
  return NATIVE_NAME.test(name) ? name : undefined
}

function mcpMeta(call: AcpToolCall): { server?: string; tool?: string } {
  const meta = call._meta?.['gemini-cli'] as { mcp?: { server_name?: unknown; tool_name?: unknown } } | undefined
  return { server: str(meta?.mcp?.server_name), tool: str(meta?.mcp?.tool_name) }
}

interface DiffBlock { path?: string; oldText?: string; kind?: string }

function firstDiff(content: unknown): DiffBlock | undefined {
  if (!Array.isArray(content)) return undefined
  for (const block of content) {
    const b = block as { type?: unknown; path?: unknown; oldText?: unknown; _meta?: { kind?: unknown } } | null
    if (b?.type !== 'diff') continue
    return { path: str(b.path), oldText: str(b.oldText), kind: str(b._meta?.kind) }
  }
  return undefined
}

function firstLocation(call: AcpToolCall): string | undefined {
  for (const loc of call.locations ?? []) {
    const path = str(loc.path)
    if (path) return path
  }
  return undefined
}

/** `'hello'` → `hello` (Gemini quotes search patterns in titles). */
function unquote(text: string): string {
  const m = text.match(/^'(.*)'$/s)
  return m ? m[1] : text
}

/**
 * Map a Gemini tool call to a Codekin tool name and input.
 *
 * Fields are only set when present, because the core merges a later
 * `tool_call_update` over the first call's input: a denied tool's update has
 * no title, and must not blank the command shown so far.
 */
export function normalizeGeminiTool(call: AcpToolCall): NormalizedTool {
  const native = geminiToolName(call)
  const title = str(call.title)
  const kind = call.kind

  const mcp = mcpMeta(call)
  if (mcp.server && mcp.tool) return { name: `mcp__${mcp.server}__${mcp.tool}`, input: {} }

  if (kind === 'execute' || native === 'run_shell_command') {
    return { name: 'Bash', input: title ? { command: title } : {} }
  }
  if (kind === 'edit' || native === 'write_file' || native === 'replace') {
    const diff = firstDiff(call.content)
    const filePath = diff?.path ?? firstLocation(call)
    const isNew = diff ? diff.kind === 'add' || diff.oldText === '' : native === 'write_file'
    return { name: isNew ? 'Write' : 'Edit', input: filePath ? { file_path: filePath } : {} }
  }
  if (kind === 'read' || native === 'read_file' || native === 'read_many_files') {
    const filePath = firstLocation(call)
    return { name: 'Read', input: filePath ? { file_path: filePath } : {} }
  }
  if (native === 'glob') {
    return { name: 'Glob', input: title ? { pattern: unquote(title) } : {} }
  }
  if (kind === 'search' || native === 'grep_search') {
    return { name: 'Grep', input: title ? { pattern: unquote(title) } : {} }
  }
  if (native === 'google_web_search') {
    return { name: 'WebSearch', input: title ? { query: unquote(title) } : {} }
  }
  if (kind === 'fetch' || native === 'web_fetch') {
    return { name: 'WebFetch', input: title ? { prompt: title } : {} }
  }
  // Other Gemini tools (save_memory, write_todos, …) and MCP tools seen
  // before their permission request keep Gemini's own name.
  return { name: native ?? title ?? 'tool', input: title && native ? { description: title } : {} }
}

/** Updates that are Gemini bookkeeping rather than transcript content. */
export function isGeminiNoise(update: Record<string, unknown>): boolean {
  if (update.sessionUpdate !== 'agent_message_chunk') return false
  if ((update._meta as { retry?: unknown } | undefined)?.retry === true) return true
  const text = (update.content as { text?: unknown } | undefined)?.text
  return typeof text === 'string' && /^\[MODE_UPDATE\] \S+$/.test(text.trim())
}

/** Per-turn usage from a `session/prompt` result (`usage.inputTokens` / `outputTokens`). */
export function usageFromGeminiResult(result: unknown): SessionUsage | null {
  const usage = (result as { usage?: Record<string, unknown> } | null)?.usage
  if (!usage || typeof usage.inputTokens !== 'number' || typeof usage.outputTokens !== 'number') return null
  return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }
}

/**
 * Status line for streamed reasoning. Gemini's thoughts open with a bold
 * subject (`**Planning the change**\n…`) — use it when there is one.
 */
export function summarizeGeminiThought(text: string): string {
  const subject = text.match(/^\s*\*\*([^*\n]+)\*\*/)
  if (subject) return subject[1].trim()
  return summarizeThought(text.replace(/^[\s*]+/, ''))
}

/** The innermost `message` of Gemini's nested API error JSON. */
function innermostMessage(text: string): string {
  let current = text
  for (let i = 0; i < 4; i++) {
    const start = current.indexOf('{')
    if (start < 0) break
    let parsed: unknown
    try { parsed = JSON.parse(current.slice(start)) } catch { break }
    const err = (parsed as { error?: { message?: unknown } } | null)?.error
    const next = typeof err?.message === 'string' ? err.message : undefined
    if (!next || next === current) break
    current = next
  }
  return current.trim()
}

/** Make Gemini's API errors readable; points auth failures at the fix. */
export function describeGeminiError(message: string): string {
  if (/API_KEY_INVALID|API key not valid/i.test(message)) {
    return 'Gemini rejected the API key (GEMINI_API_KEY). Set a valid key, or sign in with Google by running `gemini` once on the host.'
  }
  if (/RESOURCE_EXHAUSTED|"code":\s*429|\b429\b/.test(message)) {
    return `Gemini quota or rate limit reached: ${innermostMessage(message)}`
  }
  return innermostMessage(message)
}

/** Whether a Gemini error means it has no usable credentials. */
export function isGeminiAuthError(message: string): boolean {
  return /authenticat|unauthori[sz]ed|API key is missing|API_KEY_INVALID|API key not valid|not.*(logged|signed).*in/i.test(message)
}
