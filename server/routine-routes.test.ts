import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import express from 'express'
import type { Server } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { RoutineStore } from './routine-store.js'
import { RoutineService, type RoutineSessionHost } from './routine-service.js'
import { createRoutineRouter, createTimeZoneRouter } from './routine-routes.js'

/** A session host whose agents start and never finish: enough for the API surface. */
const sessions: RoutineSessionHost = {
  create: (() => { let n = 0; return () => ({ id: `s${++n}` }) })(),
  get: () => ({ outputHistory: [], pendingToolApprovals: new Map(), pendingControlRequests: new Map() }),
  startClaude: () => true,
  waitForReady: () => Promise.resolve(true),
  sendInput: () => {},
  stopClaude: () => {},
  onSessionResult: () => () => {},
  onSessionExit: () => () => {},
  onSessionStopped: () => () => {},
  onSessionPrompt: () => () => {},
  onSessionPromptResolved: () => () => {},
}

const settings = new Map<string, string>()
const settingsStore = {
  getSetting: (key: string, fallback: string) => settings.get(key) ?? fallback,
  setSetting: (key: string, value: string) => { settings.set(key, value) },
}

let server: Server
let base = ''
let tmpRoot: string
let store: RoutineStore
let service: RoutineService
let rescheduled = 0

const auth = { Authorization: 'Bearer tok' }
const json = { ...auth, 'Content-Type': 'application/json' }
const SPEC = {
  name: 'Weekly analysis review',
  schedule: { cron: '0 8 * * 5' },
  steps: [{ prompt: 'Build the weekly review and prepare a TL;DR post.' }],
}

beforeAll(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'codekin-routine-routes-'))
  store = new RoutineStore(':memory:')
  service = new RoutineService({
    store,
    sessions,
    getUserTimeZone: () => settings.get('user_timezone') ?? null,
    routinesRoot: tmpRoot,
  })
  const verify = (token: string | undefined) => token === 'tok'
  const extract = (req: express.Request) => {
    const h = req.headers.authorization
    return h?.startsWith('Bearer ') ? h.slice(7) : undefined
  }
  const app = express()
  app.use(express.json())
  app.use('/api/routines', createRoutineRouter(verify, extract, service))
  app.use(createTimeZoneRouter(verify, extract, settingsStore, () => { rescheduled++; service.rescheduleAll() }))
  server = app.listen(0)
  await new Promise<void>((res) => server.once('listening', () => res()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()))
  service.shutdown()
  store.close()
  rmSync(tmpRoot, { recursive: true, force: true })
})

describe('auth', () => {
  it('rejects requests without the user token', async () => {
    expect((await fetch(`${base}/api/routines`)).status).toBe(401)
    expect((await fetch(`${base}/api/routines`, { headers: { Authorization: 'Bearer nope' } })).status).toBe(401)
    expect((await fetch(`${base}/api/settings/timezone`)).status).toBe(401)
  })
})

describe('user timezone', () => {
  it('fills in from the browser once, then only an explicit change moves it', async () => {
    const initial = await (await fetch(`${base}/api/settings/timezone`, { headers: auth })).json()
    expect(initial.timeZone).toBeNull()
    expect(initial.effective).toBe(initial.serverTimeZone)

    const detected = await fetch(`${base}/api/settings/timezone`, { method: 'PUT', headers: json, body: JSON.stringify({ timeZone: 'Europe/Berlin', onlyIfUnset: true }) })
    expect(await detected.json()).toMatchObject({ timeZone: 'Europe/Berlin', effective: 'Europe/Berlin', changed: true })

    const otherDevice = await fetch(`${base}/api/settings/timezone`, { method: 'PUT', headers: json, body: JSON.stringify({ timeZone: 'Asia/Tokyo', onlyIfUnset: true }) })
    expect(await otherDevice.json()).toMatchObject({ timeZone: 'Europe/Berlin', changed: false })

    const before = rescheduled
    const explicit = await fetch(`${base}/api/settings/timezone`, { method: 'PUT', headers: json, body: JSON.stringify({ timeZone: 'America/New_York' }) })
    expect(await explicit.json()).toMatchObject({ timeZone: 'America/New_York', changed: true })
    expect(rescheduled).toBe(before + 1)

    const bad = await fetch(`${base}/api/settings/timezone`, { method: 'PUT', headers: json, body: JSON.stringify({ timeZone: 'Nowhere/Land' }) })
    expect(bad.status).toBe(400)

    // Back to Berlin for the routine tests below.
    await fetch(`${base}/api/settings/timezone`, { method: 'PUT', headers: json, body: JSON.stringify({ timeZone: 'Europe/Berlin' }) })
  })
})

describe('routines', () => {
  let id = ''

  it('creates, lists and reads a routine with its effective timezone', async () => {
    const res = await fetch(`${base}/api/routines`, { method: 'POST', headers: json, body: JSON.stringify(SPEC) })
    expect(res.status).toBe(201)
    const { routine } = await res.json()
    id = routine.id
    expect(routine).toMatchObject({ revision: 1, timeZone: 'Europe/Berlin', followsUserTimeZone: true, spec: { name: 'Weekly analysis review' } })
    expect(routine.nextFireAt).toMatch(/T07:00:00.000Z$/) // Friday 08:00 Berlin (winter)

    const list = await (await fetch(`${base}/api/routines`, { headers: auth })).json()
    expect(list.routines.map((r: { id: string }) => r.id)).toEqual([id])
    expect((await fetch(`${base}/api/routines/${id}`, { headers: auth })).status).toBe(200)
  })

  it('returns validation errors as 400 with the reason', async () => {
    const res = await fetch(`${base}/api/routines`, { method: 'POST', headers: json, body: JSON.stringify({ ...SPEC, steps: [] }) })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/steps/)
  })

  it('patches with an expected revision and reports conflicts', async () => {
    const ok = await fetch(`${base}/api/routines/${id}`, { method: 'PATCH', headers: json, body: JSON.stringify({ patch: { schedule: { timezone: 'Asia/Tokyo' } }, expectedRevision: 1 }) })
    expect(ok.status).toBe(200)
    expect((await ok.json()).routine).toMatchObject({ revision: 2, timeZone: 'Asia/Tokyo', followsUserTimeZone: false })

    const stale = await fetch(`${base}/api/routines/${id}`, { method: 'PATCH', headers: json, body: JSON.stringify({ patch: { enabled: false }, expectedRevision: 1 }) })
    expect(stale.status).toBe(409)
    expect((await stale.json()).currentRevision).toBe(2)

    const revisions = await (await fetch(`${base}/api/routines/${id}/revisions`, { headers: auth })).json()
    expect(revisions.revisions.map((r: { revision: number }) => r.revision)).toEqual([2, 1])
  })

  it('runs now, lists runs and refuses a second concurrent run', async () => {
    const res = await fetch(`${base}/api/routines/${id}/trigger`, { method: 'POST', headers: auth })
    expect(res.status).toBe(201)
    const { run } = await res.json()
    expect(run).toMatchObject({ routineId: id, trigger: 'manual', status: 'running' })
    expect(run.steps[0]).toMatchObject({ stepId: 'main', status: 'running', sessionId: expect.any(String) })

    expect((await fetch(`${base}/api/routines/${id}/trigger`, { method: 'POST', headers: auth })).status).toBe(409)

    const runs = await (await fetch(`${base}/api/routines/${id}/runs`, { headers: auth })).json()
    expect(runs.runs).toHaveLength(1)
    const one = await (await fetch(`${base}/api/routines/runs/${run.id}`, { headers: auth })).json()
    expect(one.run.id).toBe(run.id)

    expect((await fetch(`${base}/api/routines/runs/${run.id}/steps/main/run-now`, { method: 'POST', headers: auth })).status).toBe(409)
    expect((await fetch(`${base}/api/routines/runs/${run.id}/steps/main/explode`, { method: 'POST', headers: auth })).status).toBe(404)

    const canceled = await fetch(`${base}/api/routines/runs/${run.id}/cancel`, { method: 'POST', headers: auth })
    expect((await canceled.json()).run.status).toBe('canceled')
  })

  it('deletes a routine; unknown or malformed ids are 404', async () => {
    expect((await fetch(`${base}/api/routines/${id}`, { method: 'DELETE', headers: auth })).status).toBe(200)
    expect((await fetch(`${base}/api/routines/${id}`, { headers: auth })).status).toBe(404)
    expect((await fetch(`${base}/api/routines/not-an-id`, { headers: auth })).status).toBe(404)
    expect((await fetch(`${base}/api/routines/runs/rr_000000000000`, { headers: auth })).status).toBe(404)
  })
})
