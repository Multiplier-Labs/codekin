/**
 * Canvas state for the joined session (docs/CANVAS-SPEC.md): its items, the
 * content of the revision being shown, and the per-session open/selected
 * state, which is remembered in server prefs so switching sessions restores
 * it.
 *
 * Messages arrive through `handleMessage` (wired to the socket's raw
 * messages); requests go out through `send`, which the server scopes to the
 * joined session.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CanvasItem, CanvasItemMeta, PreviewLaunchConfig, PreviewState, SnapshotViewport, WsClientMessage, WsServerMessage } from '../types'
import { getPref, setPref, usePref } from '../lib/prefs'
import { shownRevision, trimSessionMap } from '../lib/canvas'
import { track } from '../lib/analytics'

export interface CanvasContent {
  content: string
  encoding: 'utf8' | 'base64'
  mediaType: string
  meta?: CanvasItemMeta
}

/** What the panel shows for the selected item. */
export type CanvasView =
  | { state: 'empty' }
  | { state: 'loading'; item: CanvasItem; revision: number }
  | { state: 'error'; item: CanvasItem; revision: number; message: string }
  | { state: 'ready'; item: CanvasItem; revision: number; content: CanvasContent }

/** Live previews of dev servers (docs/CANVAS-SPEC.md §8) in the joined session. */
export interface PreviewApi {
  /** A preview item's server and proxy state; undefined until it was opened. */
  state: (itemId: string) => PreviewState | undefined
  /** Server output Codekin kept (servers it started). */
  logs: (itemId: string) => string[]
  /** The session folder's launch configurations; null until asked for. */
  configs: { file: string; configs: PreviewLaunchConfig[]; error?: string } | null
  requestConfigs: () => void
  /** Get the item's proxy ready and its state (on showing it). */
  /** `live: false`: this viewer can't frame the proxy, so only its status is wanted. */
  open: (itemId: string, live?: boolean) => void
  /**
   * Show it through the relay (hosted web app): the machine opens a listener
   * for it, and its state names it on the relay's preview domain. `consent`
   * only from the dialog where the owner agreed for this project.
   */
  openLive: (itemId: string, request: { parent: string; previewDomain: string; consent?: boolean }) => void
  /** Stop showing it through the relay. */
  closeLive: (itemId: string) => void
  /** Withdraw this project's consent to show previews through the relay. */
  revokeLive: () => void
  /** Start a launch configuration the user saw (`digest` from its config), then show its preview. */
  launch: (name: string, digest: string | undefined) => void
  stop: (itemId: string) => void
  restart: (itemId: string) => void
  requestLogs: (itemId: string) => void
  /** Take a snapshot of the page at `path` in a headless browser on the machine; it opens as an image item. */
  snapshot: (itemId: string, path: string, viewport: SnapshotViewport, fullPage?: boolean) => void
  /** A snapshot of this preview is being taken, or the last one failed (`error`). */
  snapshotStatus: (itemId: string) => { busy: boolean; error?: string }
  /** Bumped on every (re)join: a shown preview asks for its proxy again (Codekin may have restarted). */
  generation: number
}

const MAX_CLIENT_LOG = 1000

export interface CanvasApi {
  /** Items of the joined session, oldest first. */
  items: CanvasItem[]
  /** The joined session's item list has arrived (before that, `items` is empty, not known-empty). */
  loaded: boolean
  selected: CanvasItem | null
  view: CanvasView
  open: boolean
  /** Last failed request (opening a file, pinning…), for a notice. */
  notice: string | null
  dismissNotice: () => void
  setOpen: (open: boolean) => void
  toggle: () => void
  select: (itemId: string) => void
  /** Select the previous (-1) or next (1) item, wrapping around. */
  step: (dir: -1 | 1) => void
  /** Open a file from the session's folder (or an attached root) and show it. */
  openFile: (path: string, root?: string) => void
  /** Feed every server message here; returns true when it was a Canvas message. */
  handleMessage: (msg: WsServerMessage) => boolean
  /** Ask for the joined session's items (after joining or reconnecting). */
  refresh: () => void
  /** Ask again for the shown revision after it failed to load. */
  retry: () => void
  /** Open an item at a revision (a sent context chip); the latest when it is gone. */
  openAt: (itemId: string, revision: number) => void
  /** View a specific revision of the selected item; null follows the pinned or latest one. */
  showRevision: (revision: number | null) => void
  /** Pin the selected item at a revision (new ones then wait), or unpin with null. */
  pin: (revision: number | null) => void
  /** Delete an item and its revisions. */
  remove: (itemId: string) => void
  /**
   * The user is reading (scrolled into the item or has a selection). A new
   * revision arriving then waits behind the revision bar instead of
   * replacing the view.
   */
  setReading: (reading: boolean) => void
  /** Two revisions of the selected item being compared, or null. */
  compare: { from: number; to: number } | null
  setCompare: (compare: { from: number; to: number } | null) => void
  /** Content of one revision of the selected item (fetched while comparing). */
  revisionContent: (revision: number) => CanvasContent | 'loading' | { error: string }
  preview: PreviewApi
  /** An MCP App in Canvas calls a tool on its own server (docs/CANVAS-SPEC.md §8). */
  callAppTool: (itemId: string, tool: string, args: Record<string, unknown>, confirmed: boolean) => Promise<AppToolOutcome>
  /**
   * Fetch a revision's downloadable original in pieces, checking its SHA-256
   * when the browser can. `onProgress` gets the share received (0–1).
   */
  downloadOriginal: (itemId: string, revision: number, onProgress?: (fraction: number) => void) => Promise<Blob>
}

/** The reply to an app's tool call. */
export type AppToolOutcome =
  | { ok: true; result: { content: unknown[]; structuredContent?: unknown; _meta?: unknown; isError?: boolean } }
  | { ok: false; error: string; needsConfirmation?: boolean; refused?: boolean }

/** Longer than the server's own limit (an approval prompt may be waiting), so its answer arrives first. */
const APP_CALL_TIMEOUT_MS = 11 * 60 * 1000
/** How long one piece of an original may take to arrive before the download gives up. */
const ORIGINAL_CHUNK_TIMEOUT_MS = 60_000

type OriginalChunk = Extract<WsServerMessage, { type: 'canvas_original_chunk' }>

function base64Bytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

function hex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('')
}

const contentKey = (sessionId: string, itemId: string, revision: number) => `${sessionId}/${itemId}@${revision}`

function normalizePath(path: string): string {
  return path.replace(/^\.\/+/, '').replace(/\\/g, '/')
}

function updateSessionState(sessionId: string, patch: { open?: boolean; itemId?: string }) {
  const all = getPref('canvasSessions') ?? {}
  const current = all[sessionId] ?? {}
  if (Object.entries(patch).every(([k, v]) => current[k as keyof typeof current] === v)) return
  // Re-insert so the most recently touched sessions are kept when trimming.
  const rest = Object.fromEntries(Object.entries(all).filter(([k]) => k !== sessionId))
  setPref('canvasSessions', trimSessionMap({ ...rest, [sessionId]: { ...current, ...patch } }))
}

export interface CanvasOptions {
  /**
   * Asked when the agent publishes a new item: open Canvas on it? `first`
   * is true when the session had no agent items before (docs/CANVAS-SPEC.md §4).
   */
  shouldAutoOpen?: (first: boolean) => boolean
}

export function useCanvas(sessionId: string | null, send: (msg: WsClientMessage) => void, options: CanvasOptions = {}): CanvasApi {
  const [itemsBySession, setItemsBySession] = useState<Record<string, CanvasItem[]>>({})
  const [contents, setContents] = useState<Record<string, CanvasContent | undefined>>({})
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [notice, setNotice] = useState<string | null>(null)
  /** Revision the user chose (or a new one was held back from), per session/item. */
  const [viewRev, setViewRev] = useState<Record<string, number | undefined>>({})
  const [compare, setCompare] = useState<{ from: number; to: number } | null>(null)
  const readingRef = useRef(false)
  /** Latest revision seen per session/item, to notice new ones. */
  const seenLatest = useRef(new Map<string, number>())
  const sessionsPref = usePref('canvasSessions')
  // Latest values for the message handler, which is stable across renders.
  const itemsRef = useRef(itemsBySession)
  const optionsRef = useRef(options)
  useEffect(() => {
    itemsRef.current = itemsBySession
    optionsRef.current = options
  })

  /** Content requests in flight, so a revision is asked for once. */
  const inflight = useRef(new Set<string>())
  const [previewStates, setPreviewStates] = useState<Record<string, PreviewState | undefined>>({})
  const [previewLogs, setPreviewLogs] = useState<Record<string, string[] | undefined>>({})
  const [launchConfigs, setLaunchConfigs] = useState<Record<string, PreviewApi['configs'] | undefined>>({})
  const [previewGeneration, setPreviewGeneration] = useState(0)
  const [snapshots, setSnapshots] = useState<Record<string, { busy: boolean; error?: string } | undefined>>({})
  /** App tool calls waiting for mcp_app_result, by callId. */
  const appCalls = useRef(new Map<string, (outcome: AppToolOutcome) => void>())
  /** Downloads of originals in progress: their chunk handler, and how to ask again after a reconnect. */
  const originalDownloads = useRef(new Map<string, { onChunk: (msg: OriginalChunk) => void; resume: () => void }>())
  /** A launch configuration the user started: its preview is shown when its state arrives. */
  const pendingLaunch = useRef<{ sessionId: string; name: string } | null>(null)
  /** A file the user asked to open: shown as soon as its item appears. */
  const pendingOpen = useRef<{ sessionId: string; path: string; root?: string } | null>(null)

  const items = useMemo(() => (sessionId ? itemsBySession[sessionId] ?? [] : []), [itemsBySession, sessionId])
  const sessionState = sessionId ? sessionsPref?.[sessionId] : undefined
  const selected = items.find(i => i.id === sessionState?.itemId) ?? items.at(-1) ?? null
  const open = !!sessionId && !!sessionState?.open

  const itemKey = selected && sessionId ? `${sessionId}/${selected.id}` : null
  const chosen = itemKey ? viewRev[itemKey] : undefined
  const revision = selected
    ? chosen !== undefined && selected.revisions.some(r => r.n === chosen) ? chosen : shownRevision(selected)
    : 0
  const key = selected && sessionId ? contentKey(sessionId, selected.id, revision) : null

  // A new revision of the item being read waits instead of replacing the view.
  useEffect(() => {
    if (!selected || !itemKey) return
    const seen = seenLatest.current.get(itemKey)
    seenLatest.current.set(itemKey, selected.latest)
    if (seen !== undefined && selected.latest > seen && readingRef.current && selected.pinnedRevision === undefined && viewRev[itemKey] === undefined) {
      setViewRev(prev => ({ ...prev, [itemKey]: seen })) // eslint-disable-line react-hooks/set-state-in-effect -- holds the view when a revision arrives
    }
  }, [selected, itemKey, viewRev])

  // Comparing applies to the selected item only.
  useEffect(() => { setCompare(null) }, [itemKey]) // eslint-disable-line react-hooks/set-state-in-effect -- reset per item

  // Fetch the shown revision (and both compared ones) when Canvas is open and they aren't cached.
  useEffect(() => {
    if (!open || !selected || !sessionId) return
    const wanted = new Set([revision, ...(compare ? [compare.from, compare.to] : [])])
    for (const n of wanted) {
      const k = contentKey(sessionId, selected.id, n)
      if (contents[k] || errors[k] !== undefined || inflight.current.has(k)) continue
      inflight.current.add(k)
      send({ type: 'canvas_get', itemId: selected.id, revision: n })
    }
  }, [open, selected, sessionId, revision, compare, contents, errors, send])

  const shownContent = key ? contents[key] : undefined
  const shownError = key ? errors[key] : undefined
  const view: CanvasView = !selected
    ? { state: 'empty' }
    : shownContent
      ? { state: 'ready', item: selected, revision, content: shownContent }
      : shownError !== undefined
        ? { state: 'error', item: selected, revision, message: shownError }
        : { state: 'loading', item: selected, revision }

  const setOpen = useCallback((value: boolean) => {
    if (sessionId) updateSessionState(sessionId, { open: value })
  }, [sessionId])

  const toggle = useCallback(() => {
    if (sessionId) updateSessionState(sessionId, { open: !getPref('canvasSessions')?.[sessionId]?.open })
  }, [sessionId])

  const select = useCallback((itemId: string) => {
    if (!sessionId) return
    updateSessionState(sessionId, { itemId, open: true })
    const item = items.find(i => i.id === itemId)
    if (item) track('canvas_item_opened', { kind: item.kind })
  }, [sessionId, items])

  const step = useCallback((dir: -1 | 1) => {
    if (!sessionId || items.length < 2 || !selected) return
    const index = items.findIndex(i => i.id === selected.id)
    const next = items[(index + dir + items.length) % items.length]
    updateSessionState(sessionId, { itemId: next.id })
  }, [sessionId, items, selected])

  const showFile = useCallback((list: CanvasItem[], sid: string, path: string, root?: string): boolean => {
    const match = list.find(i => i.source.type === 'file' && i.source.path === path && (i.source.root ?? undefined) === root)
    if (match) updateSessionState(sid, { itemId: match.id, open: true })
    return !!match
  }, [])

  const openFile = useCallback((rawPath: string, root?: string) => {
    if (!sessionId) return
    const path = normalizePath(rawPath)
    setNotice(null)
    // Already open: show it now; the server adds a revision only if the file
    // changed (and sends nothing when it didn't). Otherwise it is shown once
    // its item arrives.
    pendingOpen.current = showFile(items, sessionId, path, root) ? null : { sessionId, path, root }
    send({ type: 'canvas_open_file', path, ...(root ? { root } : {}) })
  }, [sessionId, items, send, showFile])

  const refresh = useCallback(() => {
    if (sessionId) send({ type: 'canvas_list' })
  }, [sessionId, send])

  const openAt = useCallback((itemId: string, n: number) => {
    if (!sessionId) return
    const item = items.find(i => i.id === itemId)
    if (!item) { setNotice('That Canvas item no longer exists.'); return }
    const shown = item.pinnedRevision ?? item.latest
    setViewRev(prev => ({ ...prev, [`${sessionId}/${itemId}`]: item.revisions.some(r => r.n === n) && n !== shown ? n : undefined }))
    updateSessionState(sessionId, { itemId, open: true })
    track('canvas_item_opened', { kind: item.kind })
  }, [sessionId, items])

  const showRevision = useCallback((n: number | null) => {
    if (!itemKey) return
    setViewRev(prev => ({ ...prev, [itemKey]: n ?? undefined }))
  }, [itemKey])

  const pin = useCallback((n: number | null) => {
    if (!selected || !itemKey) return
    send({ type: 'canvas_pin', itemId: selected.id, revision: n })
    // Pinned or unpinned, the view follows the pin from here.
    setViewRev(prev => ({ ...prev, [itemKey]: undefined }))
  }, [selected, itemKey, send])

  const remove = useCallback((itemId: string) => {
    send({ type: 'canvas_delete', itemId })
  }, [send])

  const setReading = useCallback((reading: boolean) => { readingRef.current = reading }, [])

  const revisionContent = useCallback((n: number): CanvasContent | 'loading' | { error: string } => {
    if (!selected || !sessionId) return 'loading'
    const k = contentKey(sessionId, selected.id, n)
    const error = errors[k]
    return contents[k] ?? (error !== undefined ? { error } : 'loading')
  }, [selected, sessionId, contents, errors])

  const retry = useCallback(() => {
    if (!key) return
    inflight.current.delete(key)
    setErrors(prev => ({ ...prev, [key]: undefined }))
  }, [key])

  const handleMessage = useCallback((msg: WsServerMessage): boolean => {
    switch (msg.type) {
      case 'canvas_items': {
        setItemsBySession(prev => ({ ...prev, [msg.sessionId]: msg.items }))
        const pending = pendingOpen.current
        if (pending?.sessionId === msg.sessionId && showFile(msg.items, msg.sessionId, pending.path, pending.root)) {
          pendingOpen.current = null
        }
        return true
      }
      case 'canvas_item': {
        const k = contentKey(msg.sessionId, msg.item.id, msg.revision)
        const mediaType = msg.item.revisions.find(r => r.n === msg.revision)?.mediaType ?? ''
        setContents(prev => ({ ...prev, [k]: { content: msg.content, encoding: msg.encoding, mediaType, ...(msg.meta ? { meta: msg.meta } : {}) } }))
        inflight.current.delete(k)
        return true
      }
      case 'canvas_error': {
        // A content request's error names its revision; anything else is a notice.
        if (msg.sessionId && msg.itemId && msg.revision !== undefined) {
          const k = contentKey(msg.sessionId, msg.itemId, msg.revision)
          inflight.current.delete(k)
          setErrors(prev => ({ ...prev, [k]: msg.message }))
        } else {
          pendingOpen.current = null
          pendingLaunch.current = null
          setNotice(msg.message)
        }
        return true
      }
      case 'session_joined': {
        // A (re)join after a dropped connection or a Codekin restart: requests
        // sent before it may never be answered, and preview proxies may be gone.
        inflight.current.clear()
        setPreviewStates(prev => Object.fromEntries(Object.entries(prev).filter(([k]) => !k.startsWith(`${msg.sessionId}/`))))
        setSnapshots(prev => Object.fromEntries(Object.entries(prev).filter(([k]) => !k.startsWith(`${msg.sessionId}/`))))
        setPreviewGeneration(g => g + 1)
        for (const [callId, resolve] of appCalls.current) {
          appCalls.current.delete(callId)
          resolve({ ok: false, error: 'The connection to Codekin dropped during the call. Try again.' })
        }
        // A download carries on from where it was: its last request may be lost.
        for (const d of originalDownloads.current.values()) d.resume()
        return false
      }
      case 'canvas_original_chunk': {
        originalDownloads.current.get(msg.requestId)?.onChunk(msg)
        return true
      }
      case 'mcp_app_result': {
        const resolve = appCalls.current.get(msg.callId)
        if (resolve) {
          appCalls.current.delete(msg.callId)
          resolve(msg.result ? { ok: true, result: msg.result } : { ok: false, error: msg.error ?? 'The tool call failed.', ...(msg.needsConfirmation ? { needsConfirmation: true } : {}), ...(msg.refused ? { refused: true } : {}) })
        }
        return true
      }
      case 'preview_state': {
        setPreviewStates(prev => ({ ...prev, [`${msg.sessionId}/${msg.preview.itemId}`]: msg.preview }))
        const pending = pendingLaunch.current
        if (pending?.sessionId === msg.sessionId && msg.preview.config === pending.name) {
          pendingLaunch.current = null
          updateSessionState(msg.sessionId, { itemId: msg.preview.itemId, open: true })
        }
        return true
      }
      case 'preview_snapshot_result': {
        setSnapshots(prev => ({ ...prev, [`${msg.sessionId}/${msg.itemId}`]: { busy: false, ...(msg.error ? { error: msg.error } : {}) } }))
        if (msg.snapshotItemId) updateSessionState(msg.sessionId, { itemId: msg.snapshotItemId, open: true })
        return true
      }
      case 'preview_log': {
        const k = `${msg.sessionId}/${msg.itemId}`
        setPreviewLogs(prev => ({ ...prev, [k]: (msg.reset ? msg.lines : [...(prev[k] ?? []), ...msg.lines]).slice(-MAX_CLIENT_LOG) }))
        return true
      }
      case 'preview_configs': {
        setLaunchConfigs(prev => ({ ...prev, [msg.sessionId]: { file: msg.file, configs: msg.configs, ...(msg.error ? { error: msg.error } : {}) } }))
        return true
      }
      case 'canvas_event': {
        // The event arrives before the updated list, so the list still lacks this item.
        // Files, launch configurations and snapshots the user asked for are shown by their own request.
        if (msg.action === 'created' && msg.by !== 'file' && msg.by !== 'launch' && msg.by !== 'snapshot') {
          const before = itemsRef.current[msg.sessionId] ?? []
          const first = !before.some(i => i.source.type !== 'file')
          if (optionsRef.current.shouldAutoOpen?.(first)) updateSessionState(msg.sessionId, { open: true, itemId: msg.itemId })
        }
        return true
      }
      default:
        return false
    }
  }, [showFile])

  // Actions are stable (they depend on the session only), so effects can call them without looping on state.
  const previewActions = useMemo(() => ({
    requestConfigs: () => { if (sessionId) send({ type: 'preview_configs' }) },
    open: (itemId: string, live = true) => { if (sessionId) send({ type: 'preview_open', itemId, ...(live ? {} : { live: false }) }) },
    openLive: (itemId: string, request: { parent: string; previewDomain: string; consent?: boolean }) => {
      if (sessionId) send({ type: 'preview_open', itemId, live: 'gateway', parent: request.parent, previewDomain: request.previewDomain, ...(request.consent ? { consent: true } : {}) })
    },
    closeLive: (itemId: string) => { if (sessionId) send({ type: 'preview_gateway_close', itemId }) },
    revokeLive: () => { if (sessionId) send({ type: 'preview_gateway_revoke' }) },
    launch: (name: string, digest: string | undefined) => {
      if (!sessionId) return
      setNotice(null)
      pendingLaunch.current = { sessionId, name }
      send({ type: 'preview_launch', name, ...(digest ? { digest } : {}) })
    },
    stop: (itemId: string) => { send({ type: 'preview_stop', itemId }) },
    restart: (itemId: string) => { send({ type: 'preview_restart', itemId }) },
    requestLogs: (itemId: string) => { send({ type: 'preview_logs', itemId }) },
    snapshot: (itemId: string, path: string, viewport: SnapshotViewport, fullPage = false) => {
      if (!sessionId) return
      setSnapshots(prev => ({ ...prev, [`${sessionId}/${itemId}`]: { busy: true } }))
      send({ type: 'preview_snapshot', itemId, path, viewport, ...(fullPage ? { fullPage } : {}) })
    },
  }), [sessionId, send])
  const preview = useMemo<PreviewApi>(() => ({
    ...previewActions,
    state: (itemId) => (sessionId ? previewStates[`${sessionId}/${itemId}`] : undefined),
    logs: (itemId) => (sessionId ? previewLogs[`${sessionId}/${itemId}`] ?? [] : []),
    configs: sessionId ? launchConfigs[sessionId] ?? null : null,
    snapshotStatus: (itemId) => (sessionId ? snapshots[`${sessionId}/${itemId}`] : undefined) ?? { busy: false },
    generation: previewGeneration,
  }), [previewActions, sessionId, previewStates, previewLogs, launchConfigs, snapshots, previewGeneration])

  const callAppTool = useCallback((itemId: string, tool: string, args: Record<string, unknown>, confirmed: boolean): Promise<AppToolOutcome> => {
    const callId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        appCalls.current.delete(callId)
        resolve({ ok: false, error: 'The tool call got no answer.' })
      }, APP_CALL_TIMEOUT_MS)
      appCalls.current.set(callId, (outcome) => { clearTimeout(timer); resolve(outcome) })
      send({ type: 'mcp_app_call', itemId, callId, tool, arguments: args, ...(confirmed ? { confirmed: true } : {}) })
    })
  }, [send])

  const downloadOriginal = useCallback((itemId: string, revision: number, onProgress?: (fraction: number) => void): Promise<Blob> => {
    const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    const sha256 = items.find(i => i.id === itemId)?.revisions.find(r => r.n === revision)?.original?.sha256
    return new Promise<Blob>((resolve, reject) => {
      let buf: Uint8Array<ArrayBuffer> | null = null
      let received = 0
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = () => { clearTimeout(timer); originalDownloads.current.delete(requestId) }
      const fail = (message: string) => { finish(); reject(new Error(message)) }
      const ask = () => {
        clearTimeout(timer)
        timer = setTimeout(() => { fail('The download stopped: Codekin did not answer.') }, ORIGINAL_CHUNK_TIMEOUT_MS)
        send({ type: 'canvas_original_get', itemId, revision, offset: received, requestId })
      }
      const onChunk = (msg: OriginalChunk) => {
        if (msg.offset !== received) return
        if (msg.error !== undefined || msg.data === undefined || msg.size === undefined) { fail(msg.error ?? 'The download failed.'); return }
        if (!buf) buf = new Uint8Array(msg.size)
        const bytes = base64Bytes(msg.data)
        if (msg.size !== buf.length || received + bytes.length > buf.length || (bytes.length === 0 && received < buf.length)) { fail('The file changed during the download.'); return }
        buf.set(bytes, received)
        received += bytes.length
        onProgress?.(buf.length ? received / buf.length : 1)
        if (received < buf.length) { ask(); return }
        finish()
        const done = buf
        // Checked where the browser offers it (secure pages): the bytes are the ones kept.
        // Undefined on plain-HTTP pages, whatever the types say.
        const subtle = (globalThis.crypto as Crypto | undefined)?.subtle
        const check = sha256 && subtle
          ? subtle.digest('SHA-256', done).then(d => hex(d) === sha256)
          : Promise.resolve(true)
        check.then(
          (ok) => { if (ok) resolve(new Blob([done])); else reject(new Error('The downloaded file does not match the one kept.')) },
          () => { resolve(new Blob([done])) },
        )
      }
      originalDownloads.current.set(requestId, { onChunk, resume: ask })
      ask()
    })
  }, [send, items])

  // A new session starts without a stale notice.
  useEffect(() => {
    setNotice(null) // eslint-disable-line react-hooks/set-state-in-effect -- reset per session
    pendingOpen.current = null
  }, [sessionId])

  return {
    items, loaded: !!sessionId && sessionId in itemsBySession, selected, view, open, notice,
    dismissNotice: () => { setNotice(null) },
    setOpen, toggle, select, step, openFile, handleMessage, refresh, retry,
    openAt, showRevision, pin, remove, setReading, compare, setCompare, revisionContent, preview, callAppTool, downloadOriginal,
  }
}
