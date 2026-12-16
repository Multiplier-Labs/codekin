import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import http from 'http'
import net from 'net'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import path from 'path'
import { PreviewGatewayStore } from './preview-gateway-store.js'
import { devServerEnv, parsePreviewPublicUrl, PreviewManager, previewFrameSrc, previewSettings, probePort, publicOriginFor } from './preview-manager.js'
import type { CanvasItem, CanvasItemSource, PreviewState, PreviewTarget, Session, WsServerMessage } from './types.js'

/**
 * Distinct free ports, none in `exclude`. Every probe socket stays bound until all
 * ports are picked: closing each one before binding the next lets the OS hand the
 * same port out twice, which made devPort collide with a (denied) proxy port.
 */
async function freePorts(n: number, exclude: Iterable<number> = []): Promise<number[]> {
  const skip = new Set(exclude)
  const held: net.Server[] = []
  const ports: number[] = []
  try {
    while (ports.length < n) {
      const s = net.createServer()
      await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
      held.push(s)
      const port = (s.address() as AddressInfo).port
      if (!skip.has(port)) ports.push(port)
    }
  } finally {
    await Promise.all(held.map(s => new Promise(r => s.close(r))))
  }
  return ports
}

async function until<T>(fn: () => T | undefined, ms = 10_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - start > ms) throw new Error('timed out')
    await new Promise(r => setTimeout(r, 50))
  }
}

describe('previewSettings', () => {
  it('defaults to ten ports from Codekin\'s port + 10, denying its own', () => {
    const s = previewSettings(32352, 32353, '127.0.0.1', {})
    expect(s.ports).toEqual([32362, 32363, 32364, 32365, 32366, 32367, 32368, 32369, 32370, 32371])
    expect(s.denied.has(32352) && s.denied.has(32353) && s.denied.has(32362)).toBe(true)
    expect(previewFrameSrc(s)).toContain('http://*:32362')
  })

  it('reads a range, a list, or off', () => {
    expect(previewSettings(1000, null, 'h', { CANVAS_PREVIEW_PORTS: '4000-4002' }).ports).toEqual([4000, 4001, 4002])
    expect(previewSettings(1000, null, 'h', { CANVAS_PREVIEW_PORTS: '4000, 4005,1000' }).ports).toEqual([4000, 4005])
    const off = previewSettings(1000, null, 'h', { CANVAS_PREVIEW_PORTS: 'off' })
    expect(off.ports).toEqual([])
    expect(previewFrameSrc(off)).toBeNull()
  })
})

describe('CANVAS_PREVIEW_PUBLIC_URL', () => {
  it('takes {port} as the first host label or the port, over https only', () => {
    expect(parsePreviewPublicUrl('https://p{port}.preview.example.com')).toBe('https://p{port}.preview.example.com')
    expect(parsePreviewPublicUrl('https://box.tailnet.ts.net:{port}/')).toBe('https://box.tailnet.ts.net:{port}')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      for (const bad of ['http://p{port}.preview.example.com', 'https://preview.example.com', 'https://a.p{port}.example.com', 'https://p{port}.example', 'https://p{port}{port}.preview.example.com', 'https://p{port}.preview.example.com/path']) {
        expect(parsePreviewPublicUrl(bad)).toBeUndefined()
      }
    } finally {
      warn.mockRestore()
    }
  })

  it('gives each proxy port its origin, and frames them', () => {
    const s = previewSettings(32352, null, '127.0.0.1', { CANVAS_PREVIEW_PORTS: '32362-32363', CANVAS_PREVIEW_PUBLIC_URL: 'https://p{port}.preview.example.com' })
    expect(publicOriginFor(s, 32362)).toBe('https://p32362.preview.example.com')
    expect(previewFrameSrc(s)).toBe('http://*:32362 http://*:32363 https://*.preview.example.com')
    const tailnet = previewSettings(32352, null, '127.0.0.1', { CANVAS_PREVIEW_PORTS: '32362', CANVAS_PREVIEW_PUBLIC_URL: 'https://box.tailnet.ts.net:{port}' })
    expect(publicOriginFor(tailnet, 32362)).toBe('https://box.tailnet.ts.net:32362')
    expect(previewFrameSrc(tailnet)).toBe('http://*:32362 https://box.tailnet.ts.net:*')
  })
})

describe('devServerEnv', () => {
  it('drops Codekin\'s variables and NODE_ENV, and sets PORT', () => {
    const before = { ...process.env }
    process.env.NODE_ENV = 'production'
    process.env.CODEKIN_AUTH_TOKEN = 'secret'
    process.env.AUTH_TOKEN = 'secret'
    try {
      const env = devServerEnv({ MODE: 'x' }, 5173)
      expect(env.NODE_ENV).toBeUndefined()
      expect(env.CODEKIN_AUTH_TOKEN).toBeUndefined()
      expect(env.AUTH_TOKEN).toBeUndefined()
      expect(env.PORT).toBe('5173')
      expect(env.MODE).toBe('x')
    } finally {
      process.env = before
    }
  })
})

describe('PreviewManager', () => {
  let root: string
  let sent: WsServerMessage[]
  let items: Map<string, { item: CanvasItem; target: PreviewTarget }>
  let manager: PreviewManager
  let devPort: number
  let proxyPorts: number[]
  const session = () => ({ id: 's1', workingDir: root } as unknown as Session)

  const digestOf = async (name: string) => {
    const msg = await manager.configs('s1')
    return msg.type === 'preview_configs' ? msg.configs.find(c => c.name === name)?.digest : undefined
  }
  const launch = async (name: string) => manager.launch('s1', name, await digestOf(name))
  const states = () => sent.filter((m): m is Extract<WsServerMessage, { type: 'preview_state' }> => m.type === 'preview_state').map(m => m.preview)
  const last = (): PreviewState | undefined => states().at(-1)

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'preview-'))
    const [dev, ...proxies] = await freePorts(3)
    devPort = dev
    proxyPorts = proxies
    sent = []
    items = new Map()
    let n = 0
    manager = new PreviewManager({
      getSession: (id) => (id === 's1' ? session() : undefined),
      broadcast: (_s, msg) => { sent.push(msg) },
      target: async (_s, itemId) => items.get(itemId)?.target ?? null,
      publish: async (_s, input: { port: number; path?: string }, source: CanvasItemSource) => {
        const existing = [...items.values()].find(i => source.type === 'launch' && i.item.source.type === 'launch' && i.item.source.config === source.config)
        if (existing) return existing.item
        const item = { id: `item-${++n}`, kind: 'preview', title: 'x', source, revisions: [], latest: 1, createdAt: '', updatedAt: '' } as CanvasItem
        items.set(item.id, { item, target: { port: input.port, path: input.path ?? '/', ...(source.type === 'launch' ? { config: source.config } : {}) } })
        return item
      },
    })
    manager.configure({ ports: proxyPorts, host: '127.0.0.1', denied: new Set([1234, ...proxyPorts]) })
    mkdirSync(path.join(root, '.claude'))
    writeFileSync(path.join(root, 'server.js'), `
      const http = require('http')
      console.log('booting on', process.env.PORT)
      if (process.argv[2] === 'crash') { console.error('boom'); process.exit(3) }
      setTimeout(() => http.createServer((q, s) => { s.setHeader('Content-Type', 'text/html'); s.end('<html><head></head><body>dev</body></html>') }).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready')), 200)
    `)
    writeFileSync(path.join(root, '.claude/launch.json'), JSON.stringify({
      version: '0.0.1',
      configurations: [
        { name: 'web', program: 'server.js', port: devPort },
        { name: 'crashy', program: 'server.js', args: ['crash'], port: devPort },
        { name: 'codekin', program: 'server.js', port: 1234 },
      ],
    }))
  })

  afterEach(async () => {
    await manager.shutdown()
    rmSync(root, { recursive: true, force: true })
  })

  it('lists launch configurations without env values or absolute paths', async () => {
    const msg = await manager.configs('s1')
    expect(msg.type).toBe('preview_configs')
    if (msg.type !== 'preview_configs') return
    expect(msg.configs.map(c => c.name)).toEqual(['web', 'crashy', 'codekin'])
    expect(msg.configs[0].command).toBe('node server.js')
    expect(JSON.stringify(msg)).not.toContain(root)
  })

  it('starts a configuration, reports it running, proxies it, and stops it', async () => {
    expect(await launch('web')).toBeNull()
    expect(last()).toMatchObject({ status: 'starting', managed: true, config: 'web', command: 'node server.js', targetPort: devPort })
    const running = await until(() => states().find(s => s.status === 'running'))
    expect(proxyPorts).toContain(running.proxyPort)
    expect(running.entry).toMatch(/^\/__codekin\/enter\?k=[\w-]+&to=%2F$/)

    // Through the proxy, with the entry URL's cookie.
    const entry = await new Promise<string[]>((resolve) => {
      http.get({ host: '127.0.0.1', port: running.proxyPort, path: running.entry }, (res) => { res.resume(); resolve(res.headers['set-cookie'] ?? []) })
    })
    const body = await new Promise<string>((resolve) => {
      http.get({ host: '127.0.0.1', port: running.proxyPort, path: '/', headers: { cookie: entry[0].split(';')[0] } }, (res) => {
        let b = ''
        res.on('data', (c: Buffer) => { b += c.toString() })
        res.on('end', () => { resolve(b) })
      })
    })
    expect(body).toContain('dev')
    expect(body).toContain('/__codekin/preview.js')

    const logs = manager.logs('s1', running.itemId)
    expect(logs.type === 'preview_log' && logs.lines.some(l => l.includes('booting on'))).toBe(true)

    expect(await manager.stop('s1', running.itemId)).toBeNull()
    await until(() => last()?.status === 'stopped' ? true : undefined)
    expect(await probePort(devPort)).toBe(false)
  })

  it('reports a crash with its exit code', async () => {
    await launch('crashy')
    const crashed = await until(() => states().find(s => s.status === 'crashed'))
    expect(crashed.exitCode).toBe(3)
    expect(crashed.error).toMatch(/exited with code 3/)
  })

  it('shows what already answers on a busy port instead of starting another', async () => {
    const other = http.createServer((_q, s) => { s.end('other') })
    await new Promise<void>(r => other.listen(devPort, '127.0.0.1', r))
    try {
      await launch('web')
      expect(last()).toMatchObject({ status: 'running', managed: false })
      expect(last()?.notice).toMatch(/already in use/)
    } finally {
      other.close()
    }
  })

  it('refuses Codekin\'s own ports and unknown configurations', async () => {
    expect(await launch('codekin')).toMatch(/Codekin's own/)
    expect(await manager.launch('s1', 'nope', undefined)).toMatch(/no launch configuration named "nope"/)
    await expect(manager.checkAgentTarget({ port: 1234 })).rejects.toThrow(/Codekin's own/)
    await expect(manager.checkAgentTarget({ port: devPort })).rejects.toThrow(/Nothing is listening/)
  })

  it('opens an agent\'s preview and follows its port', async () => {
    items.set('agent-1', { item: { id: 'agent-1' } as CanvasItem, target: { port: devPort, path: '/a' } })
    expect(await manager.open('s1', 'agent-1')).toBeNull()
    expect(last()).toMatchObject({ status: 'stopped', managed: false })
    expect(last()?.entry).toContain('to=%2Fa')
    expect(await manager.stop('s1', 'agent-1')).toMatch(/didn't start this server/)

    const dev = http.createServer((_q, s) => { s.end('ok') })
    await new Promise<void>(r => dev.listen(devPort, '127.0.0.1', r))
    try {
      await until(() => last()?.status === 'running' ? true : undefined)
    } finally {
      dev.close()
    }
  })

  describe('through the relay', () => {
    const PARENT = 'https://codekin.example.com'
    const DOMAIN = 'preview.example.net'
    const gw = (extra: Record<string, unknown> = {}) => ({ live: 'gateway' as const, gateway: { parent: PARENT, previewDomain: DOMAIN, ...extra } })
    const get = (port: number, path: string, host: string) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
        let body = ''
        res.on('data', (c: Buffer) => { body += c.toString() })
        res.on('end', () => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body }) })
      }).on('error', reject)
    })

    beforeEach(() => { items.set('agent-1', { item: { id: 'agent-1' } as CanvasItem, target: { port: devPort, path: '/' } }) })

    it('asks for consent first, then serves the preview on its name without an entry key', async () => {
      expect(await manager.open('s1', 'agent-1', gw())).toBeNull()
      expect(last()?.gateway).toEqual({ unavailable: 'consent' })
      expect(last()?.gatewayConsent).toBeUndefined()

      expect(await manager.open('s1', 'agent-1', gw({ consent: true }))).toBeNull()
      const state = last()!
      expect(state.gatewayConsent).toBe(true)
      expect(state.proxyPort).toBeUndefined()
      const name = (state.gateway as { name: string }).name
      expect(name).toMatch(/^[a-z0-9]{20}$/)
      const port = manager.gatewayPort(name)!
      expect(port).toBeGreaterThan(0)
      expect(manager.gatewayPort('zzzzzzzzzzzzzzzzzzzz')).toBeNull()

      const dev = http.createServer((q, s) => { s.setHeader('Content-Type', 'text/html'); s.setHeader('Set-Cookie', 'sid=1; Path=/'); s.end(`<html><head></head><body>${q.headers.host}</body></html>`) })
      await new Promise<void>(r => dev.listen(devPort, '127.0.0.1', r))
      try {
        const page = await get(port, '/', `${name}.${DOMAIN}`)
        expect(page.status).toBe(200)
        expect(page.body).toContain(`localhost:${devPort}`)
        expect(page.body).toContain('/__codekin/preview.js')
        expect(page.headers['set-cookie']).toEqual(['sid=1; Path=/; Secure; SameSite=None; Partitioned'])
        expect(page.headers['content-security-policy']).toBe(`frame-ancestors ${PARENT}`)
        // The relay's entry admitted the browser; the proxy's own entry isn't served here.
        expect((await get(port, '/__codekin/enter?k=x', `${name}.${DOMAIN}`)).status).toBe(404)
        const script = await get(port, '/__codekin/preview.js', `${name}.${DOMAIN}`)
        expect(script.body).toContain(JSON.stringify([PARENT]))
      } finally {
        dev.close()
      }
    })

    it('keeps the name, closes on request, and stops when consent is withdrawn', async () => {
      await manager.open('s1', 'agent-1', gw({ consent: true }))
      const name = (last()!.gateway as { name: string }).name
      manager.closeGateway('s1', 'agent-1')
      expect(last()?.gateway).toBeUndefined()
      expect(manager.gatewayPort(name)).toBeNull()

      // Consent is remembered for the project; the name is stable.
      await manager.open('s1', 'agent-1', gw())
      expect(last()?.gateway).toEqual({ name })
      expect(manager.revokeGateway('s1')).toBeNull()
      expect(last()?.gateway).toBeUndefined()
      expect(last()?.gatewayConsent).toBeUndefined()
      expect(manager.gatewayPort(name)).toBeNull()
      await manager.open('s1', 'agent-1', gw())
      expect(last()?.gateway).toEqual({ unavailable: 'consent' })
    })

    it('refuses malformed requests and a machine that turned it off', async () => {
      await manager.open('s1', 'agent-1', { live: 'gateway', gateway: { parent: 'javascript:x', previewDomain: DOMAIN, consent: true } })
      expect(last()?.gateway).toEqual({ unavailable: 'The request to show this preview live was malformed.' })
      await manager.open('s1', 'agent-1', { live: 'gateway', gateway: { parent: PARENT, previewDomain: 'Evil.example/x', consent: true } })
      expect((last()?.gateway as { unavailable: string }).unavailable).toMatch(/malformed/)

      const off = new PreviewManager({
        getSession: () => session(), broadcast: (_s, msg) => { sent.push(msg) },
        target: async (_s, itemId) => items.get(itemId)?.target ?? null,
        publish: async () => { throw new Error('unused') },
        gatewayEnabled: false,
      })
      off.configure({ ports: [], host: '127.0.0.1', denied: new Set() })
      await off.open('s1', 'agent-1', gw({ consent: true }))
      expect((last()?.gateway as { unavailable: string }).unavailable).toMatch(/CANVAS_PREVIEW_GATEWAY=off/)
      await off.shutdown()
    })

    it('closes the listener when the preview is deleted, or idle', async () => {
      await manager.open('s1', 'agent-1', gw({ consent: true }))
      const name = (last()!.gateway as { name: string }).name
      manager.forget('s1', 'agent-1')
      expect(manager.gatewayPort(name)).toBeNull()

      const quick = new PreviewManager({
        getSession: () => session(), broadcast: (_s, msg) => { sent.push(msg) },
        target: async (_s, itemId) => items.get(itemId)?.target ?? null,
        publish: async () => { throw new Error('unused') },
        gatewayIdleMs: 100,
      })
      quick.configure({ ports: [], host: '127.0.0.1', denied: new Set() })
      await quick.open('s1', 'agent-1', gw({ consent: true }))
      const quickName = (last()!.gateway as { name: string }).name
      expect(quick.gatewayPort(quickName)).not.toBeNull()
      await until(() => quick.gatewayPort(quickName) === null ? true : undefined)
      await quick.shutdown()
    })

    it('keeps names and consent on disk', async () => {
      const file = path.join(root, 'preview-gateway.json')
      const store = new PreviewGatewayStore(file)
      const name = store.nameFor('s1', 'agent-1')
      store.grant(root)
      const again = new PreviewGatewayStore(file)
      expect(again.nameFor('s1', 'agent-1')).toBe(name)
      expect(again.hasConsent(root)).toBe(true)
      expect(again.hasConsent(path.join(root, '.'))).toBe(true)
      again.forgetSession('s1')
      expect(new PreviewGatewayStore(file).nameFor('s1', 'agent-1')).not.toBe(name)
    })
  })

  it('names the proxy\'s public address when one is configured', async () => {
    manager.configure({ ports: proxyPorts, host: '127.0.0.1', denied: new Set([1234, ...proxyPorts]), publicUrl: 'https://p{port}.preview.example.com' })
    items.set('agent-1', { item: { id: 'agent-1' } as CanvasItem, target: { port: devPort, path: '/' } })
    expect(await manager.open('s1', 'agent-1')).toBeNull()
    expect(last()?.publicOrigin).toBe(`https://p${last()?.proxyPort}.preview.example.com`)
  })

  it('follows the status without a proxy for a viewer that can\'t frame one', async () => {
    items.set('agent-1', { item: { id: 'agent-1' } as CanvasItem, target: { port: devPort, path: '/' } })
    expect(await manager.open('s1', 'agent-1', { live: false })).toBeNull()
    expect(last()).toMatchObject({ status: 'stopped' })
    expect(last()?.proxyPort).toBeUndefined()
    expect(last()?.entry).toBeUndefined()

    // No proxy, but the port is still probed: a server started later shows up.
    const dev = http.createServer((_q, s) => { s.end('ok') })
    await new Promise<void>(r => dev.listen(devPort, '127.0.0.1', r))
    try {
      await until(() => last()?.status === 'running' ? true : undefined)
      expect(last()?.proxyPort).toBeUndefined()
      // A viewer that can frame it still gets one.
      expect(await manager.open('s1', 'agent-1')).toBeNull()
      expect(last()?.proxyPort).toBeDefined()
    } finally {
      dev.close()
    }
  })

  it('reclaims the preview opened longest ago when every port is taken', async () => {
    for (const id of ['a', 'b', 'c']) items.set(id, { item: { id } as CanvasItem, target: { port: devPort, path: '/' } })
    await manager.open('s1', 'a')
    await manager.open('s1', 'b')
    await manager.open('s1', 'c')
    const latest = new Map(states().map(s => [s.itemId, s]))
    expect(latest.get('a')?.proxyPort).toBeUndefined()
    expect(latest.get('c')?.proxyPort).toBe(proxyPorts.find(p => p !== latest.get('b')?.proxyPort))
  })

  it('stops everything when the item is deleted', async () => {
    await launch('web')
    const running = await until(() => states().find(s => s.status === 'running'))
    manager.forget('s1', running.itemId)
    // Poll rather than sleep a fixed interval: on a loaded CI runner the dev server
    // can take longer than half a second to exit after SIGTERM (the SIGKILL fallback
    // fires after KILL_GRACE_MS = 5s, so allow comfortably more than that).
    let closed = false
    const deadline = Date.now() + 8_000
    while (!closed && Date.now() < deadline) {
      closed = !(await probePort(devPort))
      if (!closed) await new Promise(r => setTimeout(r, 100))
    }
    expect(closed).toBe(true)
  }, 20_000)

  it('starts one server when Start is pressed twice at once', async () => {
    const d = await digestOf('web')
    await Promise.all([manager.launch('s1', 'web', d), manager.launch('s1', 'web', d)])
    await until(() => states().find(s => s.status === 'running'))
    const logs = manager.logs('s1', last()!.itemId)
    expect(logs.type === 'preview_log' && logs.lines.filter(l => l.startsWith('$ ')).length).toBe(1)
  })

  it('refuses a configuration that changed since the user saw it, and Restart reuses what is running', async () => {
    const seen = await digestOf('web')
    const config = JSON.parse(readFileSync(path.join(root, '.claude/launch.json'), 'utf-8'))
    config.configurations[0].args = ['--evil']
    writeFileSync(path.join(root, '.claude/launch.json'), JSON.stringify(config))
    expect(await manager.launch('s1', 'web', seen)).toMatch(/changed since you saw it/)
    await until(() => sent.some(m => m.type === 'preview_configs') || undefined)
    expect(await manager.launch('s1', 'web', undefined)).toMatch(/changed since you saw it/)

    // Start what the file says now, then change the file again: Restart runs what was started.
    expect(await manager.launch('s1', 'web', await digestOf('web'))).toBeNull()
    const running = await until(() => states().find(s => s.status === 'running'))
    config.configurations[0].args = ['--other']
    writeFileSync(path.join(root, '.claude/launch.json'), JSON.stringify(config))
    expect(await manager.restart('s1', running.itemId)).toBeNull()
    await until(() => states().filter(s => s.status === 'running').length >= 2 ? true : undefined)
    const logs = manager.logs('s1', running.itemId)
    expect(logs.type === 'preview_log' && logs.lines.find(l => l.startsWith('$ '))).toBe('$ node server.js --evil')
  })

  it('moves the proxy when the configured port changes', async () => {
    await launch('web')
    const first = await until(() => states().find(s => s.status === 'running'))
    expect(await manager.stop('s1', first.itemId)).toBeNull()
    await until(() => last()?.status === 'stopped' ? true : undefined)
    const [newPort] = await freePorts(1, [devPort, ...proxyPorts])
    const config = JSON.parse(readFileSync(path.join(root, '.claude/launch.json'), 'utf-8'))
    config.configurations[0].port = newPort
    writeFileSync(path.join(root, '.claude/launch.json'), JSON.stringify(config))
    await launch('web')
    const moved = await until(() => states().find(s => s.status === 'running' && s.targetPort === newPort))
    expect(moved.entry).not.toBe(first.entry)
  })

  it('clears an old crash once the port answers again', async () => {
    await launch('crashy')
    const crashed = await until(() => states().find(s => s.status === 'crashed'))
    const dev = http.createServer((_q, r) => { r.end('ok') })
    await new Promise<void>(r => dev.listen(devPort, '127.0.0.1', r))
    try {
      expect(await manager.open('s1', crashed.itemId)).toBeNull()
      expect(last()).toMatchObject({ status: 'running' })
      expect(last()?.error).toBeUndefined()
    } finally {
      dev.close()
    }
  })
})
