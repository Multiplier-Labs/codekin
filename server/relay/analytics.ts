/**
 * Optional product analytics for the hosted web app (docs/ANALYTICS.md).
 *
 * Off unless RELAY_ANALYTICS_URL and RELAY_ANALYTICS_KEY are both set. Events
 * go to a Trailmeter instance (`POST /api/v1/batch` with a server key), with
 * no SDK: every event is built here from a name on the closed list in
 * analytics-events.ts, the relay's own user id and properties that are fixed
 * words, booleans or small integers. Nothing about a request (IP, user agent,
 * headers, body) can ride along.
 *
 * Delivery stays off the request path: track() queues and returns, a failed
 * batch is retried with the same event ids, and an outage costs events, never
 * requests.
 */

import { randomUUID } from 'crypto'
import type { RelayConfig } from './relay-config.js'
import type { CheckedUiEvent, EventName, PropValue, RelayFactName, RelayFactProps, Surface } from './analytics-events.js'

/** Events held in memory, queued or in a batch being sent; past this, new ones are dropped. */
export const MAX_PENDING_EVENTS = 1000
export const BATCH_SIZE = 50
export const FLUSH_INTERVAL_MS = 5000
const SEND_TIMEOUT_MS = 5000
const MAX_RETRIES = 3
/** Short enough to finish before a process manager stops waiting for the exit. */
const CLOSE_DEADLINE_MS = 1000

interface WireEvent {
  id: string
  name: EventName
  timestamp: string
  distinct_id?: string
  properties: Record<string, PropValue>
}

export interface AnalyticsOptions {
  /** `app_version` on every event. */
  appVersion: string
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch
  log?: (line: string) => void
  /** Wait before retry n (0-based); tests shorten it. */
  retryDelayMs?: (attempt: number) => number
}

export class Analytics {
  private readonly endpoint: string
  private readonly fetchImpl: typeof fetch
  private readonly log: (line: string) => void
  private readonly retryDelayMs: (attempt: number) => number
  private queue: WireEvent[] = []
  private pending = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private sending: Promise<void> = Promise.resolve()
  private warned = false
  /** Events dropped because MAX_PENDING_EVENTS were already waiting. */
  dropped = 0

  constructor(baseUrl: string, private readonly key: string, private readonly opts: AnalyticsOptions) {
    this.endpoint = `${baseUrl}/api/v1/batch`
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.log = opts.log ?? (line => { console.warn(line) })
    this.retryDelayMs = opts.retryDelayMs ?? (attempt => 1000 * 4 ** attempt)
  }

  /**
   * Queue an event and return. `distinctId` is the relay's user id, or null
   * for an event that belongs to no one. Never throws.
   */
  track(name: EventName, distinctId: string | null, properties: Record<string, PropValue> = {}, at = new Date()): void {
    try {
      if (this.pending >= MAX_PENDING_EVENTS) {
        this.dropped += 1
        return
      }
      this.queue.push({
        id: randomUUID(),
        name,
        timestamp: at.toISOString(),
        ...(distinctId ? { distinct_id: distinctId } : {}),
        properties: { surface: 'web', app_version: this.opts.appVersion, ...properties },
      })
      this.pending += 1
      if (this.queue.length >= BATCH_SIZE) void this.flush()
      // Unref'd: a queued event never keeps the process alive. close() sends it at shutdown.
      else this.timer ??= setTimeout(() => { void this.flush() }, FLUSH_INTERVAL_MS).unref()
    } catch {
      // Analytics never changes what the relay does.
    }
  }

  /** Send what is queued, after any batch already on its way. Resolves when it has been delivered or given up on. */
  flush(): Promise<void> {
    clearTimeout(this.timer)
    this.timer = undefined
    const batch = this.queue
    this.queue = []
    if (batch.length > 0) {
      this.sending = this.sending
        .then(() => this.post(batch))
        .catch(() => {})
        .then(() => { this.pending -= batch.length })
    }
    return this.sending
  }

  /** For the shutdown handler: resolves once the queue is sent, or after one second. */
  close(): Promise<void> {
    return new Promise<void>(done => {
      // Not unref'd, unlike the other timers: the caller is waiting on this one.
      const deadline = setTimeout(done, CLOSE_DEADLINE_MS)
      void this.flush().then(() => {
        clearTimeout(deadline)
        done()
      })
    })
  }

  /** Deliver one batch. A retry sends the same events with the same ids, so the receiver stores each once. */
  private async post(events: WireEvent[]): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      let status = 0
      try {
        const response = await this.fetchImpl(this.endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.key}`, 'content-type': 'application/json' },
          body: JSON.stringify({ sent_at: new Date().toISOString(), events }),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        })
        void response.body?.cancel().catch(() => {})
        if (response.ok) {
          this.warned = false
          return
        }
        status = response.status
      } catch {
        // Network error or timeout: retried below.
      }
      const transient = status === 0 || status === 429 || status >= 500
      if (!transient || attempt >= MAX_RETRIES) {
        this.warn(transient ? 'not delivered' : `refused (HTTP ${status})`)
        return
      }
      await new Promise<void>(done => { setTimeout(done, this.retryDelayMs(attempt)).unref() })
    }
  }

  /** One line per outage, not per batch. Never the key, the endpoint or the response body. */
  private warn(what: string): void {
    if (this.warned) return
    this.warned = true
    this.log(`[relay] analytics events ${what}; staying quiet until a batch is accepted`)
  }
}

/** A sender for the configured instance, or null unless both the URL and the key are set. */
export function createAnalytics(
  config: Pick<RelayConfig, 'analyticsUrl' | 'analyticsKey'>,
  opts: AnalyticsOptions,
): Analytics | null {
  if (!config.analyticsUrl || !config.analyticsKey) return null
  return new Analytics(config.analyticsUrl, config.analyticsKey, opts)
}

// The relay has one sender, installed at boot. Call sites reach it through
// track() rather than having it threaded through every router; without one
// (no configuration, and every test that doesn't install its own) track()
// does nothing.
let installed: Pick<Analytics, 'track'> | null = null

export function installAnalytics(sender: Pick<Analytics, 'track'> | null): void {
  installed = sender
}

export function analyticsEnabled(): boolean {
  return installed !== null
}

/**
 * Record a relay fact, after it has happened. Returns at once and never
 * throws. `surface` defaults to `web`.
 */
export function track<N extends RelayFactName>(
  name: N,
  distinctId: string | null,
  properties: RelayFactProps<N> & { surface?: Surface },
): void {
  installed?.track(name, distinctId, properties)
}

/** Forward a UI event that passed checkUiEvent(), for the session's own user. */
export function trackUiEvent(event: CheckedUiEvent, distinctId: string, surface: Surface, at: Date): void {
  installed?.track(event.name, distinctId, { ...event.properties, surface }, at)
}
