/** The public access-request link is shown on the sign-in page, so only safe schemes pass. */
import { describe, it, expect, vi } from 'vitest'
import { parseAccessRequestUrl, parseAnalyticsUrl, parseCanvasSandboxOrigin, parsePreviewDomain } from './relay-config.js'

describe('parseAccessRequestUrl', () => {
  it('accepts https and mailto', () => {
    expect(parseAccessRequestUrl('https://codekin.ai/access')).toBe('https://codekin.ai/access')
    expect(parseAccessRequestUrl(' mailto:hello@codekin.ai ')).toBe('mailto:hello@codekin.ai')
  })

  it('treats empty as unset', () => {
    expect(parseAccessRequestUrl('')).toBeUndefined()
  })

  it.each(['http://codekin.ai/access', 'javascript:alert(1)', '/access', 'codekin.ai/access', 'data:text/html,x'])(
    'rejects %j',
    (raw) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      expect(parseAccessRequestUrl(raw)).toBeUndefined()
      warn.mockRestore()
    },
  )
})

/** The desktop app lets its location window load this origin, so only bare https origins pass. */
describe('parseCanvasSandboxOrigin', () => {
  it('keeps the origin of an https URL', () => {
    expect(parseCanvasSandboxOrigin(' https://sandbox.example.net ')).toBe('https://sandbox.example.net')
    expect(parseCanvasSandboxOrigin('https://sandbox.example.net/index.html')).toBe('https://sandbox.example.net')
    expect(parseCanvasSandboxOrigin('https://sandbox.example.net:8443')).toBe('https://sandbox.example.net:8443')
  })

  it('allows plain http on loopback only', () => {
    expect(parseCanvasSandboxOrigin('http://127.0.0.1:5174')).toBe('http://127.0.0.1:5174')
    expect(parseCanvasSandboxOrigin('http://localhost:5174')).toBe('http://localhost:5174')
  })

  it('treats empty as unset', () => {
    expect(parseCanvasSandboxOrigin('')).toBeUndefined()
  })

  it.each(['http://sandbox.example.net', 'sandbox.example.net', 'javascript:alert(1)', 'codekin://auth'])(
    'rejects %j',
    (raw) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      expect(parseCanvasSandboxOrigin(raw)).toBeUndefined()
      warn.mockRestore()
    },
  )
})

/** The analytics instance's base URL: the batch path is appended to it, so no trailing slash, query or credentials. */
describe('parseAnalyticsUrl', () => {
  it('keeps the origin and any path prefix, without a trailing slash', () => {
    expect(parseAnalyticsUrl(' https://analytics.example.com/ ')).toBe('https://analytics.example.com')
    expect(parseAnalyticsUrl('https://example.com/trailmeter//')).toBe('https://example.com/trailmeter')
    expect(parseAnalyticsUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080')
    expect(parseAnalyticsUrl('https://user:pass@analytics.example.com/?x=1#y')).toBe('https://analytics.example.com')
  })

  it('treats empty as unset, without a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(parseAnalyticsUrl('')).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it.each(['analytics.example.com', 'ftp://analytics.example.com', 'javascript:alert(1)'])('rejects %j', raw => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(parseAnalyticsUrl(raw)).toBeUndefined()
    warn.mockRestore()
  })
})

describe('parsePreviewDomain', () => {
  const app = 'https://codekin.example.com'

  it('keeps a bare lower-case hostname', () => {
    expect(parsePreviewDomain(' Preview.Example.NET. ', app)).toBe('preview.example.net')
    expect(parsePreviewDomain('previews.example.com', app)).toBe('previews.example.com')
  })

  it('refuses URLs, single labels, the app\'s host and its parents', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      for (const bad of ['https://preview.example.net', 'preview.example.net:443', 'localhost', '*.preview.example.net', 'codekin.example.com', 'example.com']) {
        expect(parsePreviewDomain(bad, app)).toBeUndefined()
      }
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('treats empty as unset', () => {
    expect(parsePreviewDomain('', app)).toBeUndefined()
  })
})
