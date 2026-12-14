// @vitest-environment jsdom
/** Tests for the hosted app's analytics sink: off unless the relay turns it on, batched, same-origin, never in the way. */
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { MAX_UI_EVENTS_PER_REQUEST, checkUiEvent } from '../../server/relay/analytics-events'
import { track } from '../lib/analytics'
import { FLUSH_DELAY_MS, setAnalyticsEnabled } from './analytics'
import { useHostedAuth } from './useHostedAuth'

function setVisibility(state: 'hidden' | 'visible') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('the hosted analytics sink', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => {
    setAnalyticsEnabled(false)
    setVisibility('visible')
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('sends nothing while analytics is off', () => {
    const post = vi.fn()
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    setAnalyticsEnabled(false, post)
    track('screen_viewed', { route: '/' })
    vi.runAllTimers()
    setVisibility('hidden')
    expect(post).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('batches events and sends them after a short delay', () => {
    const post = vi.fn()
    setAnalyticsEnabled(true, post)
    track('screen_viewed', { route: '/s/:id' })
    track('prompt_sent', { agent: 'codex', first_message: false, has_attachments: false, queued: false })
    expect(post).not.toHaveBeenCalled()

    vi.advanceTimersByTime(FLUSH_DELAY_MS)
    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0][0]).toEqual([
      { name: 'screen_viewed', properties: { route: '/s/:id' }, ts: expect.any(Number) as number },
      { name: 'prompt_sent', properties: { agent: 'codex', first_message: false, has_attachments: false, queued: false }, ts: expect.any(Number) as number },
    ])
    vi.advanceTimersByTime(FLUSH_DELAY_MS * 2)
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('sends a full batch at once, never more than the relay reads per request', () => {
    const post = vi.fn()
    setAnalyticsEnabled(true, post)
    for (let i = 0; i < MAX_UI_EVENTS_PER_REQUEST + 2; i++) track('module_used', {})
    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0][0]).toHaveLength(MAX_UI_EVENTS_PER_REQUEST)
    vi.advanceTimersByTime(FLUSH_DELAY_MS)
    expect(post.mock.calls[1][0]).toHaveLength(2)
  })

  it('sends what is queued when the page is hidden or closed', () => {
    const post = vi.fn()
    setAnalyticsEnabled(true, post)
    track('module_used', {})
    setVisibility('hidden')
    expect(post).toHaveBeenCalledTimes(1)

    track('module_used', {})
    window.dispatchEvent(new Event('pagehide'))
    expect(post).toHaveBeenCalledTimes(2)
  })

  it('discards the queue and stops when turned off (signed out)', () => {
    const post = vi.fn()
    setAnalyticsEnabled(true, post)
    track('module_used', {})
    setAnalyticsEnabled(false)
    track('module_used', {})
    vi.runAllTimers()
    window.dispatchEvent(new Event('pagehide'))
    expect(post).not.toHaveBeenCalled()
  })

  it('posts to its own relay only, in the shape the relay accepts, and survives a failure', async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new Error('offline'))
    vi.stubGlobal('fetch', fetchSpy)
    setAnalyticsEnabled(true)
    track('changes_discarded', { target: 'file' })
    await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS)

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/telemetry/events')
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', keepalive: true })
    const body = JSON.parse(init.body as string) as { events: Array<{ name: string; properties: unknown; ts: number }> }
    expect(Object.keys(body)).toEqual(['events'])
    expect(checkUiEvent(body.events[0].name, body.events[0].properties)).toEqual({ name: 'changes_discarded', properties: { target: 'file' } })

    fetchSpy.mockImplementation(() => { throw new Error('fetch is broken') })
    track('module_used', {})
    expect(() => { vi.advanceTimersByTime(FLUSH_DELAY_MS) }).not.toThrow()
  })
})

describe('the hosted analytics sink and an ended session', () => {
  afterEach(() => {
    setAnalyticsEnabled(false)
    vi.unstubAllGlobals()
  })

  it('stops sending once the relay answers 401', async () => {
    const fetchSpy = vi.fn(() => Promise.resolve(new Response(null, { status: 401 })))
    vi.stubGlobal('fetch', fetchSpy)
    setAnalyticsEnabled(true)
    track('module_used', {})
    window.dispatchEvent(new Event('pagehide'))
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    await Promise.resolve()

    track('module_used', {})
    window.dispatchEvent(new Event('pagehide'))
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
})

/** The sink follows `GET /api/me`: on for a signed-in user of a relay with analytics configured, otherwise off. */
describe('useHostedAuth and analytics', () => {
  let fetchSpy: ReturnType<typeof vi.fn>
  let me: unknown

  beforeEach(() => {
    fetchSpy = vi.fn((url: string) => Promise.resolve(
      url === '/api/me' ? new Response(JSON.stringify(me)) : new Response(null, { status: 204 }),
    ))
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => {
    setAnalyticsEnabled(false)
    vi.unstubAllGlobals()
  })

  const USER = { id: 'u1', login: 'teammate', displayName: null, avatarUrl: null, status: 'active' }
  const eventPosts = () => fetchSpy.mock.calls.filter(call => call[0] === '/api/telemetry/events')

  async function mountAuth() {
    const result = { current: undefined as unknown as ReturnType<typeof useHostedAuth> }
    function Probe() { result.current = useHostedAuth(); return null }
    const root = createRoot(document.createElement('div'))
    await act(async () => { root.render(createElement(Probe)) })
    return result
  }

  it('sends events once the relay reports analytics for the signed-in user, and stops at sign-out', async () => {
    me = { user: USER, authLevel: 'full', analytics: true }
    const auth = await mountAuth()
    track('module_used', {})
    window.dispatchEvent(new Event('pagehide'))
    expect(eventPosts()).toHaveLength(1)

    await act(async () => { await auth.current.logout() })
    track('module_used', {})
    window.dispatchEvent(new Event('pagehide'))
    expect(eventPosts()).toHaveLength(1)
  })

  it.each([
    ['the relay has no analytics configured', { user: USER, authLevel: 'full' }],
    ['nobody is signed in', { user: null }],
    ['nobody is signed in, whatever else the answer says', { user: null, analytics: true }],
  ])('sends nothing when %s', async (_why, answer) => {
    me = answer
    await mountAuth()
    track('module_used', {})
    track('screen_viewed', { route: '/' })
    window.dispatchEvent(new Event('pagehide'))
    expect(eventPosts()).toHaveLength(0)
  })
})
