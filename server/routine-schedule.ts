/**
 * When routines fire: the effective timezone, the next scheduled fire and a
 * follow-up step's due time (docs/ROUTINES-SPEC.md "Timezone").
 */

import { instantOfWallClock, nextCronMatchInZone, serverTimeZone, wallClockIn } from './cron.js'
import { parseAt, parseDelay, type RoutineSpec, type RoutineStepSpec } from './routine-spec.js'

/** The routine's pinned zone, else the user's timezone, else the server's. */
export function effectiveTimeZone(spec: RoutineSpec, userTimeZone: string | null): string {
  return spec.schedule.timezone ?? userTimeZone ?? serverTimeZone()
}

/** The next scheduled fire strictly after `after`, or null if the expression never matches. */
export function nextFireAt(spec: RoutineSpec, after: Date, timeZone: string): Date | null {
  return nextCronMatchInZone(spec.schedule.cron, after, timeZone)
}

/**
 * When a follow-up step is due: `after` (elapsed time) from the previous
 * step's completion, rounded up to the next `at` wall-clock time in the
 * zone when one is set.
 */
export function stepDueAt(step: RoutineStepSpec, previousDoneAt: Date, timeZone: string): Date {
  const delay = step.after ? parseDelay(step.after) ?? 0 : 0
  const earliest = new Date(previousDoneAt.getTime() + delay)
  const at = step.at ? parseAt(step.at) : null
  if (!at) return earliest
  const wall = wallClockIn(earliest, timeZone)
  for (let dayOffset = 0; dayOffset < 3; dayOffset++) {
    const day = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + dayOffset))
    const candidate = instantOfWallClock({
      year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate(), hour: at.hour, minute: at.minute,
    }, timeZone)
    if (candidate.getTime() >= earliest.getTime()) return candidate
  }
  return earliest
}

/** An instant as ISO 8601 with the zone's own offset, e.g. `2026-12-07T09:00:00+01:00`. */
export function isoInZone(date: Date, timeZone: string): string {
  const w = wallClockIn(date, timeZone)
  const offsetMin = Math.round((Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute) - Math.floor(date.getTime() / 60_000) * 60_000) / 60_000)
  const pad = (n: number, len = 2) => String(Math.abs(n)).padStart(len, '0')
  const sign = offsetMin >= 0 ? '+' : '-'
  const seconds = date.getUTCSeconds()
  return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}:${pad(seconds)}${sign}${pad(Math.floor(Math.abs(offsetMin) / 60))}:${pad(Math.abs(offsetMin) % 60)}`
}
