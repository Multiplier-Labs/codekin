/**
 * The relay's end of preview tunnels (preview-tunnel.ts): accepts connectors
 * at PREVIEW_TUNNEL_PATH, authenticates them with the machine credential, and
 * opens streams to a machine's previews for the preview listener.
 *
 * A connector dials its tunnel only when the relay asks (an `event` on its
 * control socket) and closes it when idle, so machines without live previews
 * hold no second socket. A tunnel lives only as long as the machine's
 * control connection: when that ends, is replaced or is revoked, the tunnel
 * is closed too.
 */

import type Database from 'better-sqlite3'
import WebSocket from 'ws'
import type { ConnectorHub } from './connector-hub.js'
import { verifyMachineCredential } from './pairing.js'
import { messageBuffer, PreviewTunnel, PREVIEW_NAME_PATTERN } from './preview-tunnel.js'
import type { TunnelStream } from './preview-tunnel.js'
import { envelope, parseEnvelope, RELAY_ERROR } from './relay-protocol.js'
import type { RelayError } from './relay-protocol.js'
import { meterFrame } from './usage-meter.js'
import type { UsageMeter } from './usage-meter.js'

const CLOSE_AUTH_FAILED = 4001
const CLOSE_MACHINE_GONE = 4002
const CLOSE_REFUSED = 4003
const CLOSE_REPLACED = 4009

/** A tunnel socket that hasn't sent hello within this window is dropped. */
const HELLO_TIMEOUT_MS = 5_000
/** How long a stream request waits for the connector to dial. */
const DIAL_TIMEOUT_MS = 10_000
/** Pings keep the socket's liveness known; one missed pong closes it. */
const HEARTBEAT_MS = 30_000

/** The tunnel hello: the same machine credential as /relay/connector. */
export interface PreviewTunnelHello {
  machineId: string
  machineSecret: string
}

export interface PreviewTunnelHubOptions {
  meter?: UsageMeter
  dialTimeoutMs?: number
  helloTimeoutMs?: number
  heartbeatMs?: number
}

interface OpenTunnel {
  tunnel: PreviewTunnel
  socket: WebSocket
  alive: boolean
}

export class PreviewTunnelHub {
  private tunnels = new Map<string, OpenTunnel>()
  private waiters = new Map<string, Set<() => void>>()
  private heartbeat: ReturnType<typeof setInterval>
  private unsubscribe: () => void

  constructor(
    private readonly db: Database.Database,
    private readonly connectors: ConnectorHub,
    private readonly opts: PreviewTunnelHubOptions = {},
  ) {
    this.unsubscribe = connectors.onMachineGone(machineId => { this.drop(machineId, CLOSE_MACHINE_GONE, 'machine disconnected') })
    this.heartbeat = setInterval(() => { this.checkLiveness() }, opts.heartbeatMs ?? HEARTBEAT_MS)
    this.heartbeat.unref()
  }

  /** Tunnels open now (health and tests). */
  get tunnelCount(): number {
    return this.tunnels.size
  }

  /** Wire up a fresh tunnel socket: first a hello, then binary tunnel frames. */
  handleConnection(socket: WebSocket): void {
    const timer = setTimeout(() => { socket.close(CLOSE_AUTH_FAILED, 'hello timeout') }, this.opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS)
    const onHello = (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      socket.off('message', onHello)
      clearTimeout(timer)
      const hello = isBinary ? null : parseHello(messageBuffer(data).toString('utf-8'))
      if (!hello || !verifyMachineCredential(this.db, hello.machineId, hello.machineSecret)) {
        socket.close(CLOSE_AUTH_FAILED, 'invalid machine credential')
        return
      }
      const refusal = this.connectors.previewRefusal(hello.machineId)
      if (refusal) {
        socket.send(JSON.stringify(envelope('error', refusal)))
        socket.close(CLOSE_REFUSED, refusal.code)
        return
      }
      socket.send(JSON.stringify(envelope('hello_ack', {})))
      this.attach(hello.machineId, socket)
    }
    socket.on('message', onHello)
    socket.on('close', () => { clearTimeout(timer) })
    socket.on('error', () => { /* close follows */ })
  }

  /**
   * A stream to one of a machine's previews, asking its connector to dial the
   * tunnel first when it has none. Never rejects: refusals come back as a
   * RelayError.
   */
  async openStream(machineId: string, name: string): Promise<TunnelStream | RelayError> {
    if (!PREVIEW_NAME_PATTERN.test(name)) return { code: RELAY_ERROR.badRequest, message: 'Malformed preview name' }
    const refusal = this.connectors.previewRefusal(machineId)
    if (refusal) return refusal
    let open = this.tunnels.get(machineId)
    if (!open?.tunnel.isOpen) {
      if (!await this.dial(machineId)) return { code: RELAY_ERROR.timeout, message: 'The computer did not open its preview connection' }
      open = this.tunnels.get(machineId)
    }
    const stream = open?.tunnel.open({ name })
    if (!stream) return { code: RELAY_ERROR.tooManyChannels, message: 'This computer is serving too many preview requests' }
    return stream
  }

  close(): void {
    clearInterval(this.heartbeat)
    this.unsubscribe()
    for (const machineId of [...this.tunnels.keys()]) this.drop(machineId, 1001, 'server shutting down')
    for (const waiters of this.waiters.values()) for (const wake of waiters) wake()
    this.waiters.clear()
  }

  private attach(machineId: string, socket: WebSocket): void {
    const existing = this.tunnels.get(machineId)
    if (existing) existing.tunnel.close(CLOSE_REPLACED, 'replaced by new tunnel')
    const workspaceId = this.connectors.workspaceOf(machineId)
    const meter = this.opts.meter
    const entry: OpenTunnel = {
      socket,
      alive: true,
      tunnel: new PreviewTunnel(socket, {
        // Preview bytes count toward the workspace like any relayed traffic.
        // Incoming frames go through the meter's pause, which holds back every
        // stream on this tunnel and so the dev server behind it.
        onTraffic: (direction, bytes) => {
          if (!meter || !workspaceId) return
          if (direction === 'in') meterFrame(meter, socket, workspaceId, 'm2b', bytes)
          else meter.record(workspaceId, 'b2m', bytes, socket)
        },
        onClose: () => { if (this.tunnels.get(machineId) === entry) this.tunnels.delete(machineId) },
      }),
    }
    socket.on('pong', () => { entry.alive = true })
    this.tunnels.set(machineId, entry)
    const waiters = this.waiters.get(machineId)
    this.waiters.delete(machineId)
    for (const wake of waiters ?? []) wake()
  }

  /** Ask the connector to dial and wait for its tunnel. One request covers every waiter. */
  private dial(machineId: string): Promise<boolean> {
    return new Promise((resolve) => {
      let waiters = this.waiters.get(machineId)
      const first = !waiters
      if (!waiters) {
        waiters = new Set()
        this.waiters.set(machineId, waiters)
      }
      const set = waiters
      const timer = setTimeout(() => {
        set.delete(wake)
        if (set.size === 0 && this.waiters.get(machineId) === set) this.waiters.delete(machineId)
        resolve(false)
      }, this.opts.dialTimeoutMs ?? DIAL_TIMEOUT_MS)
      timer.unref()
      const wake = () => {
        clearTimeout(timer)
        resolve(this.tunnels.get(machineId)?.tunnel.isOpen === true)
      }
      set.add(wake)
      if (first && !this.connectors.requestPreviewTunnel(machineId)) {
        this.waiters.delete(machineId)
        for (const w of set) w()
      }
    })
  }

  private drop(machineId: string, code: number, reason: string): void {
    const open = this.tunnels.get(machineId)
    if (!open) return
    this.tunnels.delete(machineId)
    open.tunnel.close(code, reason)
  }

  private checkLiveness(): void {
    for (const [machineId, open] of this.tunnels) {
      if (!open.alive) {
        this.tunnels.delete(machineId)
        open.socket.terminate()
        continue
      }
      open.alive = false
      if (open.socket.readyState === WebSocket.OPEN) open.socket.ping()
    }
  }
}

function parseHello(text: string): PreviewTunnelHello | null {
  const msg = parseEnvelope(text)
  if (msg?.kind !== 'hello' || typeof msg.payload !== 'object' || msg.payload === null) return null
  const { machineId, machineSecret } = msg.payload as Partial<PreviewTunnelHello>
  if (typeof machineId !== 'string' || machineId.length === 0 || machineId.length > 200) return null
  if (typeof machineSecret !== 'string' || machineSecret.length === 0 || machineSecret.length > 1024) return null
  return { machineId, machineSecret }
}
