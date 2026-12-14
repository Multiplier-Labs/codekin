/** Tests for the analytics sender: off without configuration, batching, retries that keep event ids, bounded memory, shutdown. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'fs'
import { Analytics, BATCH_SIZE, FLUSH_INTERVAL_MS, MAX_PENDING_EVENTS, analyticsEnabled, createAnalytics, installAnalytics, track } from './analytics.js'
import { RELAY_FACTS, UI_EVENTS, checkUiEvent } from './analytics-events.js'
import { VALID_PERMISSION_MODES, VALID_PROVIDERS } from '../types.js'
import { WORKSPACE_ROLES } from './workspaces.js'

const BASE = 'https://analytics.example.com'
/** Shaped like a server key: a prefix, then a secret with `-` and `_` in it. */
const KEY = 'tms_a1b2c3-Zx9_Qw8-SYNTHETIC_ONLY'

interface SentBatch {
  sent_at: string
  events: Array<{ id: string; name: string; timestamp: string; distinct_id?: string; properties: Record<string, unknown> }>
}

function batchOf(fetchImpl: ReturnType<typeof vi.fn>, call = 0): SentBatch {
  return JSON.parse((fetchImpl.mock.calls[call][1] as { body: string }).body) as SentBatch
}

function sender(fetchImpl: ReturnType<typeof vi.fn>, log = vi.fn()) {
  const analytics = new Analytics(BASE, KEY, {
    appVersion: '0.14.5', fetchImpl: fetchImpl as unknown as typeof fetch, log, retryDelayMs: () => 0,
  })
  return { analytics, log }
}

const ok = () => new Response(null, { status: 202 })
const status = (code: number) => new Response('{"error":"nope"}', { status: code })

describe('createAnalytics', () => {
  it('is off unless both the URL and the key are set', () => {
    const opts = { appVersion: '1' }
    expect(createAnalytics({}, opts)).toBeNull()
    expect(createAnalytics({ analyticsUrl: BASE }, opts)).toBeNull()
    expect(createAnalytics({ analyticsKey: KEY }, opts)).toBeNull()
    expect(createAnalytics({ analyticsUrl: BASE, analyticsKey: KEY }, opts)).toBeInstanceOf(Analytics)
  })
})

describe('track() with no sender installed', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('makes no request and logs nothing', () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(analyticsEnabled()).toBe(false)
    track('user_logged_in', 'user-1', { method: 'github' })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('goes to the installed sender, and stops when it is removed', () => {
    const fake = { track: vi.fn() }
    installAnalytics(fake)
    expect(analyticsEnabled()).toBe(true)
    track('machine_removed', 'user-1', { by: 'owner', surface: 'desktop' })
    expect(fake.track).toHaveBeenCalledWith('machine_removed', 'user-1', { by: 'owner', surface: 'desktop' })
    installAnalytics(null)
    track('workspace_created', 'user-1', {})
    expect(fake.track).toHaveBeenCalledTimes(1)
  })
})

describe('Analytics', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('sends a batch after the flush interval, with surface and app_version on every event', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok())
    const { analytics } = sender(fetchImpl)
    analytics.track('user_signed_up', 'user-1', { invited: true })
    analytics.track('pairing_started', null, { flow: 'device_code', surface: 'cli' })
    expect(fetchImpl).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as [string, { method: string; headers: Record<string, string> }]
    expect(url).toBe(`${BASE}/api/v1/batch`)
    expect(init.method).toBe('POST')
    expect(init.headers.authorization).toBe(`Bearer ${KEY}`)
    const batch = batchOf(fetchImpl)
    expect(Number.isNaN(Date.parse(batch.sent_at))).toBe(false)
    expect(batch.events).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string, name: 'user_signed_up', timestamp: expect.any(String) as string,
        distinct_id: 'user-1', properties: { surface: 'web', app_version: '0.14.5', invited: true },
      },
      {
        id: expect.any(String) as string, name: 'pairing_started', timestamp: expect.any(String) as string,
        properties: { surface: 'cli', app_version: '0.14.5', flow: 'device_code' },
      },
    ])
    expect(batch.events[0].id).not.toBe(batch.events[1].id)
  })

  it('sends at once when a batch is full', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok())
    const { analytics } = sender(fetchImpl)
    for (let i = 0; i < BATCH_SIZE + 1; i++) analytics.track('workspace_created', 'user-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(batchOf(fetchImpl).events).toHaveLength(BATCH_SIZE)
    await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS)
    expect(batchOf(fetchImpl, 1).events).toHaveLength(1)
  })

  it.each([503, 429])('retries the same events with the same ids after a %i', async code => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(status(code)).mockResolvedValueOnce(ok())
    const { analytics, log } = sender(fetchImpl)
    analytics.track('user_logged_in', 'user-1', { method: 'passkey' })
    analytics.track('user_logged_out', 'user-1', { scope: 'all' })
    void analytics.flush()
    await vi.runAllTimersAsync()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(batchOf(fetchImpl, 1).events).toEqual(batchOf(fetchImpl, 0).events)
    expect(log).not.toHaveBeenCalled()
  })

  it('retries a network error, then gives the batch up after three retries with one warning', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error(`connect ECONNREFUSED ${BASE} ${KEY}`))
    const { analytics, log } = sender(fetchImpl)
    analytics.track('workspace_created', 'user-1')
    void analytics.flush()
    await vi.runAllTimersAsync()
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    expect(new Set(fetchImpl.mock.calls.map((_, i) => batchOf(fetchImpl, i).events[0].id)).size).toBe(1)
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0][0])).not.toContain(KEY)
  })

  it('drops a refused batch without retrying, and warns once without the key or the endpoint', async () => {
    const fetchImpl = vi.fn().mockImplementation(() => Promise.resolve(status(400)))
    const { analytics, log } = sender(fetchImpl)
    analytics.track('workspace_created', 'user-1')
    await analytics.flush()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledTimes(1)
    const line = String(log.mock.calls[0][0])
    expect(line).toContain('400')
    expect(line).not.toContain(KEY)
    expect(line).not.toContain('analytics.example.com')
    expect(line).not.toContain('nope')

    // A second refusal is not logged again; a delivery re-arms the warning.
    analytics.track('workspace_created', 'user-1')
    await analytics.flush()
    expect(log).toHaveBeenCalledTimes(1)
    fetchImpl.mockResolvedValueOnce(ok())
    analytics.track('workspace_created', 'user-1')
    await analytics.flush()
    analytics.track('workspace_created', 'user-1')
    await analytics.flush()
    expect(log).toHaveBeenCalledTimes(2)
  })

  it('never throws into the caller', async () => {
    const fetchImpl = vi.fn(() => { throw new Error('fetch is broken') })
    const { analytics } = sender(fetchImpl)
    expect(() => { analytics.track('workspace_created', 'user-1', {}, new Date(NaN)) }).not.toThrow()
    expect(() => { analytics.track('workspace_created', 'user-1') }).not.toThrow()
    const flushed = analytics.flush()
    await vi.runAllTimersAsync()
    await expect(flushed).resolves.toBeUndefined()
  })

  it('holds at most MAX_PENDING_EVENTS, counting batches still being sent, and counts what it drops', async () => {
    let release: (r: Response) => void = () => {}
    const fetchImpl = vi.fn().mockImplementation(() => new Promise<Response>(resolve => { release = resolve }))
    const { analytics } = sender(fetchImpl)
    for (let i = 0; i < MAX_PENDING_EVENTS + 7; i++) analytics.track('workspace_created', 'user-1')
    expect(analytics.dropped).toBe(7)
    // The first batch is on the wire and still counts: nothing more is taken.
    analytics.track('workspace_created', 'user-1')
    expect(analytics.dropped).toBe(8)

    fetchImpl.mockResolvedValue(ok())
    release(ok())
    await vi.runAllTimersAsync()
    await analytics.flush()
    analytics.track('workspace_created', 'user-1')
    expect(analytics.dropped).toBe(8)
  })

  it('close() sends what is queued', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok())
    const { analytics } = sender(fetchImpl)
    analytics.track('pairing_completed', 'user-1', { surface: 'cli' })
    await analytics.close()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(batchOf(fetchImpl).events[0].name).toBe('pairing_completed')
  })

  it('close() gives up after one second when the batch cannot be delivered', async () => {
    const fetchImpl = vi.fn().mockImplementation(() => new Promise<Response>(() => {}))
    const { analytics } = sender(fetchImpl)
    analytics.track('workspace_created', 'user-1')
    let closed = false
    void analytics.close().then(() => { closed = true })
    await vi.advanceTimersByTimeAsync(999)
    expect(closed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(closed).toBe(true)
  })
})

/** docs/ANALYTICS.md is the tracking plan: every event in the code is in its table, and nothing else is. */
describe('the tracking plan', () => {
  it('lists exactly the events the code can send', () => {
    const doc = readFileSync(new URL('../../docs/ANALYTICS.md', import.meta.url), 'utf-8')
    const documented = [...doc.matchAll(/^\| `([a-z_]+)` \| (relay|page) \|/gm)].map(m => `${m[2]}:${m[1]}`).sort()
    const inCode = [
      ...Object.keys(RELAY_FACTS).map(name => `relay:${name}`),
      ...Object.keys(UI_EVENTS).map(name => `page:${name}`),
    ].sort()
    expect(documented).toEqual(inCode)
  })
})

/** The list repeats a few of the app's own vocabularies; a word added there must be added here to be accepted. */
describe('the event list', () => {
  it('uses the app\'s words for agents, permission modes and workspace roles', () => {
    expect([...UI_EVENTS.session_created.agent].sort()).toEqual([...VALID_PROVIDERS].sort())
    expect([...UI_EVENTS.permission_mode_changed.mode].sort()).toEqual([...VALID_PERMISSION_MODES].sort())
    expect([...RELAY_FACTS.invitation_accepted.role].sort()).toEqual([...WORKSPACE_ROLES].sort())
  })

  it('names events object_action, and keeps the relay\'s facts out of the page\'s reach', () => {
    const facts = Object.keys(RELAY_FACTS)
    const ui = Object.keys(UI_EVENTS)
    for (const name of [...facts, ...ui]) expect(name).toMatch(/^[a-z]+(_[a-z]+)+$/)
    expect(facts.filter(name => ui.includes(name))).toEqual([])
    for (const name of facts) expect(checkUiEvent(name, {})).toBeNull()
  })

  it('accepts only listed values: no property can hold free text', () => {
    expect(checkUiEvent('canvas_item_opened', { kind: 'chart', title: 'Q3 revenue' })).toEqual({ name: 'canvas_item_opened', properties: { kind: 'chart' } })
    expect(checkUiEvent('canvas_item_opened', { kind: 'Q3 revenue' })).toEqual({ name: 'canvas_item_opened', properties: {} })
    expect(checkUiEvent('prompt_sent', { agent: 'private label', first_message: 1, has_attachments: 'true', queued: 1 })).toEqual({ name: 'prompt_sent', properties: {} })
    expect(checkUiEvent('toString', {})).toBeNull()
    expect(checkUiEvent(['prompt_sent'], {})).toBeNull()
  })
})
