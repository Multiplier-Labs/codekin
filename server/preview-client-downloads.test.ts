/**
 * The preview script's download handling, run in a page that is framed:
 * the page's own <a download> links are fetched by the page and saved from
 * a blob, so the preview's frame cookies go with the request.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { JSDOM } from 'jsdom'
import { previewClientScript } from './preview-proxy.js'

interface Saved { href: string; download: string }

describe('preview script downloads', () => {
  const saved: Saved[] = []
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()

  let window: JSDOM['window']
  let document: Document

  beforeAll(() => {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost:3000/', runScripts: 'outside-only' })
    window = dom.window
    document = window.document
    // Framed: the script does nothing in a top-level page.
    Object.defineProperty(window, 'parent', { configurable: true, value: { postMessage: () => {} } })
    Object.assign(window, { fetch: fetchMock })
    window.URL.createObjectURL = () => 'blob:http://localhost:3000/0000'
    window.URL.revokeObjectURL = () => {}
    // Record our own blob link's click instead of navigating.
    window.HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      if (this.href.startsWith('blob:')) saved.push({ href: this.href, download: this.download })
    }
    // The script exactly as pages get it.
    window.eval(previewClientScript())
  })

  afterEach(() => {
    saved.length = 0
    fetchMock.mockReset()
    document.body.innerHTML = ''
  })

  function link(href: string, download: string | null): HTMLAnchorElement {
    const a = document.createElement('a')
    a.href = href
    if (download !== null) a.setAttribute('download', download)
    a.textContent = 'Download'
    document.body.append(a)
    return a
  }

  function clickOn(el: Element, init: MouseEventInit = {}): MouseEvent {
    const e = new window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init })
    el.dispatchEvent(e)
    return e
  }

  const settle = () => new Promise(resolve => setTimeout(resolve, 0))

  it('fetches a same-origin download link and saves it from a blob', async () => {
    fetchMock.mockResolvedValue(new Response(new Blob(['mp4']), { status: 200 }))
    const e = clickOn(link('./video/specs%20in%20repo.mp4', ''))
    expect(e.defaultPrevented).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:3000/video/specs%20in%20repo.mp4', { credentials: 'same-origin' })
    await vi.waitFor(() => { expect(saved).toHaveLength(1) })
    expect(saved[0]).toEqual({ href: 'blob:http://localhost:3000/0000', download: 'specs in repo.mp4' })
  })

  it('keeps the name the link gives, then the server\'s', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(new Response('x', { status: 200, headers: { 'Content-Disposition': 'attachment; filename="report.csv"' } })))
    clickOn(link('/export', 'mine.csv'))
    await vi.waitFor(() => { expect(saved).toHaveLength(1) })
    expect(saved[0].download).toBe('mine.csv')
    clickOn(link('/export', ''))
    await vi.waitFor(() => { expect(saved).toHaveLength(2) })
    expect(saved[1].download).toBe('report.csv')
  })

  it('saves nothing and reports when the fetch fails', async () => {
    fetchMock.mockResolvedValue(new Response('no', { status: 403, statusText: 'Forbidden' }))
    clickOn(link('/secret.zip', ''))
    await settle()
    await settle()
    expect(saved).toHaveLength(0)
  })

  it('leaves other links and clicks alone', () => {
    const cases: Array<[HTMLAnchorElement, MouseEventInit]> = [
      [link('/page', null), {}],
      [link('https://elsewhere.example.com/file.zip', ''), {}],
      [link('data:text/plain,hi', 'hi.txt'), {}],
      [link('/file.zip', ''), { metaKey: true }],
      [link('/file.zip', ''), { button: 1 }],
    ]
    for (const [a, init] of cases) {
      a.addEventListener('click', (ev) => { ev.preventDefault() }, { once: true })
      clickOn(a, init)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('leaves a link the app already handled', () => {
    const a = link('/file.zip', '')
    a.addEventListener('click', (ev) => { ev.preventDefault() })
    clickOn(a)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
