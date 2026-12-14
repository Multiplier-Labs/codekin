/**
 * Tests for the app-side analytics call: without a sink (the local app, the
 * desktop app's own window) it sends nothing, and only the hosted shell can
 * install one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync } from 'fs'
import { join, relative } from 'path'
import { SCREEN_ROUTES, SETTINGS_SECTIONS, UI_EVENTS } from '../../server/relay/analytics-events'
import { SETTINGS_SECTIONS as SETTINGS_PAGES } from '../components/settings/sections'
import { parsePath, routeTemplate } from '../hooks/useRouter'
import { setAnalyticsSink, track } from './analytics'

const SRC = join(import.meta.dirname, '..')

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : []
  })
}

describe('track() in the local app', () => {
  afterEach(() => {
    setAnalyticsSink(null)
    vi.unstubAllGlobals()
  })

  it('makes no network call: no sink is installed', () => {
    const fetchSpy = vi.fn()
    const beacon = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    vi.stubGlobal('navigator', { sendBeacon: beacon })
    vi.stubGlobal('XMLHttpRequest', vi.fn())
    vi.useFakeTimers()

    track('screen_viewed', { route: '/s/:id' })
    track('prompt_sent', { agent: 'codex', first_message: false, has_attachments: true, queued: false })
    track('session_created', { agent: 'claude', worktree: true })
    vi.runAllTimers()
    vi.useRealTimers()

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(beacon).not.toHaveBeenCalled()
    expect(XMLHttpRequest).not.toHaveBeenCalled()
  })

  it('has no way to get one: only the hosted shell installs the sink', () => {
    const files = sourceFiles(SRC).map(file => ({ name: relative(SRC, file), text: readFileSync(file, 'utf-8') }))
    const naming = (pattern: RegExp) => files.filter(f => pattern.test(f.text)).map(f => f.name).sort()
    // The sink is set in one place, under src/hosted/ ...
    expect(naming(/setAnalyticsSink/)).toEqual(['hosted/analytics.ts', 'lib/analytics.ts'])
    // ... and that module is loaded only by the hosted auth probe, which turns
    // it on when the relay says analytics is configured.
    const importers = files
      .filter(f => /hosted\/analytics['"]/.test(f.text) || (f.name.startsWith('hosted/') && /from '\.\/analytics'/.test(f.text)))
      .map(f => f.name)
    expect(importers).toEqual(['hosted/useHostedAuth.ts'])
  })
})

describe('track() with a sink', () => {
  afterEach(() => { setAnalyticsSink(null) })

  it('hands the sink the name and properties', () => {
    const sink = vi.fn()
    setAnalyticsSink(sink)
    track('tool_approval_answered', { decision: 'always_allow' })
    expect(sink).toHaveBeenCalledWith('tool_approval_answered', { decision: 'always_allow' })
  })

  it('never throws into the app', () => {
    setAnalyticsSink(() => { throw new Error('sink is broken') })
    expect(() => { track('module_used', {}) }).not.toThrow()
  })
})

/** The lists the relay's allowlist mirrors from the app: a page added here without one there would be dropped. */
describe('the event list and the app', () => {
  it('knows every Settings page', () => {
    expect([...SETTINGS_SECTIONS].sort()).toEqual(SETTINGS_PAGES.map(s => s.id).sort())
    expect(UI_EVENTS.settings_changed.section).toBe(SETTINGS_SECTIONS)
  })

  it('reports routes as templates, never with what the address carries', () => {
    const template = (path: string) => routeTemplate(parsePath(path))
    expect(template('/')).toBe('/')
    expect(template('/s/3f2a9c1e-0000-4000-8000-00000000abcd')).toBe('/s/:id')
    expect(template('/new')).toBe('/new')
    expect(template('/tasks')).toBe('/tasks')
    expect(template('/automations')).toBe('/automations')
    expect(template('/loops')).toBe('/automations')
    expect(template('/joe')).toBe('/joe')
    expect(template('/maintenance/acme%2Fpayroll')).toBe('/maintenance/:repo')
    expect(template('/settings')).toBe('/settings')
    expect(template('/settings/appearance')).toBe('/settings/appearance')
    // A section word the app doesn't have is somebody's typing, not a screen.
    expect(template('/settings/acme-payroll')).toBe('/settings')
    expect(template('/some/unknown/path')).toBe('/')
  })

  it('accepts every route the app can report', () => {
    const paths = ['/', '/s/abc', '/new', '/tasks', '/automations', '/joe', '/maintenance/x', '/settings', ...SETTINGS_PAGES.map(s => `/settings/${s.id}`)]
    const reported = new Set(paths.map(path => routeTemplate(parsePath(path))))
    expect([...reported].sort()).toEqual([...SCREEN_ROUTES].sort())
  })
})
