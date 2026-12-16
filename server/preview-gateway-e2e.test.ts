/**
 * Live previews through the relay, end to end with every real part but the
 * browser: the relay's preview listener and ticket route, the preview
 * tunnel, a RelayConnector, the PreviewManager's gateway listener, and a dev
 * server with a hot-reload WebSocket.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import http, { createServer } from 'http'
import type { Server } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import type Database from 'better-sqlite3'
import { WebSocket, WebSocketServer } from 'ws'
import { BOOTSTRAP_WORKSPACE_ID, openControlPlaneDb, upsertUserFromGithub } from './relay/control-plane-db.js'
import { approvePairing, completePairing, startPairing } from './relay/pairing.js'
import { ConnectorHub } from './relay/connector-hub.js'
import { RelayConnector } from './relay/connector.js'
import { PreviewTunnelHub } from './relay/preview-tunnel-hub.js'
import { PREVIEW_TUNNEL_PATH } from './relay/preview-tunnel.js'
import { PreviewGateway } from './relay/preview-gateway.js'
import { PreviewManager } from './preview-manager.js'
import type { CanvasItem, PreviewState, Session, WsServerMessage } from './types.js'

const DOMAIN = 'preview.example.net'
const APP = 'https://codekin.example.com'

function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (condition()) { clearInterval(timer); resolve() } else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('waitFor timeout')) }
    }, 20)
  })
}

describe('live preview through the relay', () => {
  let root: string
  let db: Database.Database
  let hub: ConnectorHub
  let tunnels: PreviewTunnelHub
  let gateway: PreviewGateway
  let manager: PreviewManager
  let connector: RelayConnector
  let servers: Server[]
  let dev: Server
  let devWss: WebSocketServer
  let previewPort: number
  let machineId: string
  let ownerId: string
  let sent: WsServerMessage[]

  const listen = async (s: Server) => { await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return (s.address() as AddressInfo).port }

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'preview-e2e-'))
    servers = []
    sent = []
    db = openControlPlaneDb(':memory:')
    ownerId = upsertUserFromGithub(db, { id: 1, login: 'owner', name: null, email: null, avatarUrl: null }, { ownerGithubId: 1, allowedGithubIds: [] }).id
    const { userCode, deviceCode } = startPairing(db, { hostname: 'devbox', platform: 'linux' })
    approvePairing(db, userCode, ownerId, BOOTSTRAP_WORKSPACE_ID, 'Dev box')
    const complete = completePairing(db, deviceCode)
    if (complete.status !== 'complete') throw new Error('pairing failed')
    machineId = complete.machineId

    // The dev server on the machine.
    dev = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(`<html><head></head><body>app at ${req.url}</body></html>`) })
    devWss = new WebSocketServer({ server: dev })
    devWss.on('connection', ws => { ws.send('connected') })
    const devPort = await listen(dev)

    // Codekin on the machine.
    const session = { id: 's1', workingDir: root } as unknown as Session
    manager = new PreviewManager({
      getSession: id => (id === 's1' ? session : undefined),
      broadcast: (_s, msg) => { sent.push(msg) },
      target: async () => ({ port: devPort, path: '/' }),
      publish: async () => ({ id: 'p1' } as CanvasItem),
    })
    manager.configure({ ports: [], host: '127.0.0.1', denied: new Set() })

    // The relay.
    hub = new ConnectorHub(db)
    tunnels = new PreviewTunnelHub(db, hub, { dialTimeoutMs: 2000 })
    gateway = new PreviewGateway({
      db, previewDomain: DOMAIN, publicUrl: APP, sessionSecret: 's'.repeat(32),
      openStream: (m, n) => tunnels.openStream(m, n), previewRefusal: m => hub.previewRefusal(m), isSessionAlive: () => true,
    })
    const relay = createServer()
    const connectorWss = new WebSocketServer({ noServer: true })
    connectorWss.on('connection', s => { hub.handleConnection(s) })
    const tunnelWss = new WebSocketServer({ noServer: true })
    tunnelWss.on('connection', s => { tunnels.handleConnection(s) })
    relay.on('upgrade', (req, socket, head) => {
      const p = (req.url ?? '').split('?')[0]
      if (p === '/relay/connector') connectorWss.handleUpgrade(req, socket, head, ws => connectorWss.emit('connection', ws, req))
      else if (p === PREVIEW_TUNNEL_PATH) tunnelWss.handleUpgrade(req, socket, head, ws => tunnelWss.emit('connection', ws, req))
      else socket.destroy()
    })
    const relayPort = await listen(relay)
    const preview = createServer((req, res) => { gateway.handleRequest(req, res) })
    preview.on('upgrade', (req, socket, head) => { gateway.handleUpgrade(req, socket, head) })
    previewPort = await listen(preview)

    // The connector asks Codekin which listener serves a name, as the local route does.
    connector = new RelayConnector({
      relayUrl: `http://127.0.0.1:${relayPort}`, machineId, machineSecret: complete.machineSecret, connectorVersion: '0.15.0-test', onStatus: () => {},
      previewLookup: async name => manager.gatewayPort(name),
    })
    connector.start()
    await waitFor(() => hub.isOnline(machineId))
  })

  afterEach(async () => {
    connector.stop()
    await manager.shutdown()
    tunnels.close()
    hub.close()
    devWss.close()
    for (const s of servers) { s.closeAllConnections(); await new Promise<void>(r => { s.close(() => { r() }) }) }
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  const request = (p: string, host: string, cookie?: string) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: previewPort, path: p, headers: { host, ...(cookie ? { cookie } : {}) } }, (res) => {
      let body = ''
      res.on('data', (c: Buffer) => { body += c.toString() })
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body }) })
    }).on('error', reject)
  })

  it('serves the dev server and its hot reload to the owner, until the live view closes', async () => {
    expect(await manager.open('s1', 'p1', { live: 'gateway', gateway: { parent: APP, previewDomain: DOMAIN, consent: true } })).toBeNull()
    const state = (sent.at(-1) as { preview: PreviewState }).preview
    const name = (state.gateway as { name: string }).name
    const host = `${name}.${DOMAIN}`

    const ticket = gateway.issueTicket({ id: ownerId, status: 'active' }, 'sid', machineId, name, '/start')
    if ('error' in ticket) throw new Error(ticket.message)
    const url = new URL(ticket.url)
    const entry = await request(`${url.pathname}${url.search}`, host)
    expect(entry.status).toBe(302)
    const cookie = String(entry.headers['set-cookie']![0]).split(';')[0]

    const page = await request('/start', host, cookie)
    expect(page.status).toBe(200)
    expect(page.body).toContain('app at /start')
    expect(page.body).toContain('/__codekin/preview.js')
    expect(page.headers['content-security-policy']).toContain(`frame-ancestors ${APP}`)

    const hmr = new WebSocket(`ws://127.0.0.1:${previewPort}/hmr`, { headers: { host, cookie }, origin: `https://${host}` })
    const first = await new Promise<string>((resolve, reject) => { hmr.once('message', (d: Buffer) => { resolve(d.toString()) }); hmr.once('error', reject) })
    expect(first).toBe('connected')
    hmr.close()

    manager.closeGateway('s1', 'p1')
    const closed = await request('/start', host, cookie)
    expect(closed.status).toBe(404)
    expect(closed.body).toContain('This preview is closed')
  })
})
