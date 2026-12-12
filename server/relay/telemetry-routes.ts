/**
 * `POST /api/telemetry/errors`: browser errors from the hosted app, forwarded
 * to the error-reporting service by the relay (docs/RELAY-HARDENING.md §2).
 *
 * Going through the relay keeps the page's CSP at `connect-src 'self'`, keeps
 * the visitor's IP away from the reporting service, and puts the relay's
 * scrubbing between the browser and the outside. Only an exception type, a
 * short message and stack frames are accepted; anything else in the body is
 * ignored. Without a reporter the body is read and dropped.
 *
 * `POST /api/telemetry/events`: interface events from the hosted app, for
 * product analytics (docs/ANALYTICS.md). Same route for the same reasons,
 * with two differences: it needs a signed-in session, because every event
 * belongs to the session's user, and it forwards only names and property
 * values from the closed list in analytics-events.ts.
 */

import { scrubText, scrubErrorMessage } from './error-scrub.js'
import express, { Router } from 'express'
import type Database from 'better-sqlite3'
import type { ErrorReporter, ReportFrame } from './error-reporting.js'
import { MAX_BROWSER_MESSAGE, cleanFilename } from './error-reporting.js'
import { analyticsEnabled, trackUiEvent } from './analytics.js'
import { MAX_UI_EVENTS_PER_REQUEST, UI_EVENTS_PATH, checkUiEvent } from './analytics-events.js'
import type { CheckedUiEvent } from './analytics-events.js'
import { RateLimiter } from './rate-limit.js'
import type { RelayConfig } from './relay-config.js'
import { createRequireActiveUser, sessionSurface } from './relay-auth-routes.js'

export const TELEMETRY_ERRORS_PATH = '/api/telemetry/errors'
export const MAX_TELEMETRY_BYTES = 16 * 1024

export const TELEMETRY_EVENTS_PATH = UI_EVENTS_PATH
/** A full request of events is about 2 KB. */
export const MAX_TELEMETRY_EVENTS_BYTES = 8 * 1024
/** Requests per user: the page sends one every few seconds at most. */
export const TELEMETRY_EVENTS_LIMIT = { ratePerSecond: 1, burst: 30 }
/** The page queues an event for a few seconds; a time further back than this, or ahead of ours, is replaced by ours. */
const MAX_EVENT_AGE_MS = 10 * 60_000

export function createTelemetryRouter(publicUrl: string, reporter: ErrorReporter | null): Router {
  const expectedOrigin = new URL(publicUrl).origin
  const router = Router()

  router.post(TELEMETRY_ERRORS_PATH, express.json({ limit: MAX_TELEMETRY_BYTES }), (req, res) => {
    // Only the app itself reports: a page elsewhere, or a script outside a
    // browser, can't fill the error tracker in our name. Browsers send
    // Origin on every POST, same-origin ones included.
    const origin = req.get('origin')
    const fetchSite = req.get('sec-fetch-site')
    if (origin !== expectedOrigin || (fetchSite !== undefined && fetchSite !== 'same-origin')) {
      res.status(403).end()
      return
    }
    const report = parseBrowserReport(req.body)
    if (!report) {
      res.status(400).end()
      return
    }
    reporter?.capture({ ...report, tags: { source: 'browser' } })
    res.status(204).end()
  })

  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Express identifies error handlers by arity
  router.use(TELEMETRY_ERRORS_PATH, (err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(typeof err.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 400).end()
  })

  return router
}

/** Accept `{ type, message, frames }` with bounded, well-typed fields; anything else is dropped. */
export function parseBrowserReport(body: unknown): { type: string; message: string; frames: ReportFrame[] } | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const b = body as Record<string, unknown>
  if (typeof b.type !== 'string' || typeof b.message !== 'string') return null
  const frames: ReportFrame[] = []
  if (Array.isArray(b.frames)) {
    for (const f of b.frames.slice(0, 50)) {
      if (!f || typeof f !== 'object') continue
      const frame = f as Record<string, unknown>
      if (typeof frame.filename !== 'string') continue
      frames.push({
        filename: cleanFilename(frame.filename),
        ...(typeof frame.function === 'string' ? { function: scrubText(frame.function).slice(0, 200) } : {}),
        ...(Number.isInteger(frame.lineno) ? { lineno: frame.lineno as number } : {}),
        ...(Number.isInteger(frame.colno) ? { colno: frame.colno as number } : {}),
      })
    }
  }
  return {
    type: scrubText(b.type).slice(0, 100),
    message: scrubErrorMessage(b.type, b.message).slice(0, MAX_BROWSER_MESSAGE),
    frames,
  }
}

/**
 * The events route. Mounted after the session middleware (and the origin
 * guard, which makes it same-origin only); the caller mounts
 * `express.json({ limit: MAX_TELEMETRY_EVENTS_BYTES })` on the path ahead of
 * the relay's general body parser so the small limit applies.
 */
export function createTelemetryEventsRouter(db: Database.Database, config: Pick<RelayConfig, 'ownerGithubId'>): Router {
  const router = Router()
  const requireActiveUser = createRequireActiveUser(db, config)
  const limiter = new RateLimiter(TELEMETRY_EVENTS_LIMIT)

  router.post(TELEMETRY_EVENTS_PATH, requireActiveUser, (req, res) => {
    // The person is the session's, whatever the body says.
    const userId = req.session.user?.id
    // Analytics off: the page doesn't post here; anything that does is dropped unread.
    if (!userId || !analyticsEnabled()) {
      res.status(204).end()
      return
    }
    if (!limiter.tryConsume(userId)) {
      res.status(429).end()
      return
    }
    const events = parseUiEvents(req.body)
    if (!events) {
      res.status(400).end()
      return
    }
    const surface = sessionSurface(req)
    for (const { event, at } of events) trackUiEvent(event, userId, surface, at)
    res.status(204).end()
  })

  return router
}

/**
 * Accept `{ events: [{ name, properties?, ts? }] }`: null when the body isn't
 * that, otherwise the events that are on the list, each with only its listed
 * properties. Unknown names, unknown keys and values that don't fit are
 * dropped without an error, so an older page keeps working.
 */
export function parseUiEvents(body: unknown, now = Date.now()): Array<{ event: CheckedUiEvent; at: Date }> | null {
  const list = body && typeof body === 'object' ? (body as { events?: unknown }).events : null
  if (!Array.isArray(list)) return null
  const events: Array<{ event: CheckedUiEvent; at: Date }> = []
  for (const item of list.slice(0, MAX_UI_EVENTS_PER_REQUEST)) {
    if (!item || typeof item !== 'object') continue
    const { name, properties, ts } = item as Record<string, unknown>
    const event = checkUiEvent(name, properties)
    if (!event) continue
    const plausible = typeof ts === 'number' && ts <= now && now - ts <= MAX_EVENT_AGE_MS
    events.push({ event, at: new Date(plausible ? ts : now) })
  }
  return events
}
