/** PreviewView in the hosted web app: no frame (the proxy is out of reach), so a snapshot is how the page is seen. */
// @vitest-environment jsdom
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { PreviewApi } from '../../hooks/useCanvas'
import type { CanvasItem, PreviewState } from '../../types'

vi.mock('../../lib/ccApi', () => ({ relayMachineId: () => 'machine-1' }))

let PreviewView: typeof import('./PreviewView').PreviewView
let relayPreview: typeof import('../../lib/relayPreview')
beforeAll(async () => {
  vi.stubEnv('VITE_APP_MODE', 'hosted')
  vi.resetModules()
  PreviewView = (await import('./PreviewView')).PreviewView
  relayPreview = await import('../../lib/relayPreview')
})

/** The relay: its info (with or without a preview domain) and its ticket route. */
function stubRelay(previewDomain: string | null) {
  relayPreview.resetRelayPreviewDomain()
  const calls: Array<{ url: string; body?: unknown }> = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) as unknown : undefined })
    if (url === '/api/relay/info') return new Response(JSON.stringify(previewDomain ? { previewDomain } : {}), { status: 200 })
    if (url === '/api/previews/ticket') return new Response(JSON.stringify({ url: 'https://abcdefghij0123456789.preview.example.net/__codekin/gateway?t=T&to=%2F' }), { status: 200 })
    return new Response('{}', { status: 404 })
  }))
  return calls
}

/** Let pending fetches and the effects after them run. */
async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve() })
}

let root: ReturnType<typeof createRoot> | null = null
let container: HTMLElement | null = null
afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  container?.remove()
})

const item: CanvasItem = { id: 'p1', kind: 'preview', title: 'web', source: { type: 'agent' }, latest: 1, revisions: [], createdAt: '', updatedAt: '' }

function api(state: PreviewState): PreviewApi {
  return {
    state: () => state, logs: () => [], configs: null, generation: 0,
    requestConfigs: vi.fn(), open: vi.fn(), openLive: vi.fn(), closeLive: vi.fn(), revokeLive: vi.fn(), launch: vi.fn(), stop: vi.fn(), restart: vi.fn(), requestLogs: vi.fn(),
    snapshot: vi.fn(), snapshotStatus: () => ({ busy: false }),
  }
}

function render(preview: PreviewApi) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => { root!.render(<PreviewView item={item} content={JSON.stringify({ port: 5173, path: '/' })} preview={preview} onAttach={vi.fn()} />) })
  return container
}

describe('PreviewView (hosted)', () => {
  const running: PreviewState = { itemId: 'p1', status: 'running', targetPort: 5173, managed: false, proxyPort: 40000, entry: '/__codekin/enter?k=abc&to=%2F', snapshots: true }

  it('shows no frame and no new-tab link, and offers a snapshot instead', async () => {
    stubRelay(null)
    const preview = api(running)
    const el = render(preview)
    // It asks for the status only: no proxy is started for a page that can't reach it.
    expect(preview.open).toHaveBeenCalledWith('p1', false)
    expect(el.querySelector('iframe')).toBeNull()
    expect(el.textContent).toContain('Take a snapshot to see the page here')
    const take = [...el.querySelectorAll('button')].find(b => b.textContent?.includes('Take a snapshot'))!
    act(() => { take.click() })
    expect(preview.snapshot).toHaveBeenCalledWith('p1', '/', 'full', false)
    expect(el.querySelector<HTMLButtonElement>('button[aria-label="Open in a new tab"]')!.disabled).toBe(true)
    await settle()
    // A relay without a preview domain offers no live view.
    expect([...el.querySelectorAll('button')].some(b => b.textContent?.includes('Show live'))).toBe(false)
  })

  it('asks for consent before the first live view of a project', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      stubRelay('preview.example.net')
      const preview = api(running)
      const el = render(preview)
      await settle()
      const show = [...el.querySelectorAll('button')].find(b => b.textContent?.includes('Show live'))!
      act(() => { show.click() })
      const dialog = el.querySelector('[role="dialog"]')!
      expect(dialog.textContent).toContain('whoever runs the relay can see this app')
      expect(dialog.textContent).toContain('preview.example.net')
      const agree = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Show live')!
      // Armed after a pause, so a click already on its way can't agree.
      expect(agree.disabled).toBe(true)
      act(() => { vi.advanceTimersByTime(700) })
      act(() => { agree.click() })
      expect(preview.openLive).toHaveBeenCalledWith('p1', { parent: window.location.origin, previewDomain: 'preview.example.net', consent: true })
      expect(el.querySelector('[role="dialog"]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('frames the live page through a one-time relay ticket once the machine names it', async () => {
    const calls = stubRelay('preview.example.net')
    const named: PreviewState = { ...running, gateway: { name: 'abcdefghij0123456789' }, gatewayConsent: true }
    let current: PreviewState = { ...running, gatewayConsent: true }
    const preview = { ...api(running), state: () => current }
    const el = render(preview)
    await settle()
    const show = [...el.querySelectorAll('button')].find(b => b.textContent?.includes('Show live'))!
    act(() => { show.click() })
    // Consent already given for this project: straight to the machine, no dialog.
    expect(el.querySelector('[role="dialog"]')).toBeNull()
    expect(preview.openLive).toHaveBeenCalledWith('p1', { parent: window.location.origin, previewDomain: 'preview.example.net' })
    current = named
    act(() => { root!.render(<PreviewView item={item} content={JSON.stringify({ port: 5173, path: '/' })} preview={{ ...preview }} onAttach={vi.fn()} />) })
    await settle()
    expect(calls.find(c => c.url === '/api/previews/ticket')?.body).toEqual({ machineId: 'machine-1', name: 'abcdefghij0123456789', path: '/' })
    const frame = el.querySelector('iframe')!
    expect(frame.getAttribute('src')).toBe('https://abcdefghij0123456789.preview.example.net/__codekin/gateway?t=T&to=%2F')
    expect(el.textContent).toContain('Live through the relay')

    const stop = el.querySelector<HTMLButtonElement>('button[aria-label="Stop showing live"]')!
    act(() => { stop.click() })
    expect(preview.closeLive).toHaveBeenCalledWith('p1')
    expect(el.querySelector('iframe')).toBeNull()
  })

  it('says what is missing when the machine has no browser for snapshots', () => {
    const el = render(api({ ...running, snapshots: false }))
    expect(el.textContent).toContain('need Chrome or Chromium installed there')
    expect([...el.querySelectorAll('button')].some(b => b.textContent?.includes('Take a snapshot'))).toBe(false)
  })
})
