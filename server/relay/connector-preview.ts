/**
 * The connector's end of the preview tunnel (preview-tunnel.ts).
 *
 * When the relay asks, the connector dials PREVIEW_TUNNEL_PATH with the
 * machine credential. Each stream the relay opens names a preview; the
 * connector asks the local Codekin server which loopback port serves that
 * preview through the relay, and pipes the stream to it. The relay never
 * chooses a port: a name the local server doesn't know is refused, and
 * nothing is ever connected to but 127.0.0.1 on the port the server gave.
 *
 * The tunnel closes after TUNNEL_IDLE_MS without streams, and whenever the
 * control connection ends.
 */

import net from 'net'
import WebSocket from 'ws'
import { messageBuffer, PreviewTunnel, PREVIEW_TUNNEL_PATH, RESET, TUNNEL_IDLE_MS, TUNNEL_MAX_FRAME_BYTES } from './preview-tunnel.js'
import type { TunnelStream } from './preview-tunnel.js'
import { envelope, parseEnvelope } from './relay-protocol.js'
import type { FetchLike, LocalServerTarget } from './connector-proxy.js'

/** How long a local answer about a preview name is reused. */
const LOOKUP_CACHE_MS = 5_000
/** How long the local listener may take to accept a connection. */
const LOCAL_CONNECT_TIMEOUT_MS = 5_000
/** How long the relay may take to acknowledge the tunnel hello. */
const ACK_TIMEOUT_MS = 10_000

/** Which loopback port serves a preview name through the relay, or null when none does. */
export type PreviewLookup = (name: string) => Promise<number | null>

/** The local server's local route for that question (slice 4 of the preview gateway). */
export function previewGatewayLookupPath(name: string): string {
  return `/api/previews/gateway/${encodeURIComponent(name)}`
}

/**
 * Ask the local Codekin server, with the machine's token, and cache answers
 * briefly: a page load opens dozens of streams for one name.
 */
export function localPreviewLookup(target: LocalServerTarget, fetchImpl: FetchLike = fetch, now: () => number = Date.now): PreviewLookup {
  const cache = new Map<string, { port: number | null; at: number }>()
  return async (name) => {
    const hit = cache.get(name)
    if (hit && now() - hit.at < LOOKUP_CACHE_MS) return hit.port
    let port: number | null = null
    try {
      const res = await fetchImpl(`${target.origin}${previewGatewayLookupPath(name)}`, {
        headers: { Accept: 'application/json', ...(target.authToken ? { Authorization: `Bearer ${target.authToken}` } : {}) },
        redirect: 'manual',
        signal: AbortSignal.timeout(LOCAL_CONNECT_TIMEOUT_MS),
      })
      if (res.ok) {
        const body = await res.json() as { port?: unknown }
        if (typeof body.port === 'number' && Number.isInteger(body.port) && body.port > 0 && body.port < 65536) port = body.port
      }
    } catch {
      port = null
    }
    if (cache.size > 256) cache.clear()
    cache.set(name, { port, at: now() })
    return port
  }
}

/** The relay origin's tunnel endpoint, as a WebSocket URL. */
export function previewTunnelUrl(relayUrl: string): string {
  const url = new URL(relayUrl)
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
  url.pathname = PREVIEW_TUNNEL_PATH
  url.search = ''
  return url.toString()
}

export interface PreviewTunnelClientOptions {
  relayUrl: string
  machineId: string
  machineSecret: string
  lookup: PreviewLookup
  /** Opens the local connection (tests replace it). */
  connect?: (port: number) => net.Socket
  idleMs?: number
  onStatus?: (status: 'open' | 'closed' | 'refused', detail?: string) => void
}

export class PreviewTunnelClient {
  private socket: WebSocket | null = null
  private tunnel: PreviewTunnel | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly opts: PreviewTunnelClientOptions) {}

  /** Whether a tunnel is open or being opened. */
  get active(): boolean {
    return this.socket !== null
  }

  /** Dial the tunnel unless one is open or opening. */
  ensure(): void {
    if (this.socket) return
    const socket = new WebSocket(previewTunnelUrl(this.opts.relayUrl), { maxPayload: TUNNEL_MAX_FRAME_BYTES })
    this.socket = socket
    let acked = false
    const ackTimer = setTimeout(() => { if (!acked) socket.terminate() }, ACK_TIMEOUT_MS)
    ackTimer.unref()

    const onAck = (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (isBinary) { socket.close(1008, 'expected hello_ack'); return }
      const msg = parseEnvelope(messageBuffer(data).toString('utf-8'))
      socket.off('message', onAck)
      clearTimeout(ackTimer)
      if (msg?.kind !== 'hello_ack') {
        const code = (msg?.payload as { code?: unknown } | undefined)?.code
        this.opts.onStatus?.('refused', typeof code === 'string' ? code : 'no hello_ack')
        socket.close(1000, 'refused')
        return
      }
      acked = true
      this.tunnel = new PreviewTunnel(socket, {
        onStream: (stream, open) => { this.serve(stream, open.name) },
        onClose: () => { this.tunnel = null },
      })
      this.opts.onStatus?.('open')
      this.armIdle()
    }

    socket.on('open', () => {
      socket.send(JSON.stringify(envelope('hello', { machineId: this.opts.machineId, machineSecret: this.opts.machineSecret })))
    })
    socket.on('message', onAck)
    socket.on('close', () => {
      clearTimeout(ackTimer)
      if (this.socket === socket) {
        this.socket = null
        this.tunnel = null
        this.clearIdle()
        this.opts.onStatus?.('closed')
      }
    })
    socket.on('error', () => { /* close follows */ })
  }

  close(): void {
    this.clearIdle()
    const socket = this.socket
    this.socket = null
    this.tunnel?.close(1000, 'connector closed the tunnel')
    this.tunnel = null
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.close(1000, 'connector closed the tunnel')
  }

  private serve(stream: TunnelStream, name: string): void {
    this.clearIdle()
    stream.once('close', () => { this.armIdle() })
    void this.opts.lookup(name).then((port) => {
      if (stream.destroyed) return
      if (port === null) { stream.reset(RESET.notOpen); return }
      const local = (this.opts.connect ?? defaultConnect)(port)
      const timer = setTimeout(() => { local.destroy(); stream.reset(RESET.localUnreachable) }, LOCAL_CONNECT_TIMEOUT_MS)
      local.once('connect', () => {
        clearTimeout(timer)
        stream.pipe(local)
        local.pipe(stream)
      })
      local.on('error', () => {
        clearTimeout(timer)
        stream.reset(RESET.localUnreachable)
      })
      local.on('close', () => { if (!stream.destroyed && !stream.writableEnded) stream.end() })
      stream.on('error', () => { local.destroy() })
      stream.on('close', () => { local.destroy() })
    }, () => { stream.reset(RESET.notOpen) })
  }

  private armIdle(): void {
    if (!this.tunnel || this.tunnel.size > 0) return
    this.clearIdle()
    this.idleTimer = setTimeout(() => {
      if (this.tunnel && this.tunnel.size === 0) this.close()
    }, this.opts.idleMs ?? TUNNEL_IDLE_MS)
    this.idleTimer.unref()
  }

  private clearIdle(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }
  }
}

function defaultConnect(port: number): net.Socket {
  return net.connect({ host: '127.0.0.1', port })
}
