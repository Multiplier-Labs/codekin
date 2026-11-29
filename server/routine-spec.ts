/**
 * Routine definitions: the validated, normalized shape every routine is
 * stored and frozen in (docs/ROUTINES-SPEC.md "Model").
 *
 * Validation is strict (unknown fields fail) so a typo in an API payload
 * never silently drops a step or a tool rule.
 */

import { isValidCron, isValidTimeZone } from './cron.js'

export type RoutineHarness = 'claude' | 'codex' | 'opencode'
export type RoutineCatchUp = 'collapse' | 'skip'

export interface RoutineStepSpec {
  /** Stable within the routine (`main`, `follow-up`, …). */
  id: string
  prompt: string
  /** Delay from the previous step's completion, e.g. `24h`, `90m`, `2d`. Absent on the first step. */
  after?: string
  /** Local wall-clock time (`HH:MM`) the delay rounds up to, in the routine's effective zone. */
  at?: string
}

export interface RoutineSpec {
  name: string
  enabled: boolean
  schedule: {
    /** 5-field cron, evaluated on the effective zone's wall clock. */
    cron: string
    /** IANA zone, or null to follow the user's timezone setting. */
    timezone: string | null
  }
  catchUp: RoutineCatchUp
  /** A due fire or step later than this (after downtime) is skipped, not run late. */
  maxLateMinutes: number
  harness: RoutineHarness
  model?: string
  steps: RoutineStepSpec[]
  toolPolicy: { allow: string[] }
  stepTimeoutMinutes: number
}

export class RoutineValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RoutineValidationError'
  }
}

const HARNESSES: readonly RoutineHarness[] = ['claude', 'codex', 'opencode']
const STEP_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
const AT_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const DURATION_RE = /^(\d+)\s*(m|h|d)$/
/** Tool names or patterns: `Read`, `Bash(gh pr:*)`, `mcp__notes__get_record`, `mcp__notes__*`. */
const TOOL_PATTERN_RE = /^[A-Za-z0-9_-]+(\*|\([^()]{1,200}\))?$/

export const MAX_STEPS = 5
export const MAX_PROMPT_CHARS = 20_000
export const MAX_TOOL_PATTERNS = 100
const MAX_DELAY_MS = 14 * 86_400_000

/** Parse `90m` / `24h` / `2d` into milliseconds; null when malformed or out of range. */
export function parseDelay(value: string): number | null {
  const m = DURATION_RE.exec(value.trim())
  if (!m) return null
  const n = Number(m[1])
  const ms = n * (m[2] === 'm' ? 60_000 : m[2] === 'h' ? 3_600_000 : 86_400_000)
  return ms >= 60_000 && ms <= MAX_DELAY_MS ? ms : null
}

/** Parse `HH:MM` into hours and minutes. */
export function parseAt(value: string): { hour: number; minute: number } | null {
  const m = AT_RE.exec(value)
  return m ? { hour: Number(m[1]), minute: Number(m[2]) } : null
}

function fail(message: string): never {
  throw new RoutineValidationError(message)
}

function rejectUnknown(obj: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const unknown = Object.keys(obj).filter(k => !allowed.includes(k))
  if (unknown.length) fail(`Unknown field${unknown.length > 1 ? 's' : ''} in ${where}: ${unknown.join(', ')}`)
}

function asObject(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${where} must be an object`)
  return value as Record<string, unknown>
}

function optionalString(obj: Record<string, unknown>, key: string, where: string): string | undefined {
  const v = obj[key]
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string') fail(`${where}.${key} must be a string`)
  return v
}

function intInRange(value: unknown, fallback: number, min: number, max: number, where: string): number {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    fail(`${where} must be an integer between ${min} and ${max}`)
  }
  return value
}

const TOP_FIELDS = ['name', 'enabled', 'schedule', 'catchUp', 'maxLateMinutes', 'harness', 'model', 'steps', 'toolPolicy', 'stepTimeoutMinutes'] as const

/**
 * Validate and normalize a routine definition. Defaults: enabled, follow the
 * user's timezone, collapse missed fires, 12 h lateness limit, Claude Code,
 * 30-minute steps, no extra tools.
 */
export function parseRoutineSpec(input: unknown): RoutineSpec {
  const obj = asObject(input, 'routine')
  rejectUnknown(obj, TOP_FIELDS, 'routine')

  const name = typeof obj.name === 'string' ? obj.name.trim() : ''
  if (!name) fail('name is required')
  if (name.length > 100) fail('name must be at most 100 characters')

  if (obj.enabled !== undefined && typeof obj.enabled !== 'boolean') fail('enabled must be a boolean')

  const schedule = asObject(obj.schedule, 'schedule')
  rejectUnknown(schedule, ['cron', 'timezone'], 'schedule')
  const cron = typeof schedule.cron === 'string' ? schedule.cron.trim().replace(/\s+/g, ' ') : ''
  if (!isValidCron(cron)) fail('schedule.cron must be a valid 5-field cron expression (minute hour day month weekday, numeric)')
  const tz = schedule.timezone
  if (tz !== undefined && tz !== null && !isValidTimeZone(tz)) fail('schedule.timezone must be an IANA time zone such as "Europe/Berlin", or null to follow your timezone')

  const catchUp = obj.catchUp ?? 'collapse'
  if (catchUp !== 'collapse' && catchUp !== 'skip') fail('catchUp must be "collapse" or "skip"')

  const harness = obj.harness ?? 'claude'
  if (!HARNESSES.includes(harness as RoutineHarness)) fail(`harness must be one of ${HARNESSES.join(', ')}`)
  const model = optionalString(obj, 'model', 'routine')
  if (model !== undefined && (model.length > 100 || !/^[A-Za-z0-9._:/[\]-]+$/.test(model))) fail('model is not a valid model id')

  if (!Array.isArray(obj.steps) || obj.steps.length === 0) fail('steps must be a non-empty array')
  if (obj.steps.length > MAX_STEPS) fail(`a routine has at most ${MAX_STEPS} steps`)
  const seen = new Set<string>()
  const steps = obj.steps.map((raw, i): RoutineStepSpec => {
    const where = `steps[${i}]`
    const s = asObject(raw, where)
    rejectUnknown(s, ['id', 'prompt', 'after', 'at'], where)
    const id = optionalString(s, 'id', where) ?? (i === 0 ? 'main' : `step-${i + 1}`)
    if (!STEP_ID_RE.test(id)) fail(`${where}.id must be lowercase letters, digits and dashes`)
    if (seen.has(id)) fail(`duplicate step id "${id}"`)
    seen.add(id)
    const prompt = typeof s.prompt === 'string' ? s.prompt.trim() : ''
    if (!prompt) fail(`${where}.prompt is required`)
    if (prompt.length > MAX_PROMPT_CHARS) fail(`${where}.prompt must be at most ${MAX_PROMPT_CHARS} characters`)
    const after = optionalString(s, 'after', where)
    const at = optionalString(s, 'at', where)
    if (i === 0) {
      if (after !== undefined || at !== undefined) fail('the first step runs on the schedule: it takes no "after" or "at"')
    } else {
      if (after === undefined) fail(`${where}.after is required (a delay such as "24h", "90m" or "2d")`)
      if (parseDelay(after) === null) fail(`${where}.after must be a delay such as "24h", "90m" or "2d" (1 minute to 14 days)`)
      if (at !== undefined && !parseAt(at)) fail(`${where}.at must be a time "HH:MM"`)
    }
    return { id, prompt, ...(after !== undefined ? { after } : {}), ...(at !== undefined ? { at } : {}) }
  })

  const policy = obj.toolPolicy === undefined ? { allow: [] } : asObject(obj.toolPolicy, 'toolPolicy')
  rejectUnknown(policy, ['allow'], 'toolPolicy')
  const allowRaw = policy.allow ?? []
  if (!Array.isArray(allowRaw)) fail('toolPolicy.allow must be an array of tool names or patterns')
  if (allowRaw.length > MAX_TOOL_PATTERNS) fail(`toolPolicy.allow takes at most ${MAX_TOOL_PATTERNS} patterns`)
  const allow = [...new Set(allowRaw.map((p, i) => {
    if (typeof p !== 'string' || !TOOL_PATTERN_RE.test(p.trim())) fail(`toolPolicy.allow[${i}] is not a tool name or pattern`)
    const pattern = p.trim()
    // A bare "*" or an over-broad prefix would approve everything.
    if (pattern.endsWith('*') && !/^mcp__[A-Za-z0-9_-]+__\*$/.test(pattern) && !/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+\*$/.test(pattern)) {
      fail(`toolPolicy.allow[${i}]: wildcards are only allowed on MCP tools, as "mcp__<server>__*" or "mcp__<server>__<prefix>*"`)
    }
    return pattern
  }))]

  return {
    name,
    enabled: obj.enabled !== false,
    schedule: { cron, timezone: tz ?? null },
    catchUp: catchUp as RoutineCatchUp,
    maxLateMinutes: intInRange(obj.maxLateMinutes, 12 * 60, 1, 7 * 24 * 60, 'maxLateMinutes'),
    harness: harness as RoutineHarness,
    ...(model !== undefined ? { model } : {}),
    steps,
    toolPolicy: { allow },
    stepTimeoutMinutes: intInRange(obj.stepTimeoutMinutes, 30, 1, 24 * 60, 'stepTimeoutMinutes'),
  }
}

/** Merge a partial update into a stored spec, then validate the result as a whole. */
export function patchRoutineSpec(current: RoutineSpec, patch: unknown): RoutineSpec {
  const p = asObject(patch, 'patch')
  rejectUnknown(p, TOP_FIELDS, 'patch')
  const merged: Record<string, unknown> = { ...current, ...p }
  if (p.schedule !== undefined) merged.schedule = { ...current.schedule, ...asObject(p.schedule, 'schedule') }
  return parseRoutineSpec(merged)
}
