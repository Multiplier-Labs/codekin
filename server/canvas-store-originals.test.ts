/** Tests for CanvasStore originals: files kept with a revision to download as they are. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createHash } from 'crypto'
import { mkdtempSync, readdirSync, rmSync, existsSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { CANVAS_LIMITS, CanvasStore } from './canvas-store.js'

let root: string
let files: string
let store: CanvasStore
const limits = CANVAS_LIMITS as { -readonly [K in keyof typeof CANVAS_LIMITS]: number }
const saved = { ...CANVAS_LIMITS }

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'canvas-originals-'))
  files = mkdtempSync(path.join(tmpdir(), 'canvas-originals-src-'))
  store = new CanvasStore(root)
})
afterEach(() => {
  Object.assign(limits, saved)
  rmSync(root, { recursive: true, force: true })
  rmSync(files, { recursive: true, force: true })
})

const html = (content = '<p>small</p>') =>
  ({ kind: 'html' as const, title: 'Video', source: { type: 'agent' as const }, content, mediaType: 'text/html' })

function file(name: string, bytes: Buffer): string {
  const p = path.join(files, name)
  writeFileSync(p, bytes)
  return p
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

describe('CanvasStore originals', () => {
  it('keeps a copy of the file with the revision and serves it in chunks', async () => {
    limits.originalChunkBytes = 4
    const bytes = Buffer.from('0123456789')
    const src = file('clip.mp4', bytes)
    const item = await store.create('s1', { ...html(), original: { file: src, name: 'clip.mp4' } })
    expect(item.revisions[0].original).toEqual({ name: 'clip.mp4', size: 10, sha256: sha(bytes) })

    // A copy: changing or removing the source later changes nothing.
    rmSync(src)
    const parts: Buffer[] = []
    for (let offset = 0; offset < 10;) {
      const chunk = await store.readOriginal('s1', item.id, 1, offset)
      expect(chunk.original.size).toBe(10)
      parts.push(chunk.data)
      offset += chunk.data.length
    }
    expect(Buffer.concat(parts).toString()).toBe('0123456789')
    expect((await store.readOriginal('s1', item.id, 1, 10)).data.length).toBe(0)
  })

  it('refuses bad offsets and revisions without an original', async () => {
    const item = await store.create('s1', { ...html(), original: { file: file('a.bin', Buffer.from('abc')), name: 'a.bin' } })
    await expect(store.readOriginal('s1', item.id, 1, -1)).rejects.toThrow(/offset/)
    await expect(store.readOriginal('s1', item.id, 1, 4)).rejects.toThrow(/offset/)
    await expect(store.readOriginal('s1', item.id, 1, 0.5)).rejects.toThrow(/offset/)
    await expect(store.readOriginal('s1', item.id, 2, 0)).rejects.toThrow(/no longer available/)
    const plain = await store.create('s1', html())
    await expect(store.readOriginal('s1', plain.id, 1, 0)).rejects.toThrow(/no file to download/)
  })

  it('saves under the file\'s base name only', async () => {
    const item = await store.create('s1', { ...html(), original: { file: file('x.zip', Buffer.from('z')), name: '../../etc/x\u0007.zip' } })
    expect(item.revisions[0].original?.name).toBe('x.zip')
  })

  it('refuses a file over the limit, leaving nothing behind', async () => {
    limits.maxOriginalBytes = 5
    await expect(store.create('s1', { ...html(), original: { file: file('big.mp4', Buffer.alloc(6)), name: 'big.mp4' } }))
      .rejects.toThrow(/too large to keep for download \(limit/)
    expect(store.list('s1')).toEqual([])
    expect(readdirSync(path.join(root, 's1'))).toEqual([])
  })

  it('caps what a session keeps across its items', async () => {
    limits.maxSessionOriginalBytes = 10
    await store.create('s1', { ...html(), original: { file: file('a.bin', Buffer.alloc(6)), name: 'a.bin' } })
    await expect(store.create('s1', { ...html(), original: { file: file('b.bin', Buffer.alloc(6)), name: 'b.bin' } }))
      .rejects.toThrow(/already keeps .* of downloads/)
    // Another session has its own allowance.
    await expect(store.create('s2', { ...html(), original: { file: file('c.bin', Buffer.alloc(6)), name: 'c.bin' } })).resolves.toBeTruthy()
  })

  it('counts a changed original as a new revision, and the same one as no change', async () => {
    const a = file('a.mp4', Buffer.from('first'))
    const item = await store.create('s1', { ...html(), original: { file: a, name: 'a.mp4' } })
    expect(await store.addRevision('s1', item.id, { content: '<p>small</p>', mediaType: 'text/html', original: { file: a, name: 'a.mp4' } })).toBeNull()
    expect(existsSync(path.join(root, 's1', item.id, '2.original'))).toBe(false)

    const b = file('a.mp4', Buffer.from('second'))
    const next = await store.addRevision('s1', item.id, { content: '<p>small</p>', mediaType: 'text/html', original: { file: b, name: 'a.mp4' } })
    expect(next?.latest).toBe(2)
    expect((await store.readOriginal('s1', item.id, 2, 0)).data.toString()).toBe('second')
    expect((await store.readOriginal('s1', item.id, 1, 0)).data.toString()).toBe('first')

    // Dropping the original is a change too.
    const without = await store.addRevision('s1', item.id, { content: '<p>small</p>', mediaType: 'text/html' })
    expect(without?.latest).toBe(3)
    expect(without?.revisions.at(-1)?.original).toBeUndefined()
  })

  it('removes originals with pruned revisions and deleted items', async () => {
    limits.maxRevisions = 2
    const item = await store.create('s1', { ...html('<p>1</p>'), original: { file: file('v.mp4', Buffer.from('v1')), name: 'v.mp4' } })
    await store.addRevision('s1', item.id, { content: '<p>2</p>', mediaType: 'text/html', original: { file: file('v.mp4', Buffer.from('v2')), name: 'v.mp4' } })
    await store.addRevision('s1', item.id, { content: '<p>3</p>', mediaType: 'text/html', original: { file: file('v.mp4', Buffer.from('v3')), name: 'v.mp4' } })
    const dir = path.join(root, 's1', item.id)
    expect(existsSync(path.join(dir, '1.original'))).toBe(false)
    expect(existsSync(path.join(dir, '3.original'))).toBe(true)
    await store.delete('s1', item.id)
    expect(existsSync(dir)).toBe(false)
  })

  it('reads originals back after a restart', async () => {
    const item = await store.create('s1', { ...html(), original: { file: file('r.mp4', Buffer.from('kept')), name: 'r.mp4' } })
    const reopened = new CanvasStore(root)
    expect(reopened.list('s1')[0].revisions[0].original?.name).toBe('r.mp4')
    expect((await reopened.readOriginal('s1', item.id, 1, 0)).data.toString()).toBe('kept')
  })
})
