/**
 * Single cron implementation for the trigger engine.
 *
 * Standard 5-field cron (minute hour dom month dow). This module is the one
 * place cron expressions are parsed, matched, and validated — the engine's
 * scheduler, the route-level validation, and anything Joe schedules must all
 * agree on edge cases, so they all import from here.
 */

function parseCronField(field: string, min: number, max: number): number[] {
  const values: number[] = []
  for (const part of field.split(',')) {
    const stepMatch = part.match(/^(.+)\/(\d+)$/)
    const step = stepMatch ? parseInt(stepMatch[2], 10) : 1
    // Defensive guard — `step <= 0` would make the loops below never advance
    // (or run backwards), pinning the scheduler. Any caller that reaches this
    // branch with a zero/negative step has bypassed isValidCron, so refuse loudly.
    if (!Number.isFinite(step) || step <= 0) {
      throw new Error(`Invalid cron step value: ${stepMatch?.[2]} (must be > 0)`)
    }
    const range = stepMatch ? stepMatch[1] : part

    if (range === '*') {
      for (let i = min; i <= max; i += step) values.push(i)
    } else if (range.includes('-')) {
      const [start, end] = range.split('-').map(Number)
      for (let i = start; i <= end; i += step) values.push(i)
    } else {
      values.push(parseInt(range, 10))
    }
  }
  return values
}

export function cronMatchesDate(expression: string, date: Date): boolean {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) return false

  try {
    const [minF, hourF, domF, monF, dowF] = parts
    const minute = parseCronField(minF, 0, 59)
    const hour = parseCronField(hourF, 0, 23)
    const dom = parseCronField(domF, 1, 31)
    const month = parseCronField(monF, 1, 12)
    const dow = parseCronField(dowF, 0, 6)

    return (
      minute.includes(date.getMinutes()) &&
      hour.includes(date.getHours()) &&
      dom.includes(date.getDate()) &&
      month.includes(date.getMonth() + 1) &&
      dow.includes(date.getDay())
    )
  } catch {
    // Malformed expression (e.g. step 0). Treat as never-matching so a bad
    // legacy schedule cannot pin the scheduler in a tight loop.
    return false
  }
}

/** Compute the next matching minute for a cron expression after `after`. */
export function nextCronMatch(expression: string, after: Date): Date {
  // An invalid expression never matches — skip the year-long minute scan
  // (each step re-parses and throws), which would stall the scheduler.
  if (!isValidCron(expression)) return new Date(after.getTime() + 86400000)
  const d = new Date(after)
  d.setSeconds(0, 0)
  d.setMinutes(d.getMinutes() + 1)
  // Search up to 366 days ahead
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (cronMatchesDate(expression, d)) return d
    d.setMinutes(d.getMinutes() + 1)
  }
  // Fallback: 24h from now
  return new Date(after.getTime() + 86400000)
}

/** Validate a 5-field cron expression. Returns true if the format is valid. */
export function isValidCron(expr: string): boolean {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return false
  const ranges = [
    [0, 59],  // minute
    [0, 23],  // hour
    [1, 31],  // day of month
    [1, 12],  // month
    [0, 6],   // day of week
  ]
  return parts.every((part, i) => {
    const [min, max] = ranges[i]
    return part.split(',').every(segment => {
      const stepMatch = segment.match(/^(.+)\/(\d+)$/)
      if (stepMatch) {
        const step = parseInt(stepMatch[2], 10)
        if (isNaN(step) || step < 1) return false
      }
      const range = stepMatch ? stepMatch[1] : segment
      if (range === '*') return true
      if (range.includes('-')) {
        const [a, b] = range.split('-').map(Number)
        return !isNaN(a) && !isNaN(b) && a >= min && b <= max && a <= b
      }
      const n = parseInt(range, 10)
      return !isNaN(n) && n >= min && n <= max
    })
  })
}

// ---------------------------------------------------------------------------
// Time-zone-aware matching (routines, docs/ROUTINES-SPEC.md "Timezone")
//
// The functions above read the server's local clock. These evaluate an
// expression against the wall clock of an IANA time zone, with defined DST
// behaviour: a wall-clock time that does not exist (spring forward) fires at
// the first valid minute after it, and one that occurs twice (fall back)
// fires once, on its first occurrence.
// ---------------------------------------------------------------------------

/** Wall-clock fields of an instant in some zone (month 1-12, dow 0 = Sunday). */
export interface WallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
    })
    formatters.set(timeZone, f)
  }
  return f
}

/** True when `timeZone` is an IANA zone this runtime knows (e.g. "Europe/Berlin", "UTC"). */
export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== 'string' || !timeZone || timeZone.length > 64) return false
  try {
    formatterFor(timeZone)
    return true
  } catch {
    return false
  }
}

/** The zone the server process runs in. */
export function serverTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

/** The wall clock of `date` in `timeZone`. */
export function wallClockIn(date: Date, timeZone: string): WallClock {
  const parts: Record<string, number> = {}
  for (const p of formatterFor(timeZone).formatToParts(date)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value)
  }
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour % 24, minute: parts.minute }
}

/** A wall clock as a naive millisecond count (the wall clock read as if it were UTC). */
function wallMs(w: WallClock): number {
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute)
}

function wallFromMs(ms: number): WallClock {
  const d = new Date(ms)
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes() }
}

/** Offset of `timeZone` from UTC at `date`, in milliseconds (Berlin in winter: +3 600 000). */
function offsetMs(date: Date, timeZone: string): number {
  const minute = Math.floor(date.getTime() / 60_000) * 60_000
  return wallMs(wallClockIn(new Date(minute), timeZone)) - minute
}

interface ParsedCron { minute: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number> }

function parseCron(expression: string): ParsedCron | null {
  if (!isValidCron(expression)) return null
  const [minF, hourF, domF, monF, dowF] = expression.trim().split(/\s+/)
  try {
    return {
      minute: new Set(parseCronField(minF, 0, 59)),
      hour: new Set(parseCronField(hourF, 0, 23)),
      dom: new Set(parseCronField(domF, 1, 31)),
      month: new Set(parseCronField(monF, 1, 12)),
      dow: new Set(parseCronField(dowF, 0, 6)),
    }
  } catch {
    return null
  }
}

function matchesWall(c: ParsedCron, ms: number): boolean {
  const d = new Date(ms)
  return c.minute.has(d.getUTCMinutes()) && c.hour.has(d.getUTCHours()) && c.dom.has(d.getUTCDate()) &&
    c.month.has(d.getUTCMonth() + 1) && c.dow.has(d.getUTCDay())
}

/**
 * The instant a wall-clock minute in `timeZone` first happens. A minute that
 * occurs twice (fall back) resolves to its first occurrence; one that does
 * not exist (spring forward) resolves to the first instant after the gap.
 */
export function instantOfWallClock(wall: WallClock, timeZone: string): Date {
  const target = wallMs(wall)
  // Every offset in play near the target: before, at and after any transition.
  const offsets = new Set([-86_400_000, 0, 86_400_000].map(d => offsetMs(new Date(target + d), timeZone)))
  const valid = [...offsets]
    .map(off => target - off)
    .filter(t => wallMs(wallClockIn(new Date(t), timeZone)) === target)
    .sort((a, b) => a - b)
  if (valid.length > 0) return new Date(valid[0])
  // In a gap: binary-search the first minute whose wall clock is past the target.
  const candidates = [...offsets].map(off => target - off).sort((a, b) => a - b)
  let lo = candidates[0]
  let hi = candidates[candidates.length - 1]
  while (hi - lo > 60_000) {
    const mid = Math.floor((lo + hi) / 2 / 60_000) * 60_000
    if (wallMs(wallClockIn(new Date(mid), timeZone)) > target) hi = mid
    else lo = mid
  }
  return new Date(hi)
}

/** Whether `date`'s wall clock in `timeZone` matches the expression (DST-unaware; see nextCronMatchInZone). */
export function cronMatchesInZone(expression: string, date: Date, timeZone: string): boolean {
  const c = parseCron(expression)
  return c !== null && matchesWall(c, wallMs(wallClockIn(date, timeZone)))
}

/**
 * The next fire time strictly after `after` for an expression evaluated on
 * the wall clock of `timeZone`. Returns null for an invalid expression or one
 * that never matches within a year.
 */
export function nextCronMatchInZone(expression: string, after: Date, timeZone: string): Date | null {
  const c = parseCron(expression)
  if (!c) return null
  const afterMs = after.getTime()
  // Scan wall-clock minutes (cheap arithmetic); resolve only matches to instants.
  let w = wallMs(wallClockIn(after, timeZone)) + 60_000
  const end = w + 366 * 86_400_000
  while (w < end) {
    const d = new Date(w)
    if (!c.month.has(d.getUTCMonth() + 1) || !c.dom.has(d.getUTCDate()) || !c.dow.has(d.getUTCDay())) {
      w = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
      continue
    }
    if (!c.hour.has(d.getUTCHours())) {
      w = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours() + 1)
      continue
    }
    if (matchesWall(c, w)) {
      const t = instantOfWallClock(wallFromMs(w), timeZone)
      // A repeated minute already fired on its first occurrence counts as done.
      if (t.getTime() > afterMs) return t
    }
    w += 60_000
  }
  return null
}
