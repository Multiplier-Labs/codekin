/**
 * The user's timezone: one IANA zone per Codekin server, stored in the
 * settings table (docs/ROUTINES-SPEC.md "Timezone"). Routines that do not
 * pin a zone follow it. The first authenticated client fills it in from its
 * browser when it is unset; after that only an explicit change moves it.
 */

import { isValidTimeZone, serverTimeZone } from './cron.js'

export const USER_TIMEZONE_KEY = 'user_timezone'

/** The settings surface this needs (SessionArchive in production). */
export interface SettingsStore {
  getSetting(key: string, fallback: string): string
  setSetting(key: string, value: string): void
}

export interface UserTimeZoneState {
  /** The stored zone, or null when it has not been set yet. */
  timeZone: string | null
  /** What routines use right now: the stored zone, else the server's. */
  effective: string
  serverTimeZone: string
}

export function readUserTimeZone(settings: SettingsStore): string | null {
  const stored = settings.getSetting(USER_TIMEZONE_KEY, '')
  return isValidTimeZone(stored) ? stored : null
}

export function userTimeZoneState(settings: SettingsStore): UserTimeZoneState {
  const timeZone = readUserTimeZone(settings)
  const server = serverTimeZone()
  return { timeZone, effective: timeZone ?? server, serverTimeZone: server }
}

/**
 * Store a zone. With `onlyIfUnset`, an existing value wins (browser
 * auto-detect). Returns whether the stored value changed.
 */
export function writeUserTimeZone(settings: SettingsStore, timeZone: string, opts: { onlyIfUnset?: boolean } = {}): boolean {
  if (!isValidTimeZone(timeZone)) throw new Error('Not an IANA time zone')
  const current = readUserTimeZone(settings)
  if (opts.onlyIfUnset && current) return false
  if (current === timeZone) return false
  settings.setSetting(USER_TIMEZONE_KEY, timeZone)
  return true
}
