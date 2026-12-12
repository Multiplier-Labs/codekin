/**
 * Where the hosted app's interface events go: to its own relay
 * (`POST /api/telemetry/events`), which checks them against the closed list
 * and forwards them if analytics is configured there (docs/ANALYTICS.md).
 *
 * The page never contacts the analytics service, so the CSP stays at
 * `connect-src 'self'`. Nothing is installed, and nothing is sent, unless
 * the relay reported `analytics: true` for a signed-in user.
 */

import { MAX_UI_EVENTS_PER_REQUEST, UI_EVENTS_PATH } from '../../server/relay/analytics-events'
import type { PropValue, UiEventName } from '../../server/relay/analytics-events'
import { setAnalyticsSink } from '../lib/analytics'

/** How long an event waits for others before the batch is sent. */
export const FLUSH_DELAY_MS = 3000

interface QueuedEvent {
  name: UiEventName
  properties: Record<string, PropValue>
  ts: number
}

let uninstall: (() => void) | null = null

/**
 * Start or stop sending, to follow the relay's answer for the signed-in user.
 * Stopping (signed out, or analytics not configured) discards what is queued.
 */
export function setAnalyticsEnabled(enabled: boolean, post: (events: QueuedEvent[]) => void = postEvents): void {
  if (!enabled) {
    uninstall?.()
    uninstall = null
    return
  }
  if (uninstall) return

  let queue: QueuedEvent[] = []
  let timer: ReturnType<typeof setTimeout> | null = null

  const flush = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    while (queue.length > 0) post(queue.splice(0, MAX_UI_EVENTS_PER_REQUEST))
  }
  // A hidden page may never run a timer again: send now.
  const onHidden = () => { if (document.visibilityState === 'hidden') flush() }

  setAnalyticsSink((name, properties) => {
    queue.push({ name, properties, ts: Date.now() })
    if (queue.length >= MAX_UI_EVENTS_PER_REQUEST) flush()
    else timer ??= setTimeout(flush, FLUSH_DELAY_MS)
  })
  document.addEventListener('visibilitychange', onHidden)
  window.addEventListener('pagehide', flush)

  uninstall = () => {
    setAnalyticsSink(null)
    document.removeEventListener('visibilitychange', onHidden)
    window.removeEventListener('pagehide', flush)
    if (timer !== null) clearTimeout(timer)
    queue = []
  }
}

function postEvents(events: QueuedEvent[]): void {
  try {
    void fetch(UI_EVENTS_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      // Lets a batch sent as the page is hidden or closed still leave.
      keepalive: true,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events }),
    }).then(response => {
      // The session ended under the page: stop until the next sign-in turns this on again.
      if (response.status === 401) setAnalyticsEnabled(false)
    }).catch(() => {
      // A lost batch is lost: analytics never retries into the user's way.
    })
  } catch {
    // No fetch, or a body that can't be sent: same.
  }
}
