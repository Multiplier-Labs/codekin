/**
 * PreviewTunnelClient against a bare tunnel endpoint: replacing a tunnel the
 * relay no longer has, and dropping one whose relay went silent.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer } from 'http'
import type { Server } from 'http'
import type { AddressInfo } from 'net'
import { WebSocket, WebSocketServer } from 'ws'
import { PreviewTunnelClient } from './connector-preview.js'
import { envelope } from './relay-protocol.js'

function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (condition()) { clearInterval(timer); resolve() } else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('waitFor timeout')) }
    }, 10)
  })
}

describe('PreviewTunnelClient', () => {
  let server: Server
  let wss: WebSocketServer
  let relayUrl: string
  /** Tunnel sockets the endpoint accepted, in order. */
  let accepted: WebSocket[]
  /** Whether the endpoint answers pings (a relay that went away does not). */
  let answering: boolean
  const clients: PreviewTunnelClient[] = []

  beforeEach(async () => {
    accepted = []
    answering = true
    server = createServer()
    wss = new WebSocketServer({ server, autoPong: false })
    wss.on('connection', (ws) => {
      accepted.push(ws)
      ws.on('ping', (data) => { if (answering) ws.pong(data) })
      ws.once('message', () => { ws.send(JSON.stringify(envelope('hello_ack', {}))) })
    })
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
    relayUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close()
    for (const ws of wss.clients) ws.terminate()
    wss.close()
    await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  })

  function client(opts: { heartbeatMs?: number } = {}) {
    const statuses: string[] = []
    const c = new PreviewTunnelClient({
      relayUrl, machineId: 'm', machineSecret: 's', idleMs: 60_000,
      lookup: async () => null,
      onStatus: (status) => { statuses.push(status) },
      ...opts,
    })
    clients.push(c)
    return { c, statuses }
  }

  it('dials once while a tunnel is being opened', async () => {
    const { c, statuses } = client()
    c.ensure()
    c.ensure()
    await waitFor(() => statuses.includes('open'))
    expect(accepted).toHaveLength(1)
  })

  it('replaces an open tunnel when the relay asks for one', async () => {
    // The relay asks only when it has no tunnel: the one held here is stale.
    const { c, statuses } = client()
    c.ensure()
    await waitFor(() => statuses.includes('open'))
    const first = accepted[0]
    c.ensure()
    await waitFor(() => statuses.filter(s => s === 'open').length === 2)
    expect(accepted).toHaveLength(2)
    await waitFor(() => first.readyState === WebSocket.CLOSED)
    expect(c.active).toBe(true)
  })

  it('keeps a tunnel whose relay answers', async () => {
    const { c, statuses } = client({ heartbeatMs: 40 })
    c.ensure()
    await waitFor(() => statuses.includes('open'))
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(c.active).toBe(true)
    expect(statuses).not.toContain('closed')
  })

  it('drops a tunnel whose relay went silent, so the next request redials', async () => {
    const { c, statuses } = client({ heartbeatMs: 40 })
    c.ensure()
    await waitFor(() => statuses.includes('open'))
    answering = false
    await waitFor(() => !c.active)
    expect(statuses).toContain('closed')
    answering = true
    c.ensure()
    await waitFor(() => statuses.filter(s => s === 'open').length === 2)
    expect(accepted).toHaveLength(2)
  })
})
