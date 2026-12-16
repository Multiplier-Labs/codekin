/**
 * A live preview in Canvas (docs/CANVAS-SPEC.md §8): a dev server on this
 * machine, framed through Codekin's preview proxy on its own origin.
 *
 * The toolbar has back/forward/reload, the page's path, viewport sizes, the
 * element picker and the console; servers Codekin started also have their
 * output and Stop/Restart. When the server isn't answering, the frame is
 * replaced by its status, so a stopped server never shows a stale page.
 *
 * Snapshot loads the page in a headless browser on the machine and opens
 * the screenshot as an image item; with Full page on, it captures the
 * page's whole height. That is how the hosted web app (which
 * can't reach the preview proxy) shows a preview by default.
 *
 * Through a relay with a preview domain, the owner can also choose Show
 * live: once per project they agree that the relay may carry the page
 * (PreviewLiveConsent), the machine opens a listener for it, and the frame
 * loads `https://<name>.<preview domain>` through a one-time relay ticket.
 * Desktop builds whose windows frame that domain say so with
 * DESKTOP_PREVIEW_FRAMES_TOKEN; older ones get the page in the default
 * browser instead.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  IconAlertTriangle, IconArrowAutofitHeight, IconArrowLeft, IconArrowRight, IconCamera, IconClick, IconDeviceDesktop, IconDeviceMobile, IconDeviceTablet,
  IconBroadcast, IconBroadcastOff, IconExternalLink, IconInfoCircle, IconLoader2, IconPlayerPlay, IconPlayerStop, IconRefresh, IconRotateClockwise, IconSend, IconTerminal2, IconX,
} from '@tabler/icons-react'
import { relayMachineId } from '../../lib/ccApi'
import { isDesktopWebView } from '../../lib/desktopLinks'
import { previewTicket, useRelayPreviewDomain } from '../../lib/relayPreview'
import { PreviewLiveConsent } from './PreviewLiveConsent'
import type { PreviewApi } from '../../hooks/useCanvas'
import type { CanvasItem, PreviewLaunchConfig, PreviewState, PreviewTarget } from '../../types'
import { LaunchCommand } from './LaunchCommand'
import type { CanvasSelectionKind } from '../../lib/canvasContext'
import {
  consoleContext, entryUrl, parseFromPreview, pickedContext, previewOrigin, serverLogContext,
  type ConsoleEntry, type ToPreview,
} from '../../lib/previewProtocol'

interface Props {
  item: CanvasItem
  /** The item's content: its PreviewTarget (JSON). */
  content: string
  preview: PreviewApi
  onAttach: (what: CanvasSelectionKind, excerpt: string, label: string, ask: boolean) => void
  isMobile?: boolean
}

const HOSTED = import.meta.env.VITE_APP_MODE === 'hosted'
const DESKTOP = isDesktopWebView()
/** Desktop builds whose windows frame live previews from the relay's preview domain add this to their user agent. */
export const DESKTOP_PREVIEW_FRAMES_TOKEN = 'CodekinPreviewFrames/'
/** Older desktop builds refuse those frames: live previews open in the default browser there. */
const BROWSER_ONLY = DESKTOP && !(typeof navigator !== 'undefined' && navigator.userAgent.includes(DESKTOP_PREVIEW_FRAMES_TOKEN))
const VIEWPORTS = { full: null, tablet: 820, phone: 390 } as const
type Viewport = keyof typeof VIEWPORTS
const MAX_CONSOLE = 200
/** After the page loads, how long to wait for the preview script before saying it isn't connected. */
const CONNECT_GRACE_MS = 4000

const SERVER_BTN = 'flex h-8 shrink-0 items-center gap-1 rounded-control px-2 text-meta text-ink hover:bg-surface-raised'
const ICON_BTN = 'density-icon-btn inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-ink-muted hover:bg-surface-raised hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent'

function parseTarget(content: string): PreviewTarget | null {
  try {
    const t = JSON.parse(content) as PreviewTarget
    return typeof t.port === 'number' && typeof t.path === 'string' ? t : null
  } catch {
    return null
  }
}

export function PreviewView({ item, content, preview, onAttach, isMobile }: Props) {
  const target = useMemo(() => parseTarget(content), [content])
  const state = preview.state(item.id)
  const frameRef = useRef<HTMLIFrameElement>(null)

  // Starting from a launch configuration shows its command: load the configurations.
  const requestConfigs = preview.requestConfigs
  useEffect(() => { if (target?.config) requestConfigs() }, [target?.config, requestConfigs])

  // Live through the relay (hosted only): the relay's preview domain, and whether the owner chose it here.
  const previewDomain = useRelayPreviewDomain(HOSTED)
  const machineId = HOSTED ? relayMachineId() : null
  const [live, setLive] = useState(false)
  const [asking, setAsking] = useState(false)
  const [liveError, setLiveError] = useState<string | null>(null)
  const [gatewaySrc, setGatewaySrc] = useState<string | null>(null)
  /** The owner just agreed: a 'consent' refusal still on screen is from before. */
  const agreed = useRef(false)
  /** Desktop app: open the live page in the browser once the machine names it. */
  const openWhenNamed = useRef(false)
  const gatewayName = state?.gateway && 'name' in state.gateway ? state.gateway.name : null
  const gatewayUnavailable = state?.gateway && 'unavailable' in state.gateway ? state.gateway.unavailable : null
  const liveAvailable = HOSTED && !!previewDomain && !!machineId

  // Ask for the proxy whenever the item (or where it points) changes.
  // The hosted web app can't reach it, so there it asks for the status only,
  // or, shown live, for the listener that carries it through the relay.
  const openPreview = preview.open
  const openLive = preview.openLive
  // …and after every (re)join: a restarted Codekin has new proxies.
  const joinGeneration = preview.generation
  useEffect(() => {
    if (HOSTED && live && previewDomain) openLive(item.id, { parent: window.location.origin, previewDomain })
    else openPreview(item.id, !HOSTED)
  }, [item.id, content, openPreview, openLive, joinGeneration, live, previewDomain])

  // Consent was withdrawn (from another tab or device): ask again rather than show it.
  useEffect(() => {
    if (gatewayName) agreed.current = false
    if (live && gatewayUnavailable === 'consent' && !agreed.current) {
      setLive(false) // eslint-disable-line react-hooks/set-state-in-effect -- follows the machine's answer
      setAsking(true)
    }
  }, [live, gatewayName, gatewayUnavailable])

  // Over https the proxy's own http origin can't be framed; its public https address can.
  const secure = window.location.protocol === 'https:'
  const liveOrigin = gatewayName && previewDomain ? `https://${gatewayName}.${previewDomain}` : null
  const origin = HOSTED
    ? liveOrigin
    : state?.proxyPort ? (secure && state.publicOrigin ? state.publicOrigin : previewOrigin(state.proxyPort, window.location)) : null
  const mixed = secure && !state?.publicOrigin
  const running = state?.status === 'running'
  const showFrame = HOSTED
    ? live && running && !!gatewaySrc && !BROWSER_ONLY
    : !mixed && running && !!origin && !!state?.entry

  /** Path the frame was last sent to (by us); `current` is where the app says it is now. */
  const [loadPath, setLoadPath] = useState(target?.path ?? '/')
  const [current, setCurrent] = useState<{ path: string; title: string } | null>(null)
  const [pathDraft, setPathDraft] = useState<string | null>(null)
  const [generation, setGeneration] = useState(0)
  const [viewport, setViewport] = useState<Viewport>('full')
  const [fullPage, setFullPage] = useState(false)
  const [connected, setConnected] = useState(false)
  const [loadedUnconnected, setLoadedUnconnected] = useState(false)
  const [picking, setPicking] = useState(false)
  /** Picking as the message handler sees it (a pick is accepted only while it is on). */
  const pickingRef = useRef(false)
  useEffect(() => { pickingRef.current = picking }, [picking])
  const [consoleEntries, setConsoleEntries] = useState<ConsoleEntry[]>([])
  const [drawer, setDrawer] = useState<'console' | 'server' | null>(null)

  // The item points somewhere new: start there.
  useEffect(() => {
    setLoadPath(target?.path ?? '/') // eslint-disable-line react-hooks/set-state-in-effect -- follows the item's target
    setCurrent(null)
  }, [target?.path, target?.port])

  // Through the relay each frame load takes a fresh one-time ticket.
  useEffect(() => {
    setGatewaySrc(null) // eslint-disable-line react-hooks/set-state-in-effect -- a ticket opens one frame load
    if (!HOSTED || BROWSER_ONLY || !live || !gatewayName || !running || !machineId) return
    let cancelled = false
    previewTicket(machineId, gatewayName, loadPath).then(
      (url) => { if (!cancelled) { setGatewaySrc(url); setLiveError(null) } },
      (err: unknown) => { if (!cancelled) setLiveError(err instanceof Error ? err.message : 'The relay would not open this preview.') },
    )
    return () => { cancelled = true }
  }, [live, gatewayName, running, machineId, loadPath, generation])

  // Each time the frame (re)mounts it starts unconnected, with an empty console.
  const frameKey = `${origin ?? ''}|${(HOSTED ? gatewaySrc : state?.entry) ?? ''}|${generation}|${showFrame ? 'on' : 'off'}`
  useEffect(() => {
    setConnected(false) // eslint-disable-line react-hooks/set-state-in-effect -- reset per frame load
    setLoadedUnconnected(false)
    setPicking(false)
    setConsoleEntries([])
  }, [frameKey])

  const src = HOSTED
    ? (showFrame ? gatewaySrc : null)
    : showFrame && origin && state?.entry ? entryUrl(origin, state.entry, loadPath, window.location.origin) : null

  const post = useCallback((msg: ToPreview) => {
    if (origin) frameRef.current?.contentWindow?.postMessage(msg, origin)
  }, [origin])

  useEffect(() => {
    if (!origin) return
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow || event.origin !== origin) return
      const msg = parseFromPreview(event.data)
      if (!msg) return
      switch (msg.type) {
        case 'codekin-preview:ready':
          setConnected(true)
          setLoadedUnconnected(false)
          post({ type: 'codekin-preview:hello' })
          break
        case 'codekin-preview:location':
          setCurrent({ path: msg.path, title: msg.title })
          break
        case 'codekin-preview:console':
          setConsoleEntries(prev => [...prev, { level: msg.level, message: msg.message, path: msg.path, at: Date.now() }].slice(-MAX_CONSOLE))
          break
        case 'codekin-preview:picked': {
          // The page's own scripts can post this too: take one pick per
          // press of Pick, and nothing while the picker is off.
          if (!pickingRef.current) break
          pickingRef.current = false
          setPicking(false)
          const { label, excerpt } = pickedContext(msg.picked, target?.port ?? state?.targetPort ?? 0)
          onAttach('element', excerpt, label, true)
          break
        }
        case 'codekin-preview:pick-ended':
          setPicking(false)
          break
      }
    }
    window.addEventListener('message', onMessage)
    return () => { window.removeEventListener('message', onMessage) }
  }, [origin, post, onAttach, target?.port, state?.targetPort])

  const onFrameLoad = () => {
    // The app may block the preview script (a strict CSP): the page still works, the tools don't.
    setTimeout(() => { setConnected(c => { if (!c) setLoadedUnconnected(true); return c }) }, CONNECT_GRACE_MS)
  }

  const togglePick = () => {
    const next = !picking
    setPicking(next)
    post({ type: 'codekin-preview:pick', on: next })
  }
  const reload = () => {
    if (connected) post({ type: 'codekin-preview:reload' })
    else setGeneration(g => g + 1)
  }
  const navigate = (raw: string) => {
    const path = raw.trim() || '/'
    setPathDraft(null)
    setLoadPath(path.startsWith('/') ? path : `/${path}`)
    setGeneration(g => g + 1)
  }
  const openInTab = () => {
    if (HOSTED) {
      if (!gatewayName || !machineId) return
      // Opened now, while the click still counts; pointed at the page once the relay answers.
      const tab = DESKTOP ? null : window.open('', '_blank')
      if (tab) tab.opener = null
      previewTicket(machineId, gatewayName, current?.path ?? loadPath).then(
        // The desktop app opens this in the default browser: `external=1` tells
        // its window this one isn't a frame (the relay ignores it).
        (url) => {
          if (tab) { tab.location.href = url; return }
          const external = new URL(url)
          external.searchParams.set('external', '1')
          window.location.assign(external.toString())
        },
        (err: unknown) => { tab?.close(); setLiveError(err instanceof Error ? err.message : 'The relay would not open this preview.') },
      )
      return
    }
    // A tab of its own: no parent to bind it to.
    if (origin && state?.entry) window.open(entryUrl(origin, state.entry, current?.path ?? loadPath), '_blank', 'noopener,noreferrer')
  }

  const startLive = () => {
    setLiveError(null)
    if (BROWSER_ONLY) openWhenNamed.current = true
    if (state?.gatewayConsent) setLive(true)
    else setAsking(true)
  }
  const agree = () => {
    if (!previewDomain) return
    agreed.current = true
    setAsking(false)
    preview.openLive(item.id, { parent: window.location.origin, previewDomain, consent: true })
    setLive(true)
  }
  const stopLive = () => {
    setLive(false)
    setGatewaySrc(null)
    openWhenNamed.current = false
    preview.closeLive(item.id)
  }
  const turnOffForProject = () => {
    stopLive()
    preview.revokeLive()
  }

  // Desktop app: the live page opens in the default browser once the machine has named it.
  useEffect(() => {
    if (!BROWSER_ONLY || !live || !gatewayName || !openWhenNamed.current) return
    openWhenNamed.current = false
    openInTab()
  })

  // Server output: fetched when the drawer opens on it, then kept current by broadcasts.
  const requestLogs = preview.requestLogs
  useEffect(() => { if (drawer === 'server') requestLogs(item.id) }, [drawer, item.id, requestLogs])

  if (!target) return <p className="m-8 text-body text-error-5" role="alert">This preview item can't be read.</p>

  const errors = consoleEntries.filter(e => e.level === 'error').length
  const warnings = consoleEntries.length - errors
  const config = state?.config ?? target.config
  // Start runs what the file says now: shown before it runs, and sent back so a changed file is refused.
  const launchConfig = config ? preview.configs?.configs.find(c => c.name === config) : undefined
  const startable = !!launchConfig && !launchConfig.error
  const start = () => { if (config && launchConfig) preview.launch(config, launchConfig.digest) }
  const canStart = !!config && !state?.managed && state?.status !== 'running' && state?.status !== 'starting'
  const shownPath = pathDraft ?? current?.path ?? loadPath
  const logs = preview.logs(item.id)
  const width = VIEWPORTS[viewport]
  const snap = preview.snapshotStatus(item.id)
  const canSnapshot = running && !!state?.snapshots && !snap.busy
  const takeSnapshot = () => { preview.snapshot(item.id, current?.path ?? loadPath, isMobile ? 'phone' : viewport, fullPage) }
  const snapshotTitle = !state?.snapshots
    ? 'Snapshots need Chrome or Chromium on the computer Codekin runs on'
    : !running ? 'Snapshots need the dev server to be running'
    : `Load this page in a browser on the computer Codekin runs on, and keep a screenshot (${isMobile ? 'phone' : viewport} size${fullPage ? ', full page' : ''})`
  const note = snap.error
    || liveError
    || (gatewayUnavailable && gatewayUnavailable !== 'consent' ? gatewayUnavailable : undefined)
    || state?.notice
    || (running ? state.error : undefined)
    || (showFrame && loadedUnconnected
      ? (secure && state?.publicOrigin
        ? 'This page didn\'t connect to Codekin, so the picker, console and back/forward are off. If it shows "Open this preview", this browser keeps cookies out of pages inside Codekin (Safari does): open it in a new tab instead.'
        : 'This page didn\'t connect to Codekin (it may block added scripts), so the picker, console and back/forward are off. If it stays blank, this browser may not reach the preview port.')
      : undefined)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-edge bg-surface px-2 py-1">
        <button type="button" className={ICON_BTN} disabled={!connected} onClick={() => { post({ type: 'codekin-preview:history', go: -1 }) }} title="Back" aria-label="Back"><IconArrowLeft size={17} /></button>
        <button type="button" className={ICON_BTN} disabled={!connected} onClick={() => { post({ type: 'codekin-preview:history', go: 1 }) }} title="Forward" aria-label="Forward"><IconArrowRight size={17} /></button>
        <button type="button" className={ICON_BTN} disabled={!showFrame} onClick={reload} title="Reload" aria-label="Reload"><IconRefresh size={17} /></button>
        <form
          className="flex min-w-[140px] flex-1 items-center rounded-control border border-edge bg-page px-2 focus-within:border-focus"
          onSubmit={(e) => { e.preventDefault(); navigate(shownPath) }}
        >
          <span className="shrink-0 font-mono text-meta text-ink-faint">localhost:{state?.targetPort ?? target.port}</span>
          <input
            value={shownPath}
            onChange={(e) => { setPathDraft(e.target.value) }}
            onBlur={() => { setPathDraft(null) }}
            aria-label="Page path"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent py-1 font-mono text-meta text-ink outline-none"
          />
        </form>
        {!isMobile && (
          <div className="flex items-center" role="radiogroup" aria-label="Viewport">
            {([['full', IconDeviceDesktop, 'Full width'], ['tablet', IconDeviceTablet, 'Tablet (820 px)'], ['phone', IconDeviceMobile, 'Phone (390 px)']] as const).map(([v, Icon, label]) => (
              <button key={v} type="button" role="radio" aria-checked={viewport === v} onClick={() => { setViewport(v) }} title={label} aria-label={label}
                className={`${ICON_BTN} ${viewport === v ? 'bg-primary-11 text-ink' : ''}`}>
                <Icon size={17} />
              </button>
            ))}
          </div>
        )}
        <button type="button" onClick={togglePick} disabled={!connected} aria-pressed={picking}
          title={connected ? 'Pick an element to point the agent at (Esc cancels)' : 'The picker needs the page to be connected'}
          className={`flex h-8 shrink-0 items-center gap-1.5 rounded-control px-2 text-meta disabled:opacity-40 ${picking ? 'bg-primary-fill text-on-primary-fill' : 'text-ink hover:bg-surface-raised'}`}>
          <IconClick size={16} /> {picking ? 'Picking…' : 'Pick'}
        </button>
        <button type="button" onClick={takeSnapshot} disabled={!canSnapshot} title={snapshotTitle} aria-label="Take a snapshot"
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-control px-2 text-meta text-ink hover:bg-surface-raised disabled:opacity-40 disabled:hover:bg-transparent">
          {snap.busy ? <IconLoader2 size={16} className="animate-spin" aria-hidden /> : <IconCamera size={16} aria-hidden />} {snap.busy ? 'Taking…' : 'Snapshot'}
        </button>
        <button type="button" onClick={() => { setFullPage(f => !f) }} aria-pressed={fullPage} disabled={!state?.snapshots}
          title={fullPage ? 'Full page: snapshots capture the whole page. Click to capture only the first screen' : 'Full page: make snapshots capture the whole page, not just the first screen'}
          aria-label="Full page snapshots"
          className={`${ICON_BTN} ${fullPage ? 'bg-primary-11 text-ink' : ''}`}>
          <IconArrowAutofitHeight size={17} />
        </button>
        <button type="button" onClick={() => { setDrawer(d => (d === 'console' ? null : 'console')) }} aria-pressed={drawer === 'console'}
          title="Console" aria-label={`Console: ${errors} errors, ${warnings} warnings`}
          className={`flex h-8 shrink-0 items-center gap-1 rounded-control px-2 text-meta hover:bg-surface-raised ${errors ? 'text-error-5' : warnings ? 'text-warning-5' : 'text-ink-muted'} ${drawer === 'console' ? 'bg-surface-raised' : ''}`}>
          <IconAlertTriangle size={16} /> {errors + warnings}
        </button>
        <button type="button" onClick={() => { setDrawer(d => (d === 'server' ? null : 'server')) }} aria-pressed={drawer === 'server'}
          className={`${ICON_BTN} ${drawer === 'server' ? 'bg-surface-raised text-ink' : ''}`} title="Server output" aria-label="Server output">
          <IconTerminal2 size={17} />
        </button>
        <span className="mx-1 h-5 w-px shrink-0 bg-edge" />
        <StatusPill state={state} />
        {state?.managed && (
          <>
            <button type="button" onClick={() => { preview.restart(item.id) }} className={SERVER_BTN} title={`Restart ${config ?? 'the server'}`} aria-label="Restart server">
              <IconRotateClockwise size={15} className="text-warning-5" /> Restart
            </button>
            <button type="button" onClick={() => { preview.stop(item.id) }} className={SERVER_BTN} title={`Stop ${config ?? 'the server'}`} aria-label="Stop server">
              <IconPlayerStop size={15} className="text-error-5" /> Stop
            </button>
          </>
        )}
        {canStart && (
          <button type="button" onClick={start} disabled={!startable} className={`${SERVER_BTN} disabled:opacity-40`}
            title={launchConfig?.command ? `Run ${launchConfig.command}` : launchConfig?.error ?? `"${config}" isn't in .claude/launch.json any more`}>
            <IconPlayerPlay size={15} className="text-success-5" /> Start
          </button>
        )}
        {HOSTED && live && (
          <button type="button" onClick={stopLive} className={ICON_BTN} title="Stop showing it live (snapshots only)" aria-label="Stop showing live"><IconBroadcastOff size={17} /></button>
        )}
        <button type="button" onClick={openInTab} disabled={HOSTED ? !(live && gatewayName) : !origin || !state?.entry} className={ICON_BTN} title="Open in a new tab" aria-label="Open in a new tab"><IconExternalLink size={17} /></button>
      </div>

      {HOSTED && live && (
        <div className="flex shrink-0 items-start gap-2 border-b border-edge bg-surface px-3 py-1.5 text-meta text-ink-muted" role="note">
          <IconBroadcast size={15} className="mt-0.5 shrink-0 text-warning-5" aria-hidden />
          <span className="min-w-0 flex-1">
            Live through the relay: whoever runs it can see this app&apos;s traffic.{BROWSER_ONLY ? ' It opens in your browser.' : ''}
          </span>
          <button type="button" onClick={turnOffForProject} className="shrink-0 text-meta text-ink underline hover:text-ink-muted">Turn off for this project</button>
        </div>
      )}

      {note && (
        <div className="flex shrink-0 items-start gap-2 border-b border-edge bg-surface px-3 py-1.5 text-meta text-ink-muted" role="note">
          <IconInfoCircle size={15} className="mt-0.5 shrink-0" aria-hidden />
          <span>{note}</span>
        </div>
      )}

      {/* The page, or its status */}
      <div className="relative flex min-h-0 flex-1 justify-center overflow-auto bg-page">
        {showFrame && src ? (
          <iframe
            key={frameKey}
            ref={frameRef}
            src={src}
            title={`Preview of localhost:${state?.targetPort ?? target.port}`}
            onLoad={onFrameLoad}
            // Its own origin; no navigating Codekin's tab.
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
            className={`h-full min-h-[320px] border-edge bg-[white] ${width ? 'border-x' : 'w-full'}`}
            style={width ? { width, flex: '0 0 auto' } : undefined}
          />
        ) : (
          <PreviewStatus
            state={state}
            target={target}
            mixed={mixed}
            logs={logs}
            onStart={config && !state?.managed && startable ? start : undefined}
            launchConfig={launchConfig}
            onOpenTab={origin && state?.entry && !HOSTED ? openInTab : undefined}
            onSnapshot={canSnapshot ? takeSnapshot : undefined}
            snapshotBusy={snap.busy}
            onShowLive={liveAvailable && running && !live ? startLive : undefined}
            liveOpening={HOSTED && live && running && !BROWSER_ONLY}
            onOpenLiveTab={HOSTED && live && BROWSER_ONLY && !!gatewayName ? openInTab : undefined}
          />
        )}
        {asking && previewDomain && (
          <PreviewLiveConsent
            previewDomain={previewDomain}
            relayHost={window.location.host}
            onAgree={agree}
            onCancel={() => { setAsking(false); openWhenNamed.current = false }}
          />
        )}
      </div>

      {drawer && (
        <div className="flex h-[38%] min-h-[140px] shrink-0 flex-col border-t border-edge bg-surface">
          <div className="flex shrink-0 items-center gap-1 border-b border-edge px-2 py-1">
            {(['console', 'server'] as const).map(tab => (
              <button key={tab} type="button" onClick={() => { setDrawer(tab) }} aria-pressed={drawer === tab}
                className={`rounded-control px-2 py-1 text-meta ${drawer === tab ? 'bg-surface-raised font-bold text-ink' : 'text-ink-muted hover:text-ink'}`}>
                {tab === 'console' ? `Console${consoleEntries.length ? ` (${consoleEntries.length})` : ''}` : 'Server'}
              </button>
            ))}
            <span className="flex-1" />
            {drawer === 'console' && consoleEntries.length > 0 && (
              <>
                <button type="button" onClick={() => { const c = consoleContext(consoleEntries, state?.targetPort ?? target.port); onAttach('console', c.excerpt, c.label, true) }}
                  className="flex items-center gap-1 rounded-control px-2 py-1 text-meta text-primary-5 hover:bg-surface-raised">
                  <IconSend size={14} /> Send {errors ? 'errors' : 'warnings'} to agent
                </button>
                <button type="button" onClick={() => { setConsoleEntries([]) }} className="rounded-control px-2 py-1 text-meta text-ink-muted hover:text-ink">Clear</button>
              </>
            )}
            {drawer === 'server' && logs.length > 0 && (
              <button type="button" onClick={() => { const c = serverLogContext(logs, config ?? `localhost:${target.port}`); onAttach('console', c.excerpt, c.label, true) }}
                className="flex items-center gap-1 rounded-control px-2 py-1 text-meta text-primary-5 hover:bg-surface-raised">
                <IconSend size={14} /> Send output to agent
              </button>
            )}
            <button type="button" onClick={() => { setDrawer(null) }} className={ICON_BTN} aria-label="Close panel"><IconX size={15} /></button>
          </div>
          {drawer === 'console' ? <ConsoleList entries={consoleEntries} connected={connected} /> : <ServerLog lines={logs} managed={!!state?.managed || !!config} />}
        </div>
      )}
    </div>
  )
}

function StatusPill({ state }: { state: PreviewState | undefined }) {
  const status = state?.status
  const tone = status === 'running' ? 'text-success-5' : status === 'starting' ? 'text-warning-5' : status === 'crashed' ? 'text-error-5' : 'text-ink-muted'
  const label = !state ? 'Connecting…' : status === 'running' ? 'Running' : status === 'starting' ? 'Starting' : status === 'crashed' ? 'Crashed' : 'Not running'
  return (
    <span className={`flex shrink-0 items-center gap-1.5 px-1 text-meta ${tone}`} role="status">
      {status === 'starting' || !state
        ? <IconLoader2 size={14} className="animate-spin" aria-hidden />
        : <span className={`h-2 w-2 rounded-full ${status === 'running' ? 'bg-success-5' : status === 'crashed' ? 'bg-error-5' : 'bg-ink-faint'}`} aria-hidden />}
      {label}
    </span>
  )
}

function PreviewStatus({ state, target, mixed, logs, onStart, onOpenTab, onSnapshot, snapshotBusy, launchConfig, onShowLive, liveOpening, onOpenLiveTab }: {
  launchConfig?: PreviewLaunchConfig
  state: PreviewState | undefined
  target: PreviewTarget
  mixed: boolean
  logs: string[]
  onStart?: () => void
  onOpenTab?: () => void
  onSnapshot?: () => void
  snapshotBusy?: boolean
  /** Hosted, on a relay with a preview domain: show the running page live through it. */
  onShowLive?: () => void
  /** Shown live, the frame is on its way (machine listener, relay ticket). */
  liveOpening?: boolean
  /** Shown live in the desktop app: open it in the default browser (again). */
  onOpenLiveTab?: () => void
}) {
  const port = state?.targetPort ?? target.port
  const tail = logs.slice(-8)
  let title: string
  let body: string
  if (HOSTED && state?.status === 'running' && onOpenLiveTab) {
    title = 'Shown live in your browser'
    body = 'The desktop app opens live previews in your default browser.'
  } else if (HOSTED && state?.status === 'running' && liveOpening) {
    title = 'Opening the live preview…'
    body = 'The computer is opening the page for the relay.'
  } else if (HOSTED && state?.status === 'running') {
    title = onShowLive ? 'Show the page here' : 'Live previews show on the computer running Codekin'
    body = onShowLive
      ? `Show live loads localhost:${port} from that computer through the relay. ${state.snapshots ? 'A snapshot loads it in a browser there and keeps a picture.' : ''}`.trim()
      : state.snapshots
        ? `The hosted web app can't reach localhost:${port} on that computer. Take a snapshot to see the page here: Codekin loads it in a browser there.`
        : `The hosted web app can't reach localhost:${port} on that computer. Snapshots would show it here, but they need Chrome or Chromium installed there.`
  } else if (!state) {
    title = 'Connecting…'
    body = ''
  } else if (state.status === 'running' && mixed) {
    title = 'Open the preview in a new tab'
    body = 'This page is served over https, and browsers don\'t show an http preview inside it.'
  } else if (state.status === 'running' && !state.proxyPort) {
    title = 'The preview can\'t be shown'
    body = state.error ?? 'Codekin has no preview port for it.'
  } else if (state.status === 'starting') {
    title = `Starting ${state.config ?? 'the server'}…`
    body = state.error ?? `Waiting for port ${port} to answer.${state.command ? ` (${state.command})` : ''}`
  } else if (state.status === 'crashed') {
    title = `${state.config ?? 'The server'} stopped unexpectedly`
    body = state.error ?? ''
  } else {
    title = `Nothing answers on port ${port}`
    body = onStart
      ? `Start "${state.config ?? target.config}" from .claude/launch.json, or start the server yourself.`
      : 'Ask the agent to start the dev server; the preview comes back on its own once the port answers.'
  }
  return (
    <div className="m-auto w-full max-w-[560px] px-8 py-10">
      <div className="flex items-center gap-2 text-title font-bold text-ink">
        {(!state || state.status === 'starting') && <IconLoader2 size={20} className="animate-spin text-warning-5" aria-hidden />}
        {title}
      </div>
      {body && <p className="mt-1 text-body text-ink-muted">{body}</p>}
      {onStart && launchConfig && state?.status !== 'starting' && (
        <div className="mt-4 rounded-control border border-edge bg-surface px-3 py-2">
          <div className="mb-1 text-micro font-bold uppercase tracking-wide text-ink-muted">Start runs</div>
          <LaunchCommand config={launchConfig} />
        </div>
      )}
      {(onStart || (onOpenTab && mixed) || onSnapshot || snapshotBusy || onShowLive || onOpenLiveTab) && (
        <div className="mt-4 flex flex-wrap gap-2">
          {onShowLive && (
            <button type="button" onClick={onShowLive} className="flex items-center gap-1.5 rounded-control bg-primary-fill px-3 py-1.5 text-meta font-medium text-on-primary-fill hover:opacity-90">
              <IconBroadcast size={15} aria-hidden /> Show live
            </button>
          )}
          {onOpenLiveTab && (
            <button type="button" onClick={onOpenLiveTab} className="flex items-center gap-1.5 rounded-control bg-primary-fill px-3 py-1.5 text-meta font-medium text-on-primary-fill hover:opacity-90">
              <IconExternalLink size={15} aria-hidden /> Open in your browser
            </button>
          )}
          {(onSnapshot || snapshotBusy) && (
            <button type="button" onClick={onSnapshot} disabled={!onSnapshot} className="flex items-center gap-1.5 rounded-control bg-primary-fill px-3 py-1.5 text-meta font-medium text-on-primary-fill hover:opacity-90 disabled:opacity-60">
              {snapshotBusy ? <IconLoader2 size={15} className="animate-spin" aria-hidden /> : <IconCamera size={15} aria-hidden />} {snapshotBusy ? 'Taking a snapshot…' : 'Take a snapshot'}
            </button>
          )}
          {onStart && state?.status !== 'starting' && (
            <button type="button" onClick={onStart} className="flex items-center gap-1.5 rounded-control bg-primary-fill px-3 py-1.5 text-meta font-medium text-on-primary-fill hover:opacity-90">
              <IconPlayerPlay size={15} /> {state?.status === 'crashed' ? 'Start again' : 'Start'}
            </button>
          )}
          {onOpenTab && mixed && (
            <button type="button" onClick={onOpenTab} className="flex items-center gap-1.5 rounded-control border border-edge-strong px-3 py-1.5 text-meta text-ink hover:bg-surface">
              <IconExternalLink size={15} /> Open in a new tab
            </button>
          )}
        </div>
      )}
      {tail.length > 0 && (state?.status === 'crashed' || state?.status === 'starting') && (
        <pre className="mt-4 max-h-[200px] overflow-auto rounded-control border border-edge bg-surface px-3 py-2 font-mono text-micro text-ink-muted whitespace-pre-wrap break-words">{tail.join('\n')}</pre>
      )}
    </div>
  )
}

function ConsoleList({ entries, connected }: { entries: ConsoleEntry[]; connected: boolean }) {
  if (!entries.length) {
    return <p className="px-3 py-2 text-meta text-ink-faint">{connected ? 'No errors or warnings on this page.' : 'The console shows once the page connects.'}</p>
  }
  return (
    <ul className="min-h-0 flex-1 overflow-y-auto font-mono text-micro">
      {entries.map((e, i) => (
        <li key={i} className={`flex gap-2 border-b border-edge px-3 py-1 ${e.level === 'error' ? 'text-error-5' : 'text-warning-5'}`}>
          <span className="shrink-0 uppercase">{e.level}</span>
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-ink">{e.message}</span>
          <span className="shrink-0 text-ink-faint">{e.path}</span>
        </li>
      ))}
    </ul>
  )
}

function ServerLog({ lines, managed }: { lines: string[]; managed: boolean }) {
  const ref = useRef<HTMLPreElement>(null)
  useEffect(() => { ref.current?.scrollTo({ top: ref.current.scrollHeight }) }, [lines])
  if (!lines.length) {
    return (
      <p className="px-3 py-2 text-meta text-ink-faint">
        {managed ? 'No output yet.' : 'Codekin didn\'t start this server, so its output is wherever it runs (the agent\'s shell, or your terminal).'}
      </p>
    )
  }
  return <pre ref={ref} className="min-h-0 flex-1 overflow-auto px-3 py-2 font-mono text-micro text-ink whitespace-pre-wrap break-words">{lines.join('\n')}</pre>
}
