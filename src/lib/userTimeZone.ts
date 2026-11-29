/**
 * The user's timezone (docs/ROUTINES-SPEC.md "Timezone"). Routines follow it
 * unless they pin their own zone; the browser fills it in once.
 */

import { putTimeZone } from './ccApi'

/** This browser's IANA zone, or null when the runtime does not say. */
export function browserTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null
  } catch {
    return null
  }
}

/** Store this browser's zone as the user's timezone when none is stored yet. Never rejects. */
export async function syncBrowserTimeZone(token: string): Promise<void> {
  const zone = browserTimeZone()
  if (!zone || !token) return
  try {
    await putTimeZone(token, zone, true)
  } catch {
    // Not critical: the server falls back to its own zone until one is set.
  }
}
