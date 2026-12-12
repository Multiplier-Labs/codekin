/**
 * Minimal client-side router using the History API.
 *
 * Routes: `/s/:sessionId` for deep-linking to sessions, `/new` for the new-session
 * composer, the Tasks, Joe
 * activity log and Automations views, and `/settings[/:section]` for Settings. Listens for
 * popstate events (browser back/forward) and provides a navigate() helper
 * for programmatic navigation.
 */

import { useState, useCallback, useEffect } from 'react'
import { SETTINGS_SECTIONS, type ScreenRoute } from '../../server/relay/analytics-events'

interface RouteState {
  path: string
  sessionId: string | null
  view: 'chat' | 'new' | 'automations' | 'orchestrator' | 'tasks' | 'maintenance' | 'settings'
  /** Which Automations tab a legacy deep link asked for (/workflows, /loops). */
  automationsTab: 'workflows' | 'loops' | null
  /** `/settings/:section` — null for bare `/settings` (the section list). */
  settingsSection: string | null
  /** `/maintenance/:repo` — the repo path whose maintenance view is open. */
  maintenanceRepo?: string
}

/** The route for a repo's maintenance view. */
export function maintenancePath(repo: string): string {
  return `/maintenance/${encodeURIComponent(repo)}`
}

export function parsePath(pathname: string): RouteState {
  if (pathname === '/joe' || pathname === '/joe/' || pathname === '/orchestrator' || pathname === '/orchestrator/') {
    return { path: pathname, sessionId: null, view: 'orchestrator', automationsTab: null, settingsSection: null }
  }
  const maintenance = pathname.match(/^\/maintenance\/([^/]+)\/?$/)
  if (maintenance) {
    let repo: string
    try {
      repo = decodeURIComponent(maintenance[1])
    } catch {
      repo = ''
    }
    if (repo) return { path: pathname, sessionId: null, view: 'maintenance', automationsTab: null, settingsSection: null, maintenanceRepo: repo }
  }
  if (pathname === '/new' || pathname === '/new/') {
    return { path: pathname, sessionId: null, view: 'new', automationsTab: null, settingsSection: null }
  }
  if (pathname === '/tasks' || pathname === '/tasks/') {
    return { path: pathname, sessionId: null, view: 'tasks', automationsTab: null, settingsSection: null }
  }
  if (pathname === '/automations' || pathname === '/automations/') {
    return { path: pathname, sessionId: null, view: 'automations', automationsTab: null, settingsSection: null }
  }
  // Legacy routes from before the unified Automations view — same view,
  // with the matching tab preselected. App canonicalizes the URL.
  if (pathname === '/workflows' || pathname === '/workflows/') {
    return { path: pathname, sessionId: null, view: 'automations', automationsTab: 'workflows', settingsSection: null }
  }
  if (pathname === '/loops' || pathname === '/loops/') {
    return { path: pathname, sessionId: null, view: 'automations', automationsTab: 'loops', settingsSection: null }
  }
  const settings = pathname.match(/^\/settings(?:\/([a-z-]+))?\/?$/)
  if (settings) {
    return { path: pathname, sessionId: null, view: 'settings', automationsTab: null, settingsSection: settings.at(1) ?? null }
  }
  const match = pathname.match(/^\/s\/([a-f0-9-]+)\/?$/)
  return {
    path: pathname,
    sessionId: match ? match[1] : null,
    view: 'chat',
    automationsTab: null,
    settingsSection: null,
  }
}

/**
 * The route as a template, for analytics: which screen, never the session
 * id, repo or anything else the address carries. A Settings section counts
 * only when it is one of the app's own.
 */
export function routeTemplate(route: Pick<RouteState, 'view' | 'sessionId' | 'settingsSection'>): ScreenRoute {
  switch (route.view) {
    case 'new': return '/new'
    case 'tasks': return '/tasks'
    case 'automations': return '/automations'
    case 'orchestrator': return '/joe'
    case 'maintenance': return '/maintenance/:repo'
    case 'settings': {
      const section = SETTINGS_SECTIONS.find(s => s === route.settingsSection)
      return section ? `/settings/${section}` : '/settings'
    }
    default: return route.sessionId ? '/s/:id' : '/'
  }
}

export function useRouter() {
  const [route, setRoute] = useState<RouteState>(() =>
    parsePath(window.location.pathname)
  )

  useEffect(() => {
    function onPopState() {
      setRoute(parsePath(window.location.pathname))
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  const navigate = useCallback((path: string, replace = false) => {
    if (path === window.location.pathname) return
    if (replace) {
      history.replaceState(null, '', path)
    } else {
      history.pushState(null, '', path)
    }
    setRoute(parsePath(path))
  }, [])

  return { ...route, navigate }
}
