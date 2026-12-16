/**
 * Preview tunnels end to end: PreviewTunnelHub and ConnectorHub on a real
 * relay socket server, a RelayConnector, and a local HTTP server standing in
 * for a preview's listener.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import http, { createServer } from 'http'
import type { Server } from 'http'
import type { AddressInfo } from 'net'
import type Database from 'better-sqlite3'
import { WebSocket, WebSocketServer } from 'ws'
import { BOOTSTRAP_WORKSPACE_ID, openControlPlaneDb, upsertUserFromGithub } from './control-plane-db.js'
import { approvePairing, completePairing, startPairing } from './pairing.js'
import { ConnectorHub } from './connector-hub.js'
import { RelayConnector } from './connector.js'
import { PreviewTunnelClient, previewTunnelUrl } from './connector-preview.js'
import { PreviewTunnelHub } from './preview-tunnel-hub.js'
import { PREVIEW_TUNNEL_PATH, RESET, TunnelResetError, TunnelStream } from './preview-tunnel.js'
import { envelope, RELAY_ERROR } from './relay-protocol.js'
import type { RelayError } from './relay-protocol.js'
import { UsageMeter } from './usage-meter.js'
import { UNLIMITED } from './quotas.js'

const NAME = 'abcdefghij0123456789'
const OTHER = 'zzzzzzzzzzzzzzzzzzzz'
const BIG = 1024 * 1024 + 17

function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (condition()) { clearInterval(timer); resolve() } else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('waitFor timeout')) }
    }, 20)
  })
}

function isStream(v: TunnelStream | RelayError): v is TunnelStream {
  return v instanceof TunnelStream
}

/**
 * An HTTP request whose connection is a tunnel stream, as the preview listener on the relay will make it.
 * No `agent` option: Node ignores createConnection when one is given.
 */
function get(stream: TunnelStream, path: string): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ path, headers: { host: `${NAME}.preview.example.com` }, createConnection: () => stream }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }) })
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

describe('preview tunnel hub', () => {
  let db: Database.Database
  let hub: ConnectorHub
  let tunnels: PreviewTunnelHub
  let meter: UsageMeter
  let relay: Server
  let relayUrl: string
  let local: Server
  let localPort: number
  let localWss: WebSocketServer
  let machineId: string
  let machineSecret: string
  const connectors: RelayConnector[] = []
  const lookups: string[] = []

  beforeEach(async () => {
    db = openControlPlaneDb(':memory:')
    const userId = upsertUserFromGithub(db, { id: 1, login: 'owner', name: null, email: null, avatarUrl: null }, { ownerGithubId: 1, allowedGithubIds: [] }).id
    const { userCode, deviceCode } = startPairing(db, { hostname: 'devbox', platform: 'linux' })
    approvePairing(db, userCode, userId, BOOTSTRAP_WORKSPACE_ID, 'Dev box')
    const complete = completePairing(db, deviceCode)
    if (complete.status !== 'complete') throw new Error('pairing failed in setup')
    machineId = complete.machineId
    machineSecret = complete.machineSecret

    meter = new UsageMeter(db, UNLIMITED, { flushIntervalMs: 3_600_000 })
    hub = new ConnectorHub(db)
    tunnels = new PreviewTunnelHub(db, hub, { meter, dialTimeoutMs: 2000 })
    relay = createServer()
    const connectorWss = new WebSocketServer({ noServer: true })
    connectorWss.on('connection', socket => { hub.handleConnection(socket) })
    const tunnelWss = new WebSocketServer({ noServer: true })
    tunnelWss.on('connection', socket => { tunnels.handleConnection(socket) })
    relay.on('upgrade', (req, socket, head) => {
      const path = (req.url ?? '').split('?')[0]
      if (path === '/relay/connector') connectorWss.handleUpgrade(req, socket, head, ws => connectorWss.emit('connection', ws, req))
      else if (path === PREVIEW_TUNNEL_PATH) tunnelWss.handleUpgrade(req, socket, head, ws => tunnelWss.emit('connection', ws, req))
      else socket.destroy()
    })
    await new Promise<void>(resolve => { relay.listen(0, '127.0.0.1', resolve) })
    relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`

    // The preview's listener on the machine.
    local = createServer((req, res) => {
      if (req.url === '/big') { res.end(Buffer.alloc(BIG, 7)); return }
      res.setHeader('Content-Type', 'text/plain')
      res.end(`hello ${req.url} via ${req.headers.host}`)
    })
    localWss = new WebSocketServer({ server: local })
    localWss.on('connection', ws => { ws.on('message', (data: Buffer) => { ws.send(`echo ${data.toString()}`) }) })
    await new Promise<void>(resolve => { local.listen(0, '127.0.0.1', resolve) })
    localPort = (local.address() as AddressInfo).port
    lookups.length = 0
  })

  afterEach(async () => {
    for (const c of connectors.splice(0)) c.stop()
    tunnels.close()
    hub.close()
    localWss.close()
    await new Promise<void>(resolve => { local.close(() => { resolve() }) })
    await new Promise<void>(resolve => { relay.close(() => { resolve() }) })
    meter.close()
    db.close()
  })

  async function connectMachine(opts: { previewGateway?: boolean } = {}): Promise<RelayConnector> {
    const connector = new RelayConnector({
      relayUrl, machineId, machineSecret, connectorVersion: '0.15.0-test', onStatus: () => {},
      ...opts,
      previewLookup: async (name) => { lookups.push(name); return name === NAME ? localPort : null },
    })
    connectors.push(connector)
    connector.start()
    await waitFor(() => hub.isOnline(machineId))
    return connector
  }

  it('dials the tunnel on demand and serves requests through it', async () => {
    await connectMachine()
    expect(tunnels.tunnelCount).toBe(0)
    const stream = await tunnels.openStream(machineId, NAME)
    if (!isStream(stream)) throw new Error(stream.message)
    expect(tunnels.tunnelCount).toBe(1)
    const res = await get(stream, '/page')
    expect(res.status).toBe(200)
    expect(res.body.toString()).toBe(`hello /page via ${NAME}.preview.example.com`)
    expect(lookups).toEqual([NAME])
  })

  it('carries large and concurrent responses on one tunnel', async () => {
    await connectMachine()
    const streams = await Promise.all(Array.from({ length: 6 }, () => tunnels.openStream(machineId, NAME)))
    const results = await Promise.all(streams.map((s, i) => {
      if (!isStream(s)) throw new Error(s.message)
      return get(s, i === 0 ? '/big' : `/p${i}`)
    }))
    expect(results[0].body.length).toBe(BIG)
    expect(results[0].body.every(b => b === 7)).toBe(true)
    expect(results.slice(1).map(r => r.body.toString())).toEqual([1, 2, 3, 4, 5].map(i => `hello /p${i} via ${NAME}.preview.example.com`))
    expect(tunnels.tunnelCount).toBe(1)
    // Preview bytes count toward the machine's workspace.
    expect(meter.todayBytes(BOOTSTRAP_WORKSPACE_ID)).toBeGreaterThan(BIG)
  })

  it('carries a WebSocket upgrade (hot reload)', async () => {
    await connectMachine()
    const stream = await tunnels.openStream(machineId, NAME)
    if (!isStream(stream)) throw new Error(stream.message)
    const ws = new WebSocket(`ws://${NAME}.preview.example.com/hmr`, { createConnection: () => stream })
    await new Promise<void>((resolve, reject) => { ws.once('open', () => { resolve() }); ws.once('error', reject) })
    const reply = new Promise<string>(resolve => { ws.once('message', (d: Buffer) => { resolve(d.toString()) }) })
    ws.send('update')
    expect(await reply).toBe('echo update')
    ws.close()
  })

  it('refuses a name the machine does not serve', async () => {
    await connectMachine()
    const stream = await tunnels.openStream(machineId, OTHER)
    if (!isStream(stream)) throw new Error(stream.message)
    const err = await new Promise<TunnelResetError>(resolve => { stream.on('error', e => { resolve(e as TunnelResetError) }) })
    expect(err.code).toBe(RESET.notOpen)
    expect(lookups).toEqual([OTHER])
  })

  it('refuses malformed names, offline machines and connectors without preview support', async () => {
    expect(await tunnels.openStream(machineId, '../etc/passwd')).toMatchObject({ code: RELAY_ERROR.badRequest })
    expect(await tunnels.openStream(machineId, NAME)).toMatchObject({ code: RELAY_ERROR.machineOffline })
    await connectMachine({ previewGateway: false })
    expect(await tunnels.openStream(machineId, NAME)).toMatchObject({ code: RELAY_ERROR.connectorUpdateRequired })
    expect(tunnels.tunnelCount).toBe(0)
  })

  it('closes the tunnel with the machine connection', async () => {
    const connector = await connectMachine()
    const stream = await tunnels.openStream(machineId, NAME)
    if (!isStream(stream)) throw new Error(stream.message)
    await get(stream, '/')
    expect(tunnels.tunnelCount).toBe(1)
    connector.stop()
    await waitFor(() => tunnels.tunnelCount === 0)
  })

  it('closes the tunnel when the machine is revoked', async () => {
    await connectMachine()
    const stream = await tunnels.openStream(machineId, NAME)
    if (!isStream(stream)) throw new Error(stream.message)
    await get(stream, '/')
    hub.disconnectMachine(machineId, 'revoked')
    await waitFor(() => tunnels.tunnelCount === 0)
  })

  it('refuses a tunnel with a bad credential, or for a machine that is not connected', async () => {
    const dial = (secret: string) => new Promise<number>((resolve) => {
      const ws = new WebSocket(previewTunnelUrl(relayUrl))
      ws.on('open', () => { ws.send(JSON.stringify(envelope('hello', { machineId, machineSecret: secret }))) })
      ws.on('close', (code) => { resolve(code) })
    })
    expect(await dial('wrong')).toBe(4001)
    // Right credential, but no control connection: refused.
    expect(await dial(machineSecret)).toBe(4003)
    expect(tunnels.tunnelCount).toBe(0)
  })

  it('lets the connector close an idle tunnel', async () => {
    await connectMachine({ previewGateway: false })
    // A client on its own, with a short idle time, for a machine whose connector supports previews.
    hub.close()
    hub = new ConnectorHub(db)
    tunnels.close()
    tunnels = new PreviewTunnelHub(db, hub, { dialTimeoutMs: 2000 })
    connectors.splice(0).forEach(c => { c.stop() })
    await connectMachine()
    const client = new PreviewTunnelClient({
      relayUrl, machineId, machineSecret, idleMs: 100,
      lookup: async () => localPort,
    })
    client.ensure()
    await waitFor(() => tunnels.tunnelCount === 1)
    await waitFor(() => tunnels.tunnelCount === 0 && !client.active)
  })
})
