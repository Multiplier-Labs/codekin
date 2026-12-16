/**
 * Preview tunnel: many byte streams over one WebSocket between the relay and
 * a connector, carrying live Canvas previews served through the relay.
 *
 * The relay opens a stream per HTTP request (or WebSocket upgrade) to a
 * preview; the connector pipes it to that preview's listener on the machine.
 * Preview bytes never share the session socket, so a dev server loading
 * hundreds of files can't hold up chat.
 *
 * Frames are binary: type (u8), stream id (u32, big-endian), payload. Each
 * direction of each stream has its own credit: a sender never has more than
 * TUNNEL_WINDOW_BYTES unacknowledged, so one large response can't hold up the
 * others or grow either end's buffers without bound.
 */

import { Duplex } from 'stream'
import WebSocket from 'ws'

/** Where connectors dial the tunnel. */
export const PREVIEW_TUNNEL_PATH = '/relay/preview-tunnel'

/** A preview's name: the first label of its hostname on the preview domain. */
export const PREVIEW_NAME_PATTERN = /^[a-z0-9]{20}$/

/** Credit each direction of a stream starts with. */
export const TUNNEL_WINDOW_BYTES = 256 * 1024
/** Largest DATA payload. */
export const TUNNEL_MAX_CHUNK_BYTES = 64 * 1024
/** Largest tunnel message either end accepts. */
export const TUNNEL_MAX_FRAME_BYTES = TUNNEL_MAX_CHUNK_BYTES + 1024
/** Streams one machine's tunnel may carry at once. */
export const MAX_TUNNEL_STREAMS = 64
/** A tunnel with no streams for this long is closed by the connector. */
export const TUNNEL_IDLE_MS = 60_000

export const FRAME = { open: 1, data: 2, end: 3, reset: 4, window: 5 } as const
export type FrameType = (typeof FRAME)[keyof typeof FRAME]

/** Why a stream was reset. Carried in RESET frames; anything else reads as `protocol`. */
export const RESET = {
  /** No open preview by that name on the machine. */
  notOpen: 'not_open',
  /** The preview's listener didn't accept the connection. */
  localUnreachable: 'local_unreachable',
  /** The tunnel already carries MAX_TUNNEL_STREAMS streams. */
  limit: 'limit',
  /** The peer broke the protocol (overran its credit, sent garbage). */
  protocol: 'protocol',
  /** One side gave up on the stream (client gone, timeout). */
  closed: 'closed',
} as const
export type ResetCode = (typeof RESET)[keyof typeof RESET]

const RESET_CODES: ReadonlySet<string> = new Set(Object.values(RESET))

export interface TunnelFrame {
  type: FrameType
  id: number
  payload: Buffer
}

export function encodeFrame(type: FrameType, id: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(5)
  header.writeUInt8(type, 0)
  header.writeUInt32BE(id, 1)
  return payload.length ? Buffer.concat([header, payload]) : header
}

export function decodeFrame(buf: Buffer): TunnelFrame | null {
  if (buf.length < 5 || buf.length > TUNNEL_MAX_FRAME_BYTES) return null
  const type = buf.readUInt8(0)
  if (type < FRAME.open || type > FRAME.window) return null
  const id = buf.readUInt32BE(1)
  if (id === 0) return null
  return { type: type as FrameType, id, payload: buf.subarray(5) }
}

/** A WebSocket message as one Buffer, whatever shape `ws` delivered it in. */
export function messageBuffer(data: Buffer | ArrayBuffer | Buffer[]): Buffer {
  return Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)
}

function jsonPayload(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), 'utf-8')
}

function readJson(payload: Buffer): Record<string, unknown> | null {
  try {
    const v = JSON.parse(payload.toString('utf-8')) as unknown
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null
  } catch {
    return null
  }
}

/** A stream the peer reset, or that was reset here. */
export class TunnelResetError extends Error {
  constructor(readonly code: ResetCode) {
    super(`preview stream reset: ${code}`)
  }
}

/** What a stream's OPEN carries. */
export interface StreamOpenPayload {
  name: string
}

/**
 * One stream of a tunnel, as a Node Duplex: write to send bytes to the peer,
 * read what the peer sent. `end()` half-closes; `reset()` abandons it.
 */
export class TunnelStream extends Duplex {
  /** Bytes this side may still send. */
  private sendCredit = TUNNEL_WINDOW_BYTES
  /** Bytes the peer may still send before it is over its credit. */
  private recvAllowance = TUNNEL_WINDOW_BYTES
  /** Received bytes not yet given back to the peer as credit. */
  private owed = 0
  private pendingWrite: { chunk: Buffer; cb: (err?: Error | null) => void } | null = null
  private sentEnd = false
  private gotEnd = false
  private resetSent = false

  constructor(readonly id: number, private readonly tunnel: PreviewTunnel) {
    super({ allowHalfOpen: true })
    // A reset arrives as an 'error' (TunnelResetError). Streams outlive their
    // consumers' listeners (a tunnel can close while a lookup is pending), so
    // an unobserved reset must not throw.
    this.on('error', () => { /* see above */ })
  }

  /** Abandon the stream and tell the peer why. */
  reset(code: ResetCode = RESET.closed): void {
    if (this.destroyed) return
    this.sendReset(code)
    this.destroy(new TunnelResetError(code))
  }

  // --- from the tunnel ---

  /** @internal */
  receiveData(chunk: Buffer): void {
    if (this.gotEnd) { this.reset(RESET.protocol); return }
    this.recvAllowance -= chunk.length
    if (this.recvAllowance < 0) { this.reset(RESET.protocol); return }
    this.owed += chunk.length
    // Give credit back once the reader keeps up; a full buffer waits for _read.
    if (this.push(chunk)) this.grant(false)
  }

  /** @internal */
  receiveEnd(): void {
    if (this.gotEnd) return
    this.gotEnd = true
    this.push(null)
    this.settleIfDone()
  }

  /** @internal */
  receiveWindow(bytes: number): void {
    if (bytes <= 0 || this.sendCredit + bytes > TUNNEL_WINDOW_BYTES) { this.reset(RESET.protocol); return }
    this.sendCredit += bytes
    this.flush()
  }

  /** @internal The peer reset it, or the tunnel went away. */
  receiveReset(code: ResetCode): void {
    this.resetSent = true
    this.destroy(new TunnelResetError(code))
  }

  // --- Duplex ---

  override _write(chunk: Buffer, _encoding: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.pendingWrite = { chunk, cb }
    this.flush()
  }

  override _final(cb: (err?: Error | null) => void): void {
    this.sentEnd = true
    this.tunnel.send(FRAME.end, this.id)
    this.settleIfDone()
    cb()
  }

  override _read(): void {
    this.grant(true)
  }

  override _destroy(err: Error | null, cb: (err: Error | null) => void): void {
    if (!(this.sentEnd && this.gotEnd)) this.sendReset(RESET.closed)
    const pending = this.pendingWrite
    this.pendingWrite = null
    pending?.cb(err ?? new TunnelResetError(RESET.closed))
    this.tunnel.forget(this)
    cb(err)
  }

  private flush(): void {
    while (this.pendingWrite && this.sendCredit > 0) {
      const { chunk, cb } = this.pendingWrite
      const n = Math.min(chunk.length, this.sendCredit, TUNNEL_MAX_CHUNK_BYTES)
      if (!this.tunnel.send(FRAME.data, this.id, chunk.subarray(0, n))) {
        this.pendingWrite = null
        cb(new TunnelResetError(RESET.closed))
        return
      }
      this.sendCredit -= n
      if (n === chunk.length) {
        this.pendingWrite = null
        cb()
      } else {
        this.pendingWrite.chunk = chunk.subarray(n)
      }
    }
  }

  /** Return credit for what the reader took. Small amounts wait unless the reader asked for more. */
  private grant(reading: boolean): void {
    if (this.owed === 0 || this.destroyed) return
    if (!reading && this.owed < TUNNEL_WINDOW_BYTES / 4) return
    const bytes = this.owed
    this.owed = 0
    this.recvAllowance += bytes
    const payload = Buffer.alloc(4)
    payload.writeUInt32BE(bytes, 0)
    this.tunnel.send(FRAME.window, this.id, payload)
  }

  private sendReset(code: ResetCode): void {
    if (this.resetSent) return
    this.resetSent = true
    this.tunnel.send(FRAME.reset, this.id, jsonPayload({ code }))
  }

  private settleIfDone(): void {
    if (this.sentEnd && this.gotEnd) this.tunnel.forget(this)
  }
}

export interface PreviewTunnelOptions {
  /**
   * The connector's side: a stream the relay opened. Without it (the relay's
   * side), an OPEN from the peer is a protocol error.
   */
  onStream?: (stream: TunnelStream, open: StreamOpenPayload) => void
  /** Every message sent or received, for metering. */
  onTraffic?: (direction: 'in' | 'out', bytes: number) => void
  /** The socket closed; every stream has been reset. */
  onClose?: () => void
  /** Streams open at once; more are refused. Defaults to MAX_TUNNEL_STREAMS. */
  maxStreams?: number
}

/**
 * The stream multiplexer over one authenticated WebSocket. Text messages are
 * ignored (the relay's meter keeps an idle socket alive with them); malformed
 * binary messages close the socket.
 */
export class PreviewTunnel {
  private streams = new Map<number, TunnelStream>()
  private nextId = 1
  private closed = false

  constructor(private readonly socket: WebSocket, private readonly opts: PreviewTunnelOptions = {}) {
    socket.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (!isBinary) return
      const buf = messageBuffer(data)
      this.opts.onTraffic?.('in', buf.length)
      this.receive(buf)
    })
    socket.on('close', () => { this.shutdown() })
    socket.on('error', () => { /* close follows */ })
  }

  /** Streams open now. */
  get size(): number {
    return this.streams.size
  }

  get isOpen(): boolean {
    return !this.closed && this.socket.readyState === WebSocket.OPEN
  }

  /** Open a stream to the peer (relay side). Null when the tunnel is closed or full. */
  open(payload: StreamOpenPayload): TunnelStream | null {
    if (!this.isOpen) return null
    if (this.streams.size >= (this.opts.maxStreams ?? MAX_TUNNEL_STREAMS)) return null
    const id = this.nextId
    this.nextId = this.nextId >= 0xffffffff ? 1 : this.nextId + 1
    const stream = new TunnelStream(id, this)
    this.streams.set(id, stream)
    this.send(FRAME.open, id, jsonPayload(payload))
    return stream
  }

  close(code = 1000, reason = 'tunnel closed'): void {
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) this.socket.close(code, reason)
    this.shutdown()
  }

  /** @internal */
  send(type: FrameType, id: number, payload?: Buffer): boolean {
    if (!this.isOpen) return false
    const frame = encodeFrame(type, id, payload)
    this.socket.send(frame)
    this.opts.onTraffic?.('out', frame.length)
    return true
  }

  /** @internal */
  forget(stream: TunnelStream): void {
    if (this.streams.get(stream.id) === stream) this.streams.delete(stream.id)
  }

  private receive(buf: Buffer): void {
    const frame = decodeFrame(buf)
    if (!frame) { this.close(1008, 'malformed tunnel frame'); return }
    const stream = this.streams.get(frame.id)
    switch (frame.type) {
      case FRAME.open: {
        if (!this.opts.onStream || stream) { this.close(1008, 'unexpected stream open'); return }
        const open = readJson(frame.payload)
        const name = open?.name
        const accepted = new TunnelStream(frame.id, this)
        if (typeof name !== 'string' || !PREVIEW_NAME_PATTERN.test(name)) { accepted.reset(RESET.protocol); return }
        if (this.streams.size >= (this.opts.maxStreams ?? MAX_TUNNEL_STREAMS)) { accepted.reset(RESET.limit); return }
        this.streams.set(frame.id, accepted)
        this.opts.onStream(accepted, { name })
        return
      }
      case FRAME.data:
        // Data for a stream reset here may still be in flight: drop it.
        stream?.receiveData(frame.payload)
        return
      case FRAME.end:
        stream?.receiveEnd()
        return
      case FRAME.window:
        if (frame.payload.length !== 4) { this.close(1008, 'malformed window frame'); return }
        stream?.receiveWindow(frame.payload.readUInt32BE(0))
        return
      case FRAME.reset: {
        const code = readJson(frame.payload)?.code
        stream?.receiveReset(typeof code === 'string' && RESET_CODES.has(code) ? code as ResetCode : RESET.protocol)
        return
      }
    }
  }

  private shutdown(): void {
    if (this.closed) return
    this.closed = true
    for (const stream of [...this.streams.values()]) stream.receiveReset(RESET.closed)
    this.streams.clear()
    this.opts.onClose?.()
  }
}
