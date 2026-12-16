/** The preview tunnel's framing and stream multiplexing, over a real WebSocket pair. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer } from 'http'
import type { Server } from 'http'
import type { AddressInfo } from 'net'
import { WebSocket, WebSocketServer } from 'ws'
import {
  decodeFrame, encodeFrame, FRAME, PreviewTunnel, RESET, TUNNEL_MAX_CHUNK_BYTES, TUNNEL_WINDOW_BYTES, TunnelResetError,
} from './preview-tunnel.js'
import type { TunnelStream } from './preview-tunnel.js'

const NAME = 'abcdefghij0123456789'

function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (condition()) { clearInterval(timer); resolve() } else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('waitFor timeout')) }
    }, 10)
  })
}

function collect(stream: TunnelStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    stream.on('data', (c: Buffer) => chunks.push(c))
    stream.on('end', () => { resolve(Buffer.concat(chunks)) })
    stream.on('error', reject)
  })
}

describe('tunnel frames', () => {
  it('round-trips type, id and payload, and rejects malformed frames', () => {
    const frame = decodeFrame(encodeFrame(FRAME.data, 7, Buffer.from('hi')))
    expect(frame).toMatchObject({ type: FRAME.data, id: 7 })
    expect(frame?.payload.toString()).toBe('hi')
    expect(decodeFrame(Buffer.from([2, 0, 0]))).toBeNull()
    expect(decodeFrame(encodeFrame(FRAME.data, 0))).toBeNull()
    expect(decodeFrame(Buffer.from([9, 0, 0, 0, 1]))).toBeNull()
    expect(decodeFrame(Buffer.alloc(TUNNEL_MAX_CHUNK_BYTES + 2048, 2))).toBeNull()
  })
})

describe('PreviewTunnel', () => {
  let server: Server
  let wss: WebSocketServer
  let relay: PreviewTunnel
  let connector: PreviewTunnel
  let accepted: Array<{ stream: TunnelStream; name: string }>
  let relaySocket: WebSocket
  let connectorSocket: WebSocket

  /** A relay tunnel (opens streams) and a connector tunnel (accepts them), echoing by default. */
  async function pair(onStream?: (stream: TunnelStream, name: string) => void, maxStreams?: number): Promise<void> {
    accepted = []
    server = createServer()
    wss = new WebSocketServer({ server })
    const serverSide = new Promise<WebSocket>(resolve => { wss.once('connection', resolve) })
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
    connectorSocket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`)
    await new Promise<void>(resolve => { connectorSocket.once('open', () => { resolve() }) })
    relaySocket = await serverSide
    relay = new PreviewTunnel(relaySocket, { maxStreams })
    connector = new PreviewTunnel(connectorSocket, {
      maxStreams,
      onStream: (stream, open) => {
        accepted.push({ stream, name: open.name })
        if (onStream) onStream(stream, open.name)
        else stream.pipe(stream)
      },
    })
  }

  beforeEach(() => { accepted = [] })

  afterEach(async () => {
    relay.close()
    connector.close()
    wss.close()
    await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  })

  it('carries bytes both ways and ends cleanly', async () => {
    await pair()
    const stream = relay.open({ name: NAME })!
    const echoed = collect(stream)
    stream.end('hello tunnel')
    expect((await echoed).toString()).toBe('hello tunnel')
    expect(accepted[0].name).toBe(NAME)
    await waitFor(() => relay.size === 0 && connector.size === 0)
  })

  it('moves more than a window of data without either side overrunning its credit', async () => {
    await pair()
    const stream = relay.open({ name: NAME })!
    const payload = Buffer.alloc(TUNNEL_WINDOW_BYTES * 8 + 123)
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251
    const echoed = collect(stream)
    stream.end(payload)
    expect((await echoed).equals(payload)).toBe(true)
  })

  it('holds the sender back while the reader is paused', async () => {
    let peer: TunnelStream | null = null
    await pair((stream) => { peer = stream; stream.pause() })
    const stream = relay.open({ name: NAME })!
    let flushed = false
    stream.write(Buffer.alloc(TUNNEL_WINDOW_BYTES * 3), () => { flushed = true })
    await waitFor(() => peer !== null && peer.readableLength >= TUNNEL_WINDOW_BYTES)
    await new Promise(r => setTimeout(r, 100))
    // The receiver holds one window; the rest waits on the sender's side.
    expect(peer!.readableLength).toBeLessThanOrEqual(TUNNEL_WINDOW_BYTES)
    expect(flushed).toBe(false)
    peer!.resume()
    await waitFor(() => flushed)
  })

  it('resets a stream on both ends', async () => {
    let peerError: Error | null = null
    await pair((stream) => { stream.on('error', (err) => { peerError = err }) })
    const stream = relay.open({ name: NAME })!
    await waitFor(() => accepted.length === 1)
    stream.on('error', () => { /* expected */ })
    stream.reset(RESET.closed)
    await waitFor(() => peerError !== null)
    expect(peerError).toBeInstanceOf(TunnelResetError)
    expect((peerError as unknown as TunnelResetError).code).toBe(RESET.closed)
    await waitFor(() => connector.size === 0 && relay.size === 0)
  })

  it('tells the opener why the other side refused', async () => {
    await pair((stream) => { stream.reset(RESET.notOpen) })
    const stream = relay.open({ name: NAME })!
    const err = await new Promise<TunnelResetError>(resolve => { stream.on('error', e => { resolve(e as TunnelResetError) }) })
    expect(err.code).toBe(RESET.notOpen)
  })

  it('refuses streams past the limit, and malformed names', async () => {
    await pair(undefined, 1)
    const first = relay.open({ name: NAME })!
    expect(relay.open({ name: NAME })).toBeNull()
    await waitFor(() => accepted.length === 1)
    first.on('error', () => { /* closed below */ })

    // A peer that opens anyway (another implementation) is refused by the acceptor.
    const extraId = 99
    const reset = new Promise<string>(resolve => {
      relaySocket.on('message', (data: Buffer) => {
        const frame = decodeFrame(data)
        if (frame?.id === extraId && frame.type === FRAME.reset) resolve((JSON.parse(frame.payload.toString()) as { code: string }).code)
      })
    })
    relaySocket.send(encodeFrame(FRAME.open, extraId, Buffer.from(JSON.stringify({ name: NAME }))))
    expect(await reset).toBe(RESET.limit)

    const badId = 100
    const badReset = new Promise<string>(resolve => {
      relaySocket.on('message', (data: Buffer) => {
        const frame = decodeFrame(data)
        if (frame?.id === badId && frame.type === FRAME.reset) resolve((JSON.parse(frame.payload.toString()) as { code: string }).code)
      })
    })
    relaySocket.send(encodeFrame(FRAME.open, badId, Buffer.from(JSON.stringify({ name: '../../etc' }))))
    expect(await badReset).toBe(RESET.protocol)
    expect(accepted).toHaveLength(1)
  })

  it('resets a stream whose peer sends past its credit', async () => {
    let peerError: TunnelResetError | null = null
    await pair((stream) => { stream.pause(); stream.on('error', (err) => { peerError = err as TunnelResetError }) })
    const stream = relay.open({ name: NAME })!
    stream.on('error', () => { /* reset by the peer */ })
    await waitFor(() => accepted.length === 1)
    // Bypass the stream's own accounting: a window and one byte more.
    for (let sent = 0; sent <= TUNNEL_WINDOW_BYTES; sent += TUNNEL_MAX_CHUNK_BYTES) {
      relaySocket.send(encodeFrame(FRAME.data, stream.id, Buffer.alloc(TUNNEL_MAX_CHUNK_BYTES)))
    }
    await waitFor(() => peerError !== null)
    expect(peerError!.code).toBe(RESET.protocol)
  })

  it('refuses an OPEN on the opening side and closes on malformed frames', async () => {
    await pair()
    const closed = new Promise<number>(resolve => { relaySocket.once('close', (code) => { resolve(code) }) })
    connectorSocket.send(encodeFrame(FRAME.open, 5, Buffer.from(JSON.stringify({ name: NAME }))))
    expect(await closed).toBe(1008)
  })

  it('resets every stream when the socket goes away', async () => {
    await pair(() => { /* hold it open */ })
    const stream = relay.open({ name: NAME })!
    await waitFor(() => accepted.length === 1)
    const failed = new Promise<TunnelResetError>(resolve => { stream.on('error', e => { resolve(e as TunnelResetError) }) })
    connectorSocket.terminate()
    expect((await failed).code).toBe(RESET.closed)
    expect(relay.isOpen).toBe(false)
    expect(relay.open({ name: NAME })).toBeNull()
  })

  it('ignores text messages', async () => {
    await pair()
    relaySocket.send('{"version":1,"kind":"pong","payload":{}}')
    const stream = relay.open({ name: NAME })!
    const echoed = collect(stream)
    stream.end('still fine')
    expect((await echoed).toString()).toBe('still fine')
  })
})
