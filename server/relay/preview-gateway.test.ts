/**
 * The relay's preview listener end to end: tickets from the REST route, the
 * entry cookie, owner checks, header rewriting and WebSocket upgrades,
 * through the real ConnectorHub, PreviewTunnelHub and a RelayConnector to a
 * local server standing in for the preview's listener on the machine.
 */
import { signInFully } from './__fixtures__/auth.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import express from 'express'
import session from 'express-session'
import http, { createServer } from 'http'
import type { IncomingMessage, Server } from 'http'
import type { AddressInfo } from 'net'
import type Database from 'better-sqlite3'
import { WebSocket, WebSocketServer } from 'ws'
import { BOOTSTRAP_WORKSPACE_ID, openControlPlaneDb, upsertUserFromGithub } from './control-plane-db.js'
import { approvePairing, completePairing, startPairing } from './pairing.js'
import { ConnectorHub } from './connector-hub.js'
import { RelayConnector } from './connector.js'
import { PreviewTunnelHub } from './preview-tunnel-hub.js'
import { PREVIEW_TUNNEL_PATH } from './preview-tunnel.js'
import { appCookie, GATEWAY_COOKIE, GATEWAY_ENTRY_PATH, PreviewGateway, TICKET_TTL_MS } from './preview-gateway.js'
import { createPreviewGatewayRouter } from './preview-gateway-routes.js'
import type { RelayConfig } from './relay-config.js'
import type { SessionUser } from './relay-auth-routes.js'

const NAME = 'abcdefghij0123456789'
const CLOSED = 'zzzzzzzzzzzzzzzzzzzz'
const DOMAIN = 'preview.example.net'
const HOST = `${NAME}.${DOMAIN}`
const APP = 'https://codekin.example.com'

function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (condition()) { clearInterval(timer); resolve() } else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('waitFor timeout')) }
    }, 20)
  })
}

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }

describe('preview gateway', () => {
  let db: Database.Database
  let hub: ConnectorHub
  let tunnels: PreviewTunnelHub
  let gateway: PreviewGateway
  let relay: Server
  let relayUrl: string
  let previewServer: Server
  let previewPort: number
  let app: Server
  let appUrl: string
  let local: Server
  let localWss: WebSocketServer
  let localPort: number
  let connector: RelayConnector
  let machineId: string
  let owner: SessionUser
  let stranger: SessionUser
  let clock: number
  let aliveSessions: Set<string> | null
  let seen: IncomingMessage[]

  beforeEach(async () => {
    clock = Date.now()
    aliveSessions = null
    seen = []
    db = openControlPlaneDb(':memory:')
    const ownerRow = upsertUserFromGithub(db, { id: 1, login: 'owner', name: null, email: null, avatarUrl: null }, { ownerGithubId: 1, allowedGithubIds: [2] })
    const strangerRow = upsertUserFromGithub(db, { id: 2, login: 'other', name: null, email: null, avatarUrl: null }, { ownerGithubId: 1, allowedGithubIds: [2] })
    owner = { id: ownerRow.id, login: ownerRow.login, displayName: null, avatarUrl: null, status: ownerRow.status }
    stranger = { id: strangerRow.id, login: strangerRow.login, displayName: null, avatarUrl: null, status: strangerRow.status }
    const { userCode, deviceCode } = startPairing(db, { hostname: 'devbox', platform: 'linux' })
    approvePairing(db, userCode, owner.id, BOOTSTRAP_WORKSPACE_ID, 'Dev box')
    const complete = completePairing(db, deviceCode)
    if (complete.status !== 'complete') throw new Error('pairing failed in setup')
    machineId = complete.machineId

    hub = new ConnectorHub(db)
    tunnels = new PreviewTunnelHub(db, hub, { dialTimeoutMs: 2000 })
    gateway = new PreviewGateway({
      db, previewDomain: DOMAIN, publicUrl: APP, sessionSecret: 's'.repeat(32),
      openStream: (m, n) => tunnels.openStream(m, n),
      previewRefusal: m => hub.previewRefusal(m),
      isSessionAlive: sid => aliveSessions === null || aliveSessions.has(sid),
      now: () => clock,
    })

    // Relay control plane: connector + tunnel sockets.
    relay = createServer()
    const connectorWss = new WebSocketServer({ noServer: true })
    connectorWss.on('connection', s => { hub.handleConnection(s) })
    const tunnelWss = new WebSocketServer({ noServer: true })
    tunnelWss.on('connection', s => { tunnels.handleConnection(s) })
    relay.on('upgrade', (req, socket, head) => {
      const path = (req.url ?? '').split('?')[0]
      if (path === '/relay/connector') connectorWss.handleUpgrade(req, socket, head, ws => connectorWss.emit('connection', ws, req))
      else if (path === PREVIEW_TUNNEL_PATH) tunnelWss.handleUpgrade(req, socket, head, ws => tunnelWss.emit('connection', ws, req))
      else socket.destroy()
    })
    await new Promise<void>(resolve => { relay.listen(0, '127.0.0.1', resolve) })
    relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`

    // The preview listener (TLS is the reverse proxy's).
    previewServer = createServer((req, res) => { gateway.handleRequest(req, res) })
    previewServer.on('upgrade', (req, socket, head) => { gateway.handleUpgrade(req, socket, head) })
    await new Promise<void>(resolve => { previewServer.listen(0, '127.0.0.1', resolve) })
    previewPort = (previewServer.address() as AddressInfo).port

    // The ticket route, with a test sign-in.
    const web = express()
    web.use(express.json())
    web.use(session({ secret: 's'.repeat(32), resave: false, saveUninitialized: false }))
    web.use((req, _res, next) => {
      const who = req.headers['x-test-user'] === 'owner' ? owner : req.headers['x-test-user'] === 'stranger' ? stranger : null
      if (who) { req.session.user = who; signInFully(db, req.session, who.id) }
      next()
    })
    web.use(createPreviewGatewayRouter(db, { ownerGithubId: 1 } as RelayConfig, gateway))
    await new Promise<void>(resolve => { app = web.listen(0, '127.0.0.1', () => { resolve() }) })
    appUrl = `http://127.0.0.1:${(app.address() as AddressInfo).port}`

    // The preview's listener on the machine.
    local = createServer((req, res) => {
      seen.push(req)
      if (req.url === '/headers') {
        res.setHeader('Set-Cookie', ['sid=1; Domain=preview.example.net; Path=/; HttpOnly', `${GATEWAY_COOKIE}=forged; Path=/`, 'theme=dark'])
        res.setHeader('X-Frame-Options', 'DENY')
        res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'")
      }
      res.end(`app ${req.url}`)
    })
    localWss = new WebSocketServer({ server: local })
    localWss.on('connection', ws => { ws.on('message', (d: Buffer) => { ws.send(`echo ${d.toString()}`) }) })
    await new Promise<void>(resolve => { local.listen(0, '127.0.0.1', resolve) })
    localPort = (local.address() as AddressInfo).port

    connector = new RelayConnector({
      relayUrl, machineId, machineSecret: complete.machineSecret, connectorVersion: '0.15.0-test', onStatus: () => {},
      previewLookup: async (name) => (name === NAME ? localPort : null),
    })
    connector.start()
    await waitFor(() => hub.isOnline(machineId))
  })

  afterEach(async () => {
    connector.stop()
    tunnels.close()
    hub.close()
    localWss.close()
    for (const s of [local, previewServer, app, relay]) {
      s.closeAllConnections()
      await new Promise<void>(resolve => { s.close(() => { resolve() }) })
    }
    db.close()
  })

  function request(path: string, opts: { host?: string; cookie?: string; method?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: previewPort, path, method: opts.method ?? 'GET',
        headers: { host: opts.host ?? HOST, ...(opts.cookie ? { cookie: opts.cookie } : {}), ...opts.headers },
      }, (res) => {
        let body = ''
        res.on('data', (c: Buffer) => { body += c.toString() })
        res.on('end', () => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body }) })
      })
      req.on('error', reject)
      req.end()
    })
  }

  async function ticket(user: 'owner' | 'stranger' = 'owner', name = NAME, path = '/start'): Promise<{ status: number; body: { url?: string; error?: string } }> {
    const res = await fetch(`${appUrl}/api/previews/ticket`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': user }, body: JSON.stringify({ machineId, name, path }),
    })
    return { status: res.status, body: await res.json() as { url?: string; error?: string } }
  }

  /** Ticket → entry → the gateway cookie, as the Canvas frame does it. */
  async function enter(name = NAME): Promise<string> {
    const t = await ticket('owner', name)
    const url = new URL(t.body.url!)
    const res = await request(`${url.pathname}${url.search}`, { host: url.host })
    expect(res.status).toBe(302)
    return String(res.headers['set-cookie']![0]).split(';')[0]
  }

  it('issues tickets only to the machine owner', async () => {
    const t = await ticket()
    expect(t.status).toBe(200)
    expect(t.body.url).toMatch(new RegExp(`^https://${NAME}\\.preview\\.example\\.net${GATEWAY_ENTRY_PATH}\\?t=[A-Za-z0-9_-]{43}&to=%2Fstart$`))
    expect((await ticket('stranger')).status).toBe(403)
    expect((await ticket('owner', '../x')).status).toBe(400)
    const anonymous = await fetch(`${appUrl}/api/previews/ticket`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(anonymous.status).toBe(401)
  })

  it('refuses tickets for a machine that cannot carry previews', async () => {
    connector.stop()
    await waitFor(() => !hub.isOnline(machineId))
    expect(await ticket()).toMatchObject({ status: 409, body: { error: 'machine_offline' } })
  })

  it('trades a ticket for a host-only cookie once, and serves the owner through the tunnel', async () => {
    const t = await ticket()
    const url = new URL(t.body.url!)
    const entry = await request(`${url.pathname}${url.search}`)
    expect(entry.status).toBe(302)
    expect(entry.headers.location).toBe('/start')
    const setCookie = String(entry.headers['set-cookie']![0])
    expect(setCookie).toMatch(new RegExp(`^${GATEWAY_COOKIE}=[^;]+; Path=/; Secure; HttpOnly; SameSite=None; Partitioned; Max-Age=43200$`))
    expect((await request(`${url.pathname}${url.search}`)).status).toBe(403)

    const page = await request('/start', { cookie: setCookie.split(';')[0] })
    expect(page.status).toBe(200)
    expect(page.body).toBe('app /start')
    expect(page.headers['content-security-policy']).toBe(`frame-ancestors ${APP}`)
  })

  it('refuses requests without a valid token for this host', async () => {
    const cookie = await enter()
    expect((await request('/')).status).toBe(403)
    expect((await request('/', { cookie: `${GATEWAY_COOKIE}=forged.value` })).status).toBe(403)
    // A token for one preview opens no other.
    expect((await request('/', { cookie, host: `${CLOSED}.${DOMAIN}` })).status).toBe(403)
    expect((await request('/', { cookie, host: 'example.com' })).status).toBe(404)
    // Expired.
    clock += 13 * 60 * 60 * 1000
    expect((await request('/', { cookie })).status).toBe(403)
  })

  it('refuses an expired or misdirected ticket', async () => {
    const t = await ticket()
    const url = new URL(t.body.url!)
    expect((await request(`${url.pathname}${url.search}`, { host: `${CLOSED}.${DOMAIN}` })).status).toBe(403)
    const t2 = await ticket()
    clock += TICKET_TTL_MS + 1
    const url2 = new URL(t2.body.url!)
    expect((await request(`${url2.pathname}${url2.search}`)).status).toBe(403)
  })

  it('follows sign-out and loss of ownership', async () => {
    const cookie = await enter()
    expect((await request('/', { cookie })).status).toBe(200)
    aliveSessions = new Set()
    clock += 6_000
    expect((await request('/', { cookie })).status).toBe(403)
    aliveSessions = null
    clock += 6_000
    expect((await request('/', { cookie })).status).toBe(200)
    db.prepare('UPDATE machines SET owner_user_id = ? WHERE id = ?').run(stranger.id, machineId)
    clock += 6_000
    expect((await request('/', { cookie })).status).toBe(403)
  })

  it('keeps its own cookie and forwarding headers from the app, and rewrites the app\'s response headers', async () => {
    const cookie = await enter()
    const res = await request('/headers', { cookie: `theme=light; ${cookie}`, headers: { 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.9' } })
    expect(res.status).toBe(200)
    const forwarded = seen.at(-1)!
    expect(forwarded.headers.cookie).toBe('theme=light')
    expect(forwarded.headers.host).toBe(HOST)
    expect(forwarded.headers['x-forwarded-for']).toBeUndefined()
    expect(forwarded.headers['x-real-ip']).toBeUndefined()

    expect(res.headers['set-cookie']).toEqual([
      'sid=1; Path=/; HttpOnly; Secure; SameSite=None; Partitioned',
      'theme=dark; Secure; SameSite=None; Partitioned',
    ])
    expect(res.headers['x-frame-options']).toBeUndefined()
    expect(res.headers['content-security-policy']).toBe(`default-src 'self', frame-ancestors ${APP}`)
    expect(res.headers['x-robots-tag']).toBe('noindex')
  })

  it('says a closed preview is closed', async () => {
    const cookie = await enter(CLOSED)
    const res = await request('/', { cookie, host: `${CLOSED}.${DOMAIN}` })
    expect(res.status).toBe(404)
    expect(res.body).toContain('This preview is closed')
  })

  it('carries WebSocket upgrades for the owner only', async () => {
    const cookie = await enter()
    const ws = new WebSocket(`ws://127.0.0.1:${previewPort}/hmr`, { headers: { host: HOST, cookie } })
    await new Promise<void>((resolve, reject) => { ws.once('open', () => { resolve() }); ws.once('error', reject) })
    const reply = new Promise<string>(resolve => { ws.once('message', (d: Buffer) => { resolve(d.toString()) }) })
    ws.send('reload')
    expect(await reply).toBe('echo reload')
    ws.close()

    const refused = new WebSocket(`ws://127.0.0.1:${previewPort}/hmr`, { headers: { host: HOST } })
    const status = await new Promise<number>(resolve => { refused.once('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0) }) })
    expect(status).toBe(403)
  })

  it('lets other sites and sibling previews navigate to a preview, but not send it requests', async () => {
    const cookie = await enter()
    const meta = (site: string, mode: string, dest: string) => ({ 'sec-fetch-site': site, 'sec-fetch-mode': mode, 'sec-fetch-dest': dest })
    // The Canvas frame, a new tab, and the preview's own requests.
    expect((await request('/', { cookie, headers: meta('cross-site', 'navigate', 'iframe') })).status).toBe(200)
    expect((await request('/', { cookie, headers: meta('none', 'navigate', 'document') })).status).toBe(200)
    expect((await request('/api', { cookie, method: 'POST', headers: meta('same-origin', 'cors', 'empty') })).status).toBe(200)
    // Another site's fetch or form post, or a sibling preview's request.
    expect((await request('/api', { cookie, headers: meta('cross-site', 'cors', 'empty') })).status).toBe(403)
    expect((await request('/api', { cookie, method: 'POST', headers: meta('cross-site', 'navigate', 'document') })).status).toBe(403)
    expect((await request('/x.js', { cookie, headers: meta('same-site', 'no-cors', 'script') })).status).toBe(403)

    // WebSockets only from the preview's own page.
    const fromElsewhere = new WebSocket(`ws://127.0.0.1:${previewPort}/hmr`, { headers: { host: HOST, cookie }, origin: 'https://evil.example' })
    const status = await new Promise<number>(resolve => { fromElsewhere.once('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0) }) })
    expect(status).toBe(403)
    const own = new WebSocket(`ws://127.0.0.1:${previewPort}/hmr`, { headers: { host: HOST, cookie }, origin: `https://${HOST}` })
    await new Promise<void>((resolve, reject) => { own.once('open', () => { resolve() }); own.once('error', reject) })
    own.close()
  })

  it('makes app cookies usable in a cross-site frame, whatever SameSite the app chose', () => {
    expect(appCookie('a=1; SameSite=Lax; Secure; Path=/x')).toBe('a=1; Path=/x; Secure; SameSite=None; Partitioned')
    expect(appCookie('__Host-app=1; Secure; Path=/; Partitioned')).toBe('__Host-app=1; Path=/; Secure; SameSite=None; Partitioned')
    expect(appCookie(`${GATEWAY_COOKIE}=x`)).toBeNull()
  })

  it('serves robots.txt and nothing else without a token', async () => {
    const robots = await request('/robots.txt')
    expect(robots.status).toBe(200)
    expect(robots.body).toContain('Disallow: /')
  })
})
