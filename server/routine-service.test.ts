import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { RoutineStore } from './routine-store.js'
import { finalTurnText, RoutineService, RoutineStateError, type RoutineSessionHost } from './routine-service.js'
import type { WsServerMessage } from './types.js'

interface FakeSession {
  id: string
  name: string
  workingDir: string
  options: Parameters<RoutineSessionHost['create']>[2]
  outputHistory: WsServerMessage[]
  pendingToolApprovals: Map<string, unknown>
  pendingControlRequests: Map<string, unknown>
  inputs: string[]
  stopped: boolean
}

class FakeSessions implements RoutineSessionHost {
  sessions = new Map<string, FakeSession>()
  private n = 0
  private result: Array<(id: string, isError: boolean) => void> = []
  private exit: Array<(id: string, code: number | null, signal: string | null, willRestart: boolean) => void> = []
  private stoppedL: Array<(id: string, reason: string) => void> = []
  private prompt: Array<(id: string, t: 'permission' | 'question', tool: string | undefined, req: string | undefined) => void> = []
  private resolved: Array<(id: string, req: string) => void> = []
  startOk = true

  create(name: string, workingDir: string, options: FakeSession['options']) {
    const id = `s${++this.n}`
    this.sessions.set(id, { id, name, workingDir, options, outputHistory: [], pendingToolApprovals: new Map(), pendingControlRequests: new Map(), inputs: [], stopped: false })
    return { id }
  }
  get(id: string) { return this.sessions.get(id) }
  startClaude() { return this.startOk }
  waitForReady() { return Promise.resolve(true) }
  sendInput(id: string, data: string) { this.sessions.get(id)!.inputs.push(data) }
  stopClaude(id: string) { this.sessions.get(id)!.stopped = true }
  onSessionResult(l: (id: string, isError: boolean) => void) { this.result.push(l); return () => {} }
  onSessionExit(l: (id: string, code: number | null, signal: string | null, willRestart: boolean) => void) { this.exit.push(l); return () => {} }
  onSessionStopped(l: (id: string, reason: string) => void) { this.stoppedL.push(l); return () => {} }
  onSessionPrompt(l: (id: string, t: 'permission' | 'question', tool: string | undefined, req: string | undefined) => void) { this.prompt.push(l); return () => {} }
  onSessionPromptResolved(l: (id: string, req: string) => void) { this.resolved.push(l); return () => {} }

  /** The agent finishes its turn with `text`. */
  finish(id: string, text: string, isError = false) {
    const s = this.sessions.get(id)!
    s.outputHistory.push({ type: 'output', data: 'Looking things up.' }, { type: 'tool_active', toolName: 'mcp__notes__get' }, { type: 'tool_done', toolName: 'mcp__notes__get' })
    s.outputHistory.push({ type: 'output', data: text }, { type: 'result' })
    for (const l of this.result) l(id, isError)
  }
  ask(id: string) {
    this.sessions.get(id)!.pendingToolApprovals.set('r1', {})
    for (const l of this.prompt) l(id, 'permission', 'mcp__chat__prepare_send', 'r1')
  }
  answer(id: string) {
    this.sessions.get(id)!.pendingToolApprovals.delete('r1')
    for (const l of this.resolved) l(id, 'r1')
  }
  exitProcess(id: string) { for (const l of this.exit) l(id, 1, null, false) }
  latest(): FakeSession { return [...this.sessions.values()].at(-1)! }
}

const flush = () => new Promise(resolve => setImmediate(resolve))

const SPEC = {
  name: 'Weekly team survey',
  schedule: { cron: '0 9 * * 1' },
  toolPolicy: { allow: ['mcp__notes__*'] },
  steps: [
    { prompt: 'Pick two async items and prepare a survey post.' },
    { id: 'follow-up', after: '24h', prompt: 'Read the replies and record the decisions.' },
  ],
}

let root: string
let store: RoutineStore
let sessions: FakeSessions
let now: Date
let userTz: string | null
let service: RoutineService

function makeService() {
  return new RoutineService({ store, sessions, getUserTimeZone: () => userTz, routinesRoot: root, now: () => now })
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'codekin-routines-'))
  store = new RoutineStore(':memory:')
  sessions = new FakeSessions()
  now = new Date('2026-11-29T12:00:00Z') // Sunday
  userTz = 'Europe/Berlin'
  service = makeService()
})

afterEach(() => {
  service.shutdown()
  store.close()
  rmSync(root, { recursive: true, force: true })
  vi.useRealTimers()
})

describe('definitions', () => {
  it('schedules in the user timezone and creates the folder with notes.md', () => {
    const r = service.create(SPEC)
    expect(r.nextFireAt).toBe('2026-11-30T08:00:00.000Z') // Monday 09:00 Berlin
    expect(service.describe(r)).toMatchObject({ timeZone: 'Europe/Berlin', followsUserTimeZone: true })
    expect(r.folder.startsWith(root)).toBe(true)
    expect(r.folder).toMatch(/weekly-team-survey-[a-z0-9]{6}$/)
    expect(readFileSync(join(r.folder, 'notes.md'), 'utf-8')).toContain('Memory across runs')
  })

  it('follows a change of the user timezone, unless the routine pins its own', () => {
    const follows = service.create(SPEC)
    const pinned = service.create({ ...SPEC, schedule: { cron: '0 9 * * 1', timezone: 'Asia/Tokyo' } })
    userTz = 'America/New_York'
    service.rescheduleAll()
    expect(service.get(follows.id).nextFireAt).toBe('2026-11-30T14:00:00.000Z')
    expect(service.get(pinned.id).nextFireAt).toBe('2026-11-30T00:00:00.000Z')
  })

  it('falls back to the server zone when the user has none', () => {
    userTz = null
    const r = service.create(SPEC)
    expect(service.describe(r).timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
  })

  it('revisions every change and refuses a stale expected revision', () => {
    const r = service.create(SPEC)
    const updated = service.update(r.id, { enabled: false }, 1)
    expect(updated.revision).toBe(2)
    expect(updated.nextFireAt).toBeNull()
    expect(() => service.update(r.id, { enabled: true }, 1)).toThrow(/changed since/)
    expect(service.listRevisions(r.id).map(v => v.revision)).toEqual([2, 1])
  })
})

describe('running a routine', () => {
  it('fires on schedule, hands the first step output to the follow-up a day later, then finishes', async () => {
    const r = service.create(SPEC)
    service.tick()
    expect(sessions.sessions.size).toBe(0)

    now = new Date('2026-11-30T08:00:30Z')
    service.tick()
    await flush()
    const first = sessions.latest()
    expect(first.name).toBe('Weekly team survey · main')
    expect(first.workingDir).toBe(r.folder)
    expect(first.options).toMatchObject({ source: 'routine', groupDir: r.folder, permissionMode: 'acceptEdits', allowedTools: ['mcp__notes__*'], provider: 'claude' })
    const prompt = first.inputs[0]
    expect(prompt).toContain('Now: 2026-11-30T09:00:30+01:00 (Europe/Berlin)')
    expect(prompt).toContain('notes.md there is your memory')
    expect(prompt).toContain('Auto-approved tools: mcp__notes__*')
    expect(prompt).toContain('A follow-up step ("follow-up") runs 24h after this one')
    expect(prompt.trim().endsWith('Pick two async items and prepare a survey post.')).toBe(true)
    expect(service.get(r.id).nextFireAt).toBe('2026-12-07T08:00:00.000Z')

    now = new Date('2026-11-30T08:10:00Z')
    sessions.finish(first.id, 'Posted the survey: https://chat.example.com/p/1')
    let [run] = service.listRuns({ routineId: r.id })
    expect(run.status).toBe('waiting')
    expect(run.steps[0]).toMatchObject({ status: 'succeeded', output: 'Posted the survey: https://chat.example.com/p/1' })
    expect(run.steps[1]).toMatchObject({ status: 'due', dueAt: '2026-12-01T08:10:00.000Z' })

    now = new Date('2026-12-01T08:10:00Z')
    service.tick()
    await flush()
    const second = sessions.latest()
    expect(second.id).not.toBe(first.id)
    expect(second.inputs[0]).toContain('<previous-step-output step="main" finished="2026-11-30T09:10:00+01:00">\nPosted the survey: https://chat.example.com/p/1\n</previous-step-output>')
    sessions.finish(second.id, 'Recorded 2 decisions.')
    run = service.getRun(run.id)
    expect(run.status).toBe('succeeded')
    expect(run.steps.map(s => s.status)).toEqual(['succeeded', 'succeeded'])
  })

  it('a failed step ends the run and cancels its follow-up', async () => {
    const r = service.create(SPEC)
    const run = service.trigger(r.id)
    await flush()
    sessions.finish(sessions.latest().id, 'API error', true)
    const after = service.getRun(run.id)
    expect(after.status).toBe('failed')
    expect(after.steps.map(s => s.status)).toEqual(['failed', 'canceled'])
    expect(after.error).toMatch(/Step "main" failed/)
  })

  it('fails the step when the agent exits mid-turn', async () => {
    const r = service.create(SPEC)
    const run = service.trigger(r.id)
    await flush()
    sessions.exitProcess(sessions.latest().id)
    expect(service.getRun(run.id).steps[0]).toMatchObject({ status: 'failed', error: expect.stringMatching(/exited/) })
  })

  it('shows needs-you while a tool waits for approval, and running again once answered', async () => {
    const r = service.create(SPEC)
    const run = service.trigger(r.id)
    await flush()
    const s = sessions.latest()
    sessions.ask(s.id)
    expect(service.getRun(run.id).steps[0].status).toBe('needs-you')
    sessions.answer(s.id)
    expect(service.getRun(run.id).steps[0].status).toBe('running')
  })

  it('times out a step waiting on approval and stops its agent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const r = service.create({ ...SPEC, stepTimeoutMinutes: 5 })
    const run = service.trigger(r.id)
    await flush()
    const s = sessions.latest()
    sessions.ask(s.id)
    vi.advanceTimersByTime(5 * 60_000)
    expect(service.getRun(run.id).steps[0]).toMatchObject({ status: 'failed', error: 'Timed out after 5 minutes waiting on approval' })
    expect(s.stopped).toBe(true)
  })

  it('is single-flight: no manual run while a step is running, and a scheduled fire waits 5 minutes', async () => {
    const r = service.create(SPEC)
    service.trigger(r.id)
    await flush()
    expect(() => service.trigger(r.id)).toThrow(RoutineStateError)
    now = new Date('2026-11-30T08:00:00Z')
    service.tick()
    const held = service.get(r.id)
    expect(held.lastHeldReason).toMatch(/still running/)
    expect(held.nextFireAt).toBe('2026-11-30T08:05:00.000Z')
    expect(service.listRuns({ routineId: r.id })).toHaveLength(1)
  })

  it('a waiting follow-up does not block next week\'s fire', async () => {
    const r = service.create(SPEC)
    service.trigger(r.id)
    await flush()
    sessions.finish(sessions.latest().id, 'done')
    expect(() => service.trigger(r.id)).not.toThrow()
  })
})

describe('downtime', () => {
  it('collapse: a fire missed by less than maxLateMinutes still runs', async () => {
    const r = service.create(SPEC)
    now = new Date('2026-11-30T10:00:00Z') // 2 h late, limit 12 h
    service.tick()
    await flush()
    expect(service.listRuns({ routineId: r.id })).toHaveLength(1)
  })

  it('collapse: a fire missed by more than maxLateMinutes is held for the next slot', () => {
    const r = service.create({ ...SPEC, maxLateMinutes: 60 })
    now = new Date('2026-11-30T10:00:00Z')
    service.tick()
    const after = service.get(r.id)
    expect(service.listRuns({ routineId: r.id })).toHaveLength(0)
    expect(after.lastHeldReason).toMatch(/Missed/)
    expect(after.nextFireAt).toBe('2026-12-07T08:00:00.000Z')
  })

  it('skip: a fire more than 10 minutes late waits for the next slot', () => {
    const r = service.create({ ...SPEC, catchUp: 'skip' })
    now = new Date('2026-11-30T08:15:00Z')
    service.tick()
    expect(service.listRuns({ routineId: r.id })).toHaveLength(0)
  })

  it('a follow-up overdue by more than maxLateMinutes is skipped, not run late', async () => {
    const r = service.create(SPEC)
    const run = service.trigger(r.id)
    await flush()
    sessions.finish(sessions.latest().id, 'done')
    now = new Date('2026-12-02T12:00:00Z') // due 2026-12-01T12:00Z, now 24 h late (limit 12 h)
    const before = sessions.sessions.size
    service.tick()
    expect(sessions.sessions.size).toBe(before)
    const after = service.getRun(run.id)
    expect(after.status).toBe('failed')
    expect(after.steps[1]).toMatchObject({ status: 'skipped', error: expect.stringMatching(/late/) })
  })

  it('recovery fails steps that were mid-turn and leaves waiting follow-ups alone', async () => {
    const a = service.create(SPEC)
    const b = service.create({ ...SPEC, name: 'Other' })
    const midTurn = service.trigger(a.id)
    const waiting = service.trigger(b.id)
    await flush()
    sessions.finish(sessions.latest().id, 'done') // b's main finishes → follow-up waits
    service.shutdown()

    service = makeService() // a restarted server
    expect(service.recover()).toEqual({ failed: 1 })
    expect(service.getRun(midTurn.id).steps[0]).toMatchObject({ status: 'failed', error: expect.stringMatching(/restart/) })
    expect(service.getRun(waiting.id)).toMatchObject({ status: 'waiting' })
  })
})

describe('controls', () => {
  it('runs a waiting step now, or skips it', async () => {
    const r = service.create(SPEC)
    const run = service.trigger(r.id)
    await flush()
    sessions.finish(sessions.latest().id, 'done')
    service.runStepNow(run.id, 'follow-up')
    await flush()
    expect(sessions.latest().name).toBe('Weekly team survey · follow-up')
    expect(() => service.skipStep(run.id, 'follow-up')).toThrow(/running/)

    const run2 = service.trigger(service.create({ ...SPEC, name: 'B' }).id)
    await flush()
    sessions.finish(sessions.latest().id, 'done')
    expect(service.skipStep(run2.id, 'follow-up')).toMatchObject({ status: 'canceled' })
  })

  it('cancel stops a running step; deleting a routine cancels its waiting follow-ups', async () => {
    const r = service.create(SPEC)
    const running = service.trigger(r.id)
    await flush()
    const s = sessions.latest()
    expect(service.cancel(running.id).steps.map(x => x.status)).toEqual(['canceled', 'canceled'])
    expect(s.stopped).toBe(true)

    const waiting = service.trigger(r.id)
    await flush()
    sessions.finish(sessions.latest().id, 'done')
    service.delete(r.id)
    expect(service.getRun(waiting.id).status).toBe('canceled')
    expect(() => service.get(r.id)).toThrow(/not found/)
    expect(existsSync(r.folder)).toBe(true) // the folder and its notes are kept
  })

  it('a failed agent start fails the step', async () => {
    sessions.startOk = false
    const r = service.create(SPEC)
    const run = service.trigger(r.id)
    await flush()
    expect(service.getRun(run.id).steps[0]).toMatchObject({ status: 'failed', error: expect.stringMatching(/did not start/) })
  })
})

describe('finalTurnText', () => {
  it('takes the message after the last tool call', () => {
    expect(finalTurnText([
      { type: 'user_echo', text: 'go' },
      { type: 'output', data: 'Let me check.' },
      { type: 'tool_active', toolName: 'Read' },
      { type: 'tool_done', toolName: 'Read' },
      { type: 'output', data: 'Done: ' },
      { type: 'output', data: 'two items.' },
      { type: 'result' },
    ])).toBe('Done: two items.')
  })

  it('falls back to the whole turn when the turn ends on a tool', () => {
    expect(finalTurnText([
      { type: 'output', data: 'Only text.' },
      { type: 'tool_active', toolName: 'Read' },
      { type: 'result' },
    ])).toBe('Only text.')
  })
})
