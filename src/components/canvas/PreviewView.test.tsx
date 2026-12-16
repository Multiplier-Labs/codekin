/** Tests for PreviewView: status instead of a stale page, the framed app once running, controls by who started the server. */
// @vitest-environment jsdom
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { PreviewView } from './PreviewView'
import type { PreviewApi } from '../../hooks/useCanvas'
import type { CanvasItem, PreviewState } from '../../types'

let root: ReturnType<typeof createRoot> | null = null
let container: HTMLElement | null = null
afterEach(() => {
  if (root) act(() => root!.unmount())
  container?.remove()
})

const item: CanvasItem = { id: 'p1', kind: 'preview', title: 'web', source: { type: 'launch', config: 'web' }, latest: 1, revisions: [], createdAt: '', updatedAt: '' }

const WEB = { name: 'web', command: 'npm run dev', port: 5173, env: { NODE_OPTIONS: '--inspect' }, digest: 'd1' }

function api(state?: PreviewState, logs: string[] = [], snapshot: { busy: boolean; error?: string } = { busy: false }): PreviewApi {
  return {
    state: () => state, logs: () => logs, configs: { file: '.claude/launch.json', configs: [WEB] },
    generation: 0, requestConfigs: vi.fn(), open: vi.fn(), openLive: vi.fn(), closeLive: vi.fn(), revokeLive: vi.fn(), launch: vi.fn(), stop: vi.fn(), restart: vi.fn(), requestLogs: vi.fn(),
    snapshot: vi.fn(), snapshotStatus: () => snapshot,
  }
}

const snapshotButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('button[aria-label="Take a snapshot"]')!

function render(preview: PreviewApi, content = JSON.stringify({ port: 5173, path: '/', config: 'web' }), onAttach = vi.fn()) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => { root!.render(<PreviewView item={item} content={content} preview={preview} onAttach={onAttach} />) })
  return container
}

describe('PreviewView', () => {
  it('opens the preview on mount', () => {
    const preview = api()
    render(preview)
    expect(preview.open).toHaveBeenCalledWith('p1', true)
  })

  it('shows the status, not a frame, while the server is not running, and offers to start its configuration', () => {
    const preview = api({ itemId: 'p1', status: 'stopped', targetPort: 5173, managed: false, config: 'web', proxyPort: 40000, entry: '/__codekin/enter?k=a&to=%2F' })
    const el = render(preview)
    expect(el.querySelector('iframe')).toBeNull()
    expect(el.textContent).toContain('Nothing answers on port 5173')
    const start = [...el.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Start' && b.className.includes('bg-primary-fill'))!
    // What Start runs is shown, env values included, and its digest goes with it.
    expect(el.textContent).toContain('$ npm run dev')
    expect(el.textContent).toContain('NODE_OPTIONS=--inspect')
    act(() => { start.click() })
    expect(preview.launch).toHaveBeenCalledWith('web', 'd1')
  })

  it('shows a crash with the last output', () => {
    const el = render(api({ itemId: 'p1', status: 'crashed', targetPort: 5173, managed: false, config: 'web', exitCode: 1, error: '"web" exited with code 1.' }, ['Error: EADDRINUSE']))
    expect(el.textContent).toContain('web stopped unexpectedly')
    expect(el.textContent).toContain('EADDRINUSE')
    expect(el.textContent).toContain('Start again')
  })

  it('frames the app through the proxy entry URL once it runs, with Stop and Restart for a server Codekin started', () => {
    const preview = api({ itemId: 'p1', status: 'running', targetPort: 5173, managed: true, config: 'web', command: 'npm run dev', proxyPort: 40000, entry: '/__codekin/enter?k=abc&to=%2F' })
    const el = render(preview, JSON.stringify({ port: 5173, path: '/settings', config: 'web' }))
    const frame = el.querySelector('iframe')!
    expect(frame.getAttribute('src')).toBe(`http://localhost:40000/__codekin/enter?k=abc&to=%2Fsettings&parent=${encodeURIComponent(window.location.origin)}`)
    expect(frame.getAttribute('sandbox')).not.toContain('allow-top-navigation')
    act(() => { (el.querySelector('[aria-label="Stop server"]') as HTMLButtonElement).click() })
    expect(preview.stop).toHaveBeenCalledWith('p1')
    expect(el.querySelector('[aria-label="Restart server"]')).not.toBeNull()
  })

  it('has no Stop for a server the agent started', () => {
    const el = render(api({ itemId: 'p1', status: 'running', targetPort: 5173, managed: false, proxyPort: 40000, entry: '/__codekin/enter?k=abc&to=%2F' }), JSON.stringify({ port: 5173, path: '/' }))
    expect(el.querySelector('iframe')).not.toBeNull()
    expect(el.querySelector('[aria-label="Stop server"]')).toBeNull()
  })

  it('ignores picks the page sends on its own, and takes one pick per press of Pick', () => {
    const onAttach = vi.fn()
    const el = render(api({ itemId: 'p1', status: 'running', targetPort: 5173, managed: false, proxyPort: 40000, entry: '/__codekin/enter?k=abc&to=%2F' }), JSON.stringify({ port: 5173, path: '/' }), onAttach)
    const frame = el.querySelector('iframe')!
    const fromFrame = (data: unknown) => {
      act(() => { window.dispatchEvent(new MessageEvent('message', { data, origin: 'http://localhost:40000', source: frame.contentWindow })) })
    }
    const picked = { type: 'codekin-preview:picked', selector: '#a', tag: 'button', label: 'button', text: 'Approve', html: '<button>x</button>', rect: {}, path: '/' }
    fromFrame({ type: 'codekin-preview:ready' })
    fromFrame(picked)
    expect(onAttach).not.toHaveBeenCalled()

    act(() => { [...el.querySelectorAll('button')].find(b => b.textContent?.includes('Pick'))!.click() })
    fromFrame(picked)
    fromFrame(picked)
    expect(onAttach).toHaveBeenCalledTimes(1)
  })

  it('takes a snapshot of the page shown, at the chosen viewport, when the machine has a browser', () => {
    const preview = api({ itemId: 'p1', status: 'running', targetPort: 5173, managed: false, proxyPort: 40000, entry: '/__codekin/enter?k=abc&to=%2F', snapshots: true })
    const el = render(preview, JSON.stringify({ port: 5173, path: '/settings' }))
    act(() => { el.querySelector<HTMLButtonElement>('button[aria-label^="Phone"]')!.click() })
    act(() => { snapshotButton(el).click() })
    expect(preview.snapshot).toHaveBeenCalledWith('p1', '/settings', 'phone', false)
  })

  it('takes full-page snapshots while Full page is on', () => {
    const preview = api({ itemId: 'p1', status: 'running', targetPort: 5173, managed: false, proxyPort: 40000, entry: '/__codekin/enter?k=abc&to=%2F', snapshots: true })
    const el = render(preview, JSON.stringify({ port: 5173, path: '/' }))
    const toggle = el.querySelector<HTMLButtonElement>('button[aria-label="Full page snapshots"]')!
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    act(() => { toggle.click() })
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(snapshotButton(el).title).toContain('full page')
    act(() => { snapshotButton(el).click() })
    expect(preview.snapshot).toHaveBeenLastCalledWith('p1', '/', 'full', true)
    act(() => { toggle.click() })
    act(() => { snapshotButton(el).click() })
    expect(preview.snapshot).toHaveBeenLastCalledWith('p1', '/', 'full', false)
  })

  it('offers no snapshot without a browser on the machine, or while the server is down', () => {
    const noBrowser = render(api({ itemId: 'p1', status: 'running', targetPort: 5173, managed: false, proxyPort: 40000, entry: '/__codekin/enter?k=abc&to=%2F', snapshots: false }))
    expect(snapshotButton(noBrowser).disabled).toBe(true)
    expect(snapshotButton(noBrowser).title).toContain('need Chrome or Chromium')
    act(() => root!.unmount()); root = null; container?.remove()
    const down = render(api({ itemId: 'p1', status: 'stopped', targetPort: 5173, managed: false, snapshots: true }))
    expect(snapshotButton(down).disabled).toBe(true)
  })

  it('shows a snapshot in progress and why the last one failed', () => {
    const state: PreviewState = { itemId: 'p1', status: 'running', targetPort: 5173, managed: false, proxyPort: 40000, entry: '/__codekin/enter?k=abc&to=%2F', snapshots: true }
    const busy = render(api(state, [], { busy: true }))
    expect(snapshotButton(busy).disabled).toBe(true)
    expect(snapshotButton(busy).textContent).toContain('Taking')
    act(() => root!.unmount()); root = null; container?.remove()
    const failed = render(api(state, [], { busy: false, error: 'The page took longer than 15 seconds to load.' }))
    expect(failed.textContent).toContain('took longer than 15 seconds')
  })
})
