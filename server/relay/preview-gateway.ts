/**
 * The relay's preview listener: serves each live Canvas preview on its own
 * HTTPS hostname, `<name>.<RELAY_PREVIEW_DOMAIN>`, and carries its requests
 * to the machine through the preview tunnel (preview-tunnel-hub.ts).
 *
 * Only the machine's owner gets through:
 *
 * 1. The web app asks for a ticket (`POST /api/previews/ticket`, relay
 *    session, owner of the machine). Tickets are single-use and live 60 s.
 * 2. The Canvas frame opens `/__codekin/gateway?t=<ticket>&to=<path>` on the
 *    preview's host. The ticket becomes a gateway token in a `__Host-`
 *    cookie for that host alone, and the browser is sent on to the path.
 * 3. Every later request carries the token. It is checked against the
 *    host, its relay session (signing out ends it) and the user's standing
 *    on the machine, then forwarded.
 *
 * The relay passes the app's traffic through without reading it, but it
 * could: previews through the relay are an opt-in exception to the relay
 * seeing no session content, confirmed per project on the machine.
 *
 * Responses get `frame-ancestors <web app>`, so only Codekin can frame a
 * preview. The app's cookies lose `Domain=`, so one preview's server can't
 * set cookies for its siblings on the preview domain, and become
 * `SameSite=None; Secure; Partitioned`: inside the Canvas frame they are
 * third-party cookies, and browsers keep them only in that form (Chrome
 * treats cookies without SameSite as Lax, and blocks unpartitioned ones in
 * Incognito; Firefox partitions them anyway).
 *
 * The gateway cookie has to be `SameSite=None` to work inside the Canvas
 * frame, so other sites could otherwise make the owner's browser send
 * requests to their dev server. Requests from another site, or from a
 * sibling preview, are let through only as navigations (GET/HEAD): the
 * Canvas frame and "Open in a new tab". WebSocket upgrades must come from
 * the preview's own origin.
 */

import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'crypto'
import http from 'http'
import type { IncomingMessage, ServerResponse } from 'http'
import type { Duplex } from 'stream'
import type Database from 'better-sqlite3'
import { getUserById } from './control-plane-db.js'
import type { UserRow } from './control-plane-db.js'
import { resolveMachineAccess } from './shares.js'
import { PREVIEW_NAME_PATTERN, RESET, TunnelResetError, TunnelStream } from './preview-tunnel.js'
import type { RelayError } from './relay-protocol.js'
import { RELAY_ERROR } from './relay-protocol.js'
import { safePath } from '../preview-proxy.js'

/** The entry path on a preview host: trades a ticket for the gateway cookie. */
export const GATEWAY_ENTRY_PATH = '/__codekin/gateway'
/** The gateway token's cookie. `__Host-`: Secure, Path=/, no Domain, so no sibling host can set it. */
export const GATEWAY_COOKIE = '__Host-codekin_gw'
/** Cookies the relay owns on a preview host: never forwarded, never set by the app. */
const OWN_COOKIE_PREFIX = '__Host-codekin_'

export const TICKET_TTL_MS = 60_000
export const TOKEN_TTL_MS = 12 * 60 * 60 * 1000
/** How long a token's standing (session alive, owner of the machine) is reused. */
const STANDING_CACHE_MS = 5_000
const MAX_TICKETS = 10_000
/** Time to the first response byte from the machine. */
const RESPONSE_TIMEOUT_MS = 30_000

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])
/** Headers the relay's reverse proxy adds; the preview has no use for them. */
const FORWARDING = new Set(['x-real-ip', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-forwarded-port', 'forwarded'])

export interface GatewayToken {
  /** Relay user. */
  u: string
  /** Machine. */
  m: string
  /** Preview name. */
  n: string
  /** Relay session the ticket was issued to. */
  s: string
  /** Expiry, epoch ms. */
  exp: number
}

interface Ticket {
  userId: string
  machineId: string
  name: string
  sessionId: string
  expiresAt: number
}

export interface PreviewGatewayDeps {
  db: Database.Database
  /** RELAY_PREVIEW_DOMAIN, lower-case, no port. */
  previewDomain: string
  /** The web app's origin: the only page allowed to frame a preview. */
  publicUrl: string
  /** Keys the gateway tokens (derived, so tokens survive restarts and rotate with it). */
  sessionSecret: string
  openStream: (machineId: string, name: string) => Promise<TunnelStream | RelayError>
  previewRefusal: (machineId: string) => RelayError | null
  isSessionAlive: (sessionId: string) => boolean
  now?: () => number
}

export type TicketOutcome =
  | { ticket: string; url: string; expiresAt: number }
  | { status: number; error: string; message: string }

export class PreviewGateway {
  private tickets = new Map<string, Ticket>()
  private standing = new Map<string, { ok: boolean; at: number }>()
  private readonly key: Buffer
  private readonly frameAncestor: string
  private readonly now: () => number

  constructor(private readonly deps: PreviewGatewayDeps) {
    this.key = Buffer.from(hkdfSync('sha256', deps.sessionSecret, 'codekin-relay', 'preview-gateway-token-v1', 32))
    this.frameAncestor = new URL(deps.publicUrl).origin
    this.now = deps.now ?? Date.now
  }

  /** The preview's address on the preview domain. */
  previewOrigin(name: string): string {
    return `https://${name}.${this.deps.previewDomain}`
  }

  /**
   * A one-time ticket for the owner of a machine to open one of its
   * previews. Grantees, viewers and other users are refused, as are machines
   * that can't carry preview traffic now.
   */
  issueTicket(user: Pick<UserRow, 'id' | 'status'>, sessionId: string, machineId: unknown, name: unknown, path?: unknown): TicketOutcome {
    if (typeof machineId !== 'string' || !machineId || typeof name !== 'string' || !PREVIEW_NAME_PATTERN.test(name)) {
      return { status: 400, error: 'bad_request', message: 'machineId and a preview name are required' }
    }
    if (resolveMachineAccess(this.deps.db, user, machineId).kind !== 'owner') {
      return { status: 403, error: RELAY_ERROR.notPermitted, message: 'Only the owner of this computer can open its live previews' }
    }
    const refusal = this.deps.previewRefusal(machineId)
    if (refusal) return { status: 409, error: refusal.code, message: refusal.message }
    this.sweepTickets()
    if (this.tickets.size >= MAX_TICKETS) return { status: 503, error: 'busy', message: 'Too many previews are opening. Try again in a moment.' }
    const ticket = randomBytes(32).toString('base64url')
    const expiresAt = this.now() + TICKET_TTL_MS
    this.tickets.set(ticket, { userId: user.id, machineId, name, sessionId, expiresAt })
    const url = new URL(GATEWAY_ENTRY_PATH, this.previewOrigin(name))
    url.searchParams.set('t', ticket)
    url.searchParams.set('to', safePath(typeof path === 'string' ? path : '/'))
    return { ticket, url: url.toString(), expiresAt }
  }

  /** The preview listener's request handler. */
  handleRequest(req: IncomingMessage, res: ServerResponse): void {
    void this.serve(req, res).catch((err: unknown) => {
      console.error('[preview-gateway] request failed', err)
      if (!res.headersSent) page(res, 502, 'The preview could not be loaded.')
      else res.destroy()
    })
  }

  /** The preview listener's upgrade handler (WebSockets, e.g. hot reload). */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    void this.upgrade(req, socket, head).catch(() => { socket.destroy() })
  }

  // --- tokens ---

  /** @internal Exposed for tests. */
  signToken(token: GatewayToken): string {
    const payload = Buffer.from(JSON.stringify(token)).toString('base64url')
    return `${payload}.${this.mac(payload)}`
  }

  /** @internal Exposed for tests. */
  verifyToken(value: string | undefined): GatewayToken | null {
    if (!value) return null
    const dot = value.indexOf('.')
    if (dot <= 0) return null
    const payload = value.slice(0, dot)
    const mac = Buffer.from(value.slice(dot + 1))
    const expected = Buffer.from(this.mac(payload))
    if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return null
    try {
      const t = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as Partial<GatewayToken>
      if (typeof t.u !== 'string' || typeof t.m !== 'string' || typeof t.n !== 'string' || typeof t.s !== 'string' || typeof t.exp !== 'number') return null
      if (t.exp <= this.now()) return null
      return t as GatewayToken
    } catch {
      return null
    }
  }

  private mac(payload: string): string {
    return createHmac('sha256', this.key).update(payload).digest('base64url')
  }

  // --- requests ---

  /** The preview name a Host header names, or null when it isn't a preview host. */
  previewName(host: string | undefined): string | null {
    if (!host) return null
    const hostname = host.toLowerCase().replace(/:\d+$/, '')
    const suffix = `.${this.deps.previewDomain}`
    if (!hostname.endsWith(suffix)) return null
    const name = hostname.slice(0, -suffix.length)
    return PREVIEW_NAME_PATTERN.test(name) ? name : null
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const name = this.previewName(req.headers.host)
    if (!name) { page(res, 404, 'There is no preview here.'); return }
    const url = new URL(req.url ?? '/', 'https://preview.invalid')
    if (url.pathname === '/robots.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store' })
      res.end('User-agent: *\nDisallow: /\n')
      return
    }
    if (url.pathname === GATEWAY_ENTRY_PATH) { this.enter(name, url, req, res); return }

    if (!fromPreviewOrNavigation(req)) { page(res, 403, 'Requests from other sites cannot reach this preview.'); return }
    const token = this.authorized(name, req)
    if (!token) { page(res, 403, 'Open this preview from Codekin.'); return }
    const stream = await this.deps.openStream(token.m, name)
    if (!(stream instanceof TunnelStream)) { page(res, stream.code === RELAY_ERROR.machineOffline ? 503 : 502, stream.message); return }

    const upstream = http.request({
      method: req.method,
      path: req.url,
      headers: { ...forwardHeaders(req), connection: 'close' },
      // No `agent`: Node ignores createConnection when one is given.
      createConnection: () => stream,
    })
    const timer = setTimeout(() => { upstream.destroy(new TunnelResetError(RESET.closed)) }, RESPONSE_TIMEOUT_MS)
    upstream.on('response', (up) => {
      clearTimeout(timer)
      res.writeHead(up.statusCode ?? 502, up.statusMessage, this.responseHeaders(up.headers))
      up.pipe(res)
      up.on('error', () => { res.destroy() })
    })
    upstream.on('error', (err) => {
      clearTimeout(timer)
      if (res.headersSent) { res.destroy(); return }
      if (err instanceof TunnelResetError && err.code === RESET.notOpen) page(res, 404, 'This preview is closed. Open it again from Codekin.')
      else page(res, 502, 'The preview did not answer.')
    })
    // The browser went away: stop the request on the machine too.
    res.on('close', () => { if (!res.writableFinished) { clearTimeout(timer); upstream.destroy(); stream.reset(RESET.closed) } })
    req.pipe(upstream)
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const refuse = (status: number, text: string) => {
      socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
    const name = this.previewName(req.headers.host)
    if (!name) { refuse(404, 'Not Found'); return }
    // Browsers always send Origin on WebSocket handshakes; only the preview's own page may connect.
    if (req.headers.origin !== undefined && req.headers.origin !== this.previewOrigin(name)) { refuse(403, 'Forbidden'); return }
    if (!fromPreviewOrNavigation(req)) { refuse(403, 'Forbidden'); return }
    const token = this.authorized(name, req)
    if (!token) { refuse(403, 'Forbidden'); return }
    const stream = await this.deps.openStream(token.m, name)
    if (!(stream instanceof TunnelStream)) { refuse(502, 'Bad Gateway'); return }
    if (socket.destroyed) { stream.reset(RESET.closed); return }

    const headers = forwardHeaders(req, true)
    const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`]
    for (const [k, v] of Object.entries(headers)) {
      for (const value of Array.isArray(v) ? v : [v]) if (value !== undefined) lines.push(`${k}: ${String(value)}`)
    }
    stream.write(`${lines.join('\r\n')}\r\n\r\n`)
    if (head.length) stream.write(head)
    socket.pipe(stream)
    stream.pipe(socket)
    socket.on('error', () => { stream.reset(RESET.closed) })
    socket.on('close', () => { if (!stream.destroyed) stream.reset(RESET.closed) })
    stream.on('error', () => { socket.destroy() })
    stream.on('close', () => { socket.destroy() })
  }

  /** Trade a ticket for the gateway cookie, once. */
  private enter(name: string, url: URL, req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== 'GET') { page(res, 405, 'Open this preview from Codekin.'); return }
    const id = url.searchParams.get('t') ?? ''
    const ticket = this.tickets.get(id)
    if (ticket) this.tickets.delete(id)
    if (!ticket || ticket.expiresAt <= this.now() || ticket.name !== name) {
      page(res, 403, 'This link has expired. Open the preview again from Codekin.')
      return
    }
    const token = this.signToken({ u: ticket.userId, m: ticket.machineId, n: name, s: ticket.sessionId, exp: this.now() + TOKEN_TTL_MS })
    res.writeHead(302, {
      Location: safePath(url.searchParams.get('to')),
      'Set-Cookie': `${GATEWAY_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned; Max-Age=${TOKEN_TTL_MS / 1000}`,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex',
    })
    res.end()
  }

  /** The token on a request, if it is valid for this host and its holder still owns the machine. */
  private authorized(name: string, req: IncomingMessage): GatewayToken | null {
    const value = cookieValues(req.headers.cookie, GATEWAY_COOKIE)
      .map(v => this.verifyToken(v))
      .find(t => t !== null && t.n === name)
    if (!value) return null
    const key = `${value.u}|${value.m}|${value.s}`
    const cached = this.standing.get(key)
    const now = this.now()
    let ok: boolean
    if (cached && now - cached.at < STANDING_CACHE_MS) {
      ok = cached.ok
    } else {
      const user = getUserById(this.deps.db, value.u)
      ok = !!user && this.deps.isSessionAlive(value.s) && resolveMachineAccess(this.deps.db, user, value.m).kind === 'owner'
      if (this.standing.size > MAX_TICKETS) this.standing.clear()
      this.standing.set(key, { ok, at: now })
    }
    return ok ? value : null
  }

  /** The app's response headers, as the browser should see them. */
  private responseHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
    const out: Record<string, string | string[]> = {}
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined || HOP_BY_HOP.has(k) || k === 'x-frame-options') continue
      if (k === 'set-cookie') {
        const kept = (Array.isArray(v) ? v : [v]).map(appCookie).filter((c): c is string => c !== null)
        if (kept.length) out[k] = kept
        continue
      }
      if (k === 'content-security-policy') {
        const kept = (Array.isArray(v) ? v : [v]).map(withoutFrameAncestors).filter((c): c is string => c !== null)
        if (kept.length) out[k] = kept
        continue
      }
      out[k] = v
    }
    // Only the web app may frame a preview. A second CSP header is enforced
    // alongside the app's own, which no longer names frame-ancestors.
    const csp = out['content-security-policy']
    const ours = `frame-ancestors ${this.frameAncestor}`
    out['content-security-policy'] = csp ? [...(Array.isArray(csp) ? csp : [csp]), ours] : ours
    out['x-robots-tag'] = 'noindex'
    return out
  }

  private sweepTickets(): void {
    const now = this.now()
    for (const [id, t] of this.tickets) if (t.expiresAt <= now) this.tickets.delete(id)
  }
}

/**
 * Fetch Metadata resource isolation: the preview's own requests, and
 * navigations from elsewhere (the Canvas frame, a new tab), but not another
 * site's fetches, form posts, images or scripts. Browsers that send no
 * Sec-Fetch-Site are let through, as there is nothing to go on.
 */
function fromPreviewOrNavigation(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site']
  if (site === undefined || site === 'same-origin' || site === 'none') return true
  const navigation = req.headers['sec-fetch-mode'] === 'navigate'
  return navigation && (req.method === 'GET' || req.method === 'HEAD')
}

/** Every value of one cookie name (a sibling host can plant a cookie of the same name). */
function cookieValues(header: string | undefined, name: string): string[] {
  if (!header) return []
  const out: string[] = []
  for (const part of header.split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) out.push(part.slice(i + 1).trim())
  }
  return out
}

/** Request headers for the machine: no hop-by-hop or forwarding headers, no gateway cookie. */
function forwardHeaders(req: IncomingMessage, upgrade = false): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {}
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || FORWARDING.has(k) || k === 'cookie') continue
    if (HOP_BY_HOP.has(k) && !(upgrade && (k === 'connection' || k === 'upgrade'))) continue
    out[k] = v
  }
  const cookies = (req.headers.cookie ?? '').split(';').map(p => p.trim()).filter(p => p && !p.startsWith(OWN_COOKIE_PREFIX))
  if (cookies.length) out.cookie = cookies.join('; ')
  return out
}

/**
 * An app Set-Cookie as the browser gets it: host-only, usable in a
 * cross-site frame (SameSite=None; Secure; Partitioned), and never one of
 * the relay's own.
 */
export function appCookie(value: string): string | null {
  const parts = value.split(';').map(p => p.trim())
  if (parts[0].startsWith(OWN_COOKIE_PREFIX)) return null
  const kept = parts.slice(1).filter(p => p && !/^(domain|samesite|secure|partitioned)(\s*=|$)/i.test(p))
  return [parts[0], ...kept, 'Secure', 'SameSite=None', 'Partitioned'].join('; ')
}

/** A CSP without frame-ancestors; null when nothing else is left. */
function withoutFrameAncestors(csp: string): string | null {
  const kept = csp.split(';').map(d => d.trim()).filter(d => d && !/^frame-ancestors(\s|$)/i.test(d))
  return kept.length ? kept.join('; ') : null
}

/** A small page of the relay's own, for refusals and errors. */
function page(res: ServerResponse, status: number, message: string): void {
  const escaped = message.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex',
  })
  res.end(`<!doctype html><meta charset="utf-8"><title>Preview</title><body style="font:14px system-ui,sans-serif;margin:2rem;color:#555">${escaped}</body>`)
}
