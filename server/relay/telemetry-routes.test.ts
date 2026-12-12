/** Tests for the browser error tunnel: same-origin only, bounded body, scrubbed before it leaves the relay. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import express from 'express'
import type { AddressInfo } from 'net'
import type { Server } from 'http'
import session from 'express-session'
import type Database from 'better-sqlite3'
import { ErrorReporter } from './error-reporting.js'
import {
  createTelemetryEventsRouter, createTelemetryRouter, parseBrowserReport, parseUiEvents,
  MAX_TELEMETRY_BYTES, MAX_TELEMETRY_EVENTS_BYTES, TELEMETRY_EVENTS_LIMIT, TELEMETRY_EVENTS_PATH,
} from './telemetry-routes.js'
import { Analytics, installAnalytics } from './analytics.js'
import { MAX_UI_EVENTS_PER_REQUEST } from './analytics-events.js'
import { openControlPlaneDb, upsertUserFromGithub } from './control-plane-db.js'
import { signInFully } from './__fixtures__/auth.js'

const ORIGIN = 'https://app.example.com'
const SECRET = 'q7Zr2bX9mK4vT1nL8pW3sYc6dF0hJ5gA'

describe('POST /api/telemetry/errors', () => {
  let server: Server
  let baseUrl: string
  let send: ReturnType<typeof vi.fn>

  async function start(withReporter: boolean) {
    send = vi.fn().mockResolvedValue(undefined)
    const reporter = withReporter
      ? new ErrorReporter(
        { envelopeUrl: 'https://errors.example.com/api/8/envelope/', publicKey: 'k' },
        { release: '0.10.6', environment: 'test', platform: 'javascript', maxMessage: 200, send },
      )
      : null
    const app = express()
    app.use(createTelemetryRouter(ORIGIN, reporter))
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(resolve => server.once('listening', () => { resolve() }))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => { resolve() }))
  })

  const post = (body: unknown, headers: Record<string, string> = { origin: ORIGIN }) =>
    fetch(`${baseUrl}/api/telemetry/errors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })

  describe('with a reporter', () => {
    beforeEach(async () => { await start(true) })

    it('forwards type, scrubbed message and frames, and nothing else from the body', async () => {
      const res = await post({
        type: 'TypeError',
        message: `x is undefined; token=${SECRET}`,
        frames: [{ filename: `${ORIGIN}/assets/index-abc.js?sid=${SECRET}`, function: 'render', lineno: 1, colno: 99 }],
        transcript: 'the agent printed the API key',
        cookie: 'codekin_relay_sid=abc',
      })
      expect(res.status).toBe(204)
      expect(send).toHaveBeenCalledTimes(1)
      const body = (send.mock.calls[0][1] as { body: string }).body
      expect(body).not.toContain(SECRET)
      expect(body).not.toContain('transcript')
      expect(body).not.toContain('the agent printed')
      expect(body).not.toContain('codekin_relay_sid')
      expect(body).not.toContain('127.0.0.1')
      const event = JSON.parse(body.trim().split('\n')[2]) as { platform: string; tags: Record<string, string>; exception: { values: Array<{ type: string; stacktrace: { frames: Array<{ filename: string }> } }> } }
      expect(event.platform).toBe('javascript')
      expect(event.tags).toEqual({ source: 'browser' })
      expect(event.exception.values[0].type).toBe('TypeError')
      expect(event.exception.values[0].stacktrace.frames[0].filename).toBe('/assets/index-abc.js')
    })

    it('redacts across every ingestion truncation boundary', async () => {
      await post({
        type: 'T '.repeat(45) + SECRET, message: 'm '.repeat(95) + SECRET,
        frames: [{ filename: `/assets/${SECRET}.js`, function: 'f '.repeat(95) + SECRET }],
      })
      expect((send.mock.calls[0][1] as { body: string }).body).not.toContain(SECRET.slice(0, 10))
    })

    it('refuses other origins and cross-site fetches', async () => {
      expect((await post({ type: 'E', message: 'm' }, { origin: 'https://evil.example' })).status).toBe(403)
      expect((await post({ type: 'E', message: 'm' }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
      // Outside a browser (no Origin at all): refused too.
      expect((await post({ type: 'E', message: 'm' }, {})).status).toBe(403)
      expect(send).not.toHaveBeenCalled()
    })

    it('rejects malformed and oversized bodies quietly', async () => {
      expect((await post({ message: 'no type' })).status).toBe(400)
      expect((await post('{oops')).status).toBe(400)
      expect((await post({ type: 'E', message: 'x'.repeat(MAX_TELEMETRY_BYTES) })).status).toBe(413)
      expect(send).not.toHaveBeenCalled()
    })
  })

  it('accepts and drops reports when no reporter is configured', async () => {
    await start(false)
    expect((await post({ type: 'Error', message: 'boom', frames: [] })).status).toBe(204)
  })
})

describe('parseBrowserReport', () => {
  it('bounds every field and ignores bad frames', () => {
    const report = parseBrowserReport({
      type: 'T '.repeat(150),
      message: 'm '.repeat(500),
      frames: [{ filename: 'a.js', lineno: 1.5 }, 'junk', { function: 'no file' }, ...Array.from({ length: 80 }, () => ({ filename: 'b.js' }))],
    })!
    expect(report.type).toHaveLength(100)
    expect(report.message).toHaveLength(200)
    expect(report.frames[0]).toEqual({ filename: 'a.js' })
    expect(report.frames.length).toBeLessThanOrEqual(50)
  })
})

describe('POST /api/telemetry/events', () => {
  let db: Database.Database
  let server: Server
  let baseUrl: string
  let userId: string
  let fetchImpl: ReturnType<typeof vi.fn>
  let analytics: Analytics

  /** `on` installs a sender, as the relay does at boot when analytics is configured. */
  async function start(on: boolean) {
    db = openControlPlaneDb(':memory:')
    userId = upsertUserFromGithub(
      db,
      { id: 2, login: 'teammate', name: null, email: 'teammate@example.com', avatarUrl: null },
      { ownerGithubId: 1, allowedGithubIds: [2] },
    ).id
    fetchImpl = vi.fn().mockImplementation(() => Promise.resolve(new Response(null, { status: 202 })))
    analytics = new Analytics('https://analytics.example.com', 'tms_test-key_1', {
      appVersion: '0.14.5', fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    installAnalytics(on ? analytics : null)

    const app = express()
    app.use(TELEMETRY_EVENTS_PATH, express.json({ limit: MAX_TELEMETRY_EVENTS_BYTES }))
    app.use(express.json())
    app.use(session({ secret: 's'.repeat(32), resave: false, saveUninitialized: false }))
    // Test hook: a signed-in session, in a browser or in the desktop app's window.
    app.use((req, _res, next) => {
      const as = req.headers['x-test-user']
      if (as === 'active' || as === 'desktop' || as === 'half') {
        req.session.user = { id: userId, login: 'teammate', displayName: null, avatarUrl: null, status: 'active' }
        if (as === 'half') req.session.authLevel = 'mfa_required'
        else signInFully(db, req.session, userId)
        if (as === 'desktop') req.session.client = 'desktop'
      }
      next()
    })
    app.use(createTelemetryEventsRouter(db, { ownerGithubId: 1 }))
    // Stands in for the relay's error handler (four arguments: Express goes by arity).
    app.use((err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(err.status ?? 500).end()
    })
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(resolve => server.once('listening', () => { resolve() }))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  afterEach(async () => {
    installAnalytics(null)
    await new Promise<void>(resolve => server.close(() => { resolve() }))
    db.close()
  })

  const post = (body: unknown, as: string | null = 'active') =>
    fetch(`${baseUrl}${TELEMETRY_EVENTS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(as ? { 'x-test-user': as } : {}) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })

  /** What the sender posted to the analytics instance, after a flush. */
  async function forwarded() {
    await analytics.flush()
    return fetchImpl.mock.calls.flatMap(call =>
      (JSON.parse((call[1] as { body: string }).body) as { events: Array<{ name: string; distinct_id?: string; timestamp: string; properties: Record<string, unknown> }> }).events)
  }

  describe('with analytics configured', () => {
    beforeEach(async () => { await start(true) })

    it('refuses a request with no session, and one that has not finished signing in', async () => {
      expect((await post({ events: [{ name: 'module_used' }] }, null)).status).toBe(401)
      expect((await post({ events: [{ name: 'module_used' }] }, 'half')).status).toBe(401)
      expect(await forwarded()).toEqual([])
    })

    it('forwards a listed event for the session user, with surface and version added', async () => {
      const res = await post({ events: [{ name: 'prompt_sent', properties: { has_attachments: true, queued: false } }] })
      expect(res.status).toBe(204)
      expect(await forwarded()).toEqual([{
        id: expect.any(String) as string,
        name: 'prompt_sent',
        timestamp: expect.any(String) as string,
        distinct_id: userId,
        properties: { surface: 'web', app_version: '0.14.5', has_attachments: true, queued: false },
      }])
    })

    it('takes the person from the session, never from the body', async () => {
      await post({
        distinct_id: 'someone-else',
        events: [{
          name: 'module_used', distinct_id: 'someone-else', user_id: 'someone-else',
          properties: { distinct_id: 'someone-else', surface: 'api', app_version: '9.9.9' },
        }],
      })
      const [event] = await forwarded()
      expect(event.distinct_id).toBe(userId)
      expect(event.properties).toEqual({ surface: 'web', app_version: '0.14.5' })
      expect(JSON.stringify(event)).not.toContain('someone-else')
    })

    it('drops unknown names, unknown properties and values that are not on the list', async () => {
      const res = await post({
        events: [
          { name: 'secret_event', properties: { anything: 'at all' } },
          { name: 'user_signed_up', properties: { invited: true } }, // a relay fact: not the page's to send
          { name: '__proto__' },
          { name: 'session_created', properties: { agent: 'my-own-agent', worktree: 'yes', repo: 'acme/payroll', prompt: 'fix the bug' } },
          { name: 'screen_viewed', properties: { route: '/s/3f2a9c1e-aaaa-bbbb-cccc-000000000000' } },
          { name: 'screen_viewed', properties: { route: '/settings/appearance' } },
          { name: 'review_comments_sent', properties: { comment_count: 3.5 } },
          { name: 'review_comments_sent', properties: { comment_count: 100000 } },
          { name: 'review_comments_sent', properties: { comment_count: 4 } },
          'not an event',
          null,
        ],
      })
      expect(res.status).toBe(204)
      const events = await forwarded()
      const base = { surface: 'web', app_version: '0.14.5' }
      expect(events.map(e => [e.name, e.properties])).toEqual([
        ['session_created', base],
        ['screen_viewed', base],
        ['screen_viewed', { ...base, route: '/settings/appearance' }],
        ['review_comments_sent', base],
        ['review_comments_sent', base],
        ['review_comments_sent', { ...base, comment_count: 4 }],
      ])
      const sent = JSON.stringify(events)
      for (const leaked of ['acme', 'fix the bug', 'my-own-agent', '3f2a9c1e', 'secret_event']) expect(sent).not.toContain(leaked)
    })

    it('marks events from the desktop app\'s window', async () => {
      await post({ events: [{ name: 'module_used' }] }, 'desktop')
      expect((await forwarded())[0].properties.surface).toBe('desktop')
    })

    it('reads a bounded number of events from a bounded body', async () => {
      const many = Array.from({ length: MAX_UI_EVENTS_PER_REQUEST + 5 }, () => ({ name: 'module_used' }))
      expect((await post({ events: many })).status).toBe(204)
      expect(await forwarded()).toHaveLength(MAX_UI_EVENTS_PER_REQUEST)

      const big = await post({ events: [{ name: 'module_used', properties: { pad: 'x'.repeat(MAX_TELEMETRY_EVENTS_BYTES) } }] })
      expect(big.status).toBe(413)
    })

    it('rejects a body that is not a list of events', async () => {
      expect((await post({ name: 'module_used' })).status).toBe(400)
      expect((await post({ events: 'module_used' })).status).toBe(400)
      expect(await forwarded()).toEqual([])
    })

    it('limits requests per user', async () => {
      const statuses: number[] = []
      for (let i = 0; i < TELEMETRY_EVENTS_LIMIT.burst + 3; i++) statuses.push((await post({ events: [] })).status)
      expect(statuses.slice(0, TELEMETRY_EVENTS_LIMIT.burst).every(s => s === 204)).toBe(true)
      expect(statuses.at(-1)).toBe(429)
    })
  })

  describe('with analytics off', () => {
    beforeEach(async () => { await start(false) })

    it('accepts and drops: nothing is forwarded', async () => {
      const res = await post({ events: [{ name: 'prompt_sent', properties: { has_attachments: false, queued: false } }] })
      expect(res.status).toBe(204)
      expect(await forwarded()).toEqual([])
      expect((await post({ events: [{ name: 'module_used' }] }, null)).status).toBe(401)
    })
  })
})

describe('parseUiEvents', () => {
  const NOW = Date.UTC(2026, 0, 15, 12, 0, 0)

  it('keeps a recent page time and replaces an implausible one with the relay\'s', () => {
    const events = parseUiEvents({
      events: [
        { name: 'module_used', ts: NOW - 4000 },
        { name: 'module_used', ts: NOW + 60_000 },
        { name: 'module_used', ts: NOW - 24 * 3600_000 },
        { name: 'module_used', ts: '2026-01-15T11:59:00Z' },
        { name: 'module_used' },
      ],
    }, NOW)
    expect(events?.map(e => e.at.getTime())).toEqual([NOW - 4000, NOW, NOW, NOW, NOW])
  })

  it('returns null for anything that is not `{ events: [...] }`', () => {
    for (const body of [null, undefined, 'x', 7, [], {}, { events: {} }]) expect(parseUiEvents(body, NOW)).toBeNull()
  })
})
