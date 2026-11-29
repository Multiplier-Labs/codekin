/**
 * Tests for the Routines tab: manual Run now for a routine, Run now for a
 * waiting follow-up, and the one-line run summary.
 */
// @vitest-environment jsdom
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Routine, RoutineRun } from '../lib/routinesApi'

const api = vi.hoisted(() => ({
  listRoutines: vi.fn(),
  listRoutineRuns: vi.fn(),
  runRoutineNow: vi.fn(),
  runStepNow: vi.fn(),
  cancelRoutineRun: vi.fn(),
}))
vi.mock('../lib/routinesApi', () => api)

import { RoutinesView } from './RoutinesView.js'
import { runSummary } from '../lib/routineHelpers'

const routine: Routine = {
  id: 'rt_abc123def456',
  folder: '/home/u/.codekin/routines/pm-survey-def456',
  revision: 1,
  spec: {
    name: 'PM Team feedback survey',
    enabled: true,
    schedule: { cron: '0 9 * * 1', timezone: null },
    harness: 'claude',
    steps: [{ id: 'pick-and-draft', prompt: 'x' }, { id: 'record-decisions', prompt: 'y', after: '20h', at: '09:00' }],
    toolPolicy: { allow: [] },
  },
  nextFireAt: '2026-11-30T08:00:00.000Z',
  lastFireAt: null,
  lastHeldAt: null,
  lastHeldReason: null,
  timeZone: 'Europe/Berlin',
  followsUserTimeZone: true,
}

function step(stepId: string, index: number, status: RoutineRun['steps'][number]['status'], extra: Partial<RoutineRun['steps'][number]> = {}) {
  return { runId: 'rr_000000000001', index, stepId, status, dueAt: null, startedAt: null, finishedAt: null, sessionId: null, output: null, error: null, ...extra }
}

const waitingRun: RoutineRun = {
  id: 'rr_000000000001',
  routineId: routine.id,
  trigger: 'manual',
  firedAt: '2026-11-29T10:00:00.000Z',
  status: 'waiting',
  finishedAt: null,
  error: null,
  steps: [
    step('pick-and-draft', 0, 'succeeded', { sessionId: 's1' }),
    step('record-decisions', 1, 'due', { dueAt: '2026-11-30T08:00:00.000Z' }),
  ],
}

let root: ReturnType<typeof createRoot> | null = null
let container: HTMLElement | null = null

async function render(ui: React.ReactElement): Promise<HTMLElement> {
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container!)
    root.render(ui)
  })
  return container
}

function buttonByText(el: HTMLElement, text: string): HTMLButtonElement {
  const found = [...el.querySelectorAll('button')].find(b => b.textContent?.includes(text))
  if (!found) throw new Error(`no button "${text}" in: ${el.textContent}`)
  return found
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset()
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  container?.remove()
  root = null
  container = null
})

describe('RoutinesView', () => {
  it('lists routines with their schedule in the user timezone', async () => {
    api.listRoutines.mockResolvedValue([routine])
    api.listRoutineRuns.mockResolvedValue([])
    const el = await render(<RoutinesView token="t" />)
    expect(el.textContent).toContain('PM Team feedback survey')
    expect(el.textContent).toContain('Weekly Mon at 09:00, Europe/Berlin (your timezone)')
    expect(el.textContent).toContain('2 steps')
  })

  it('Run now starts the routine and shows the new run', async () => {
    api.listRoutines.mockResolvedValue([routine])
    api.listRoutineRuns.mockResolvedValue([])
    api.runRoutineNow.mockResolvedValue({ ...waitingRun, status: 'running', steps: [step('pick-and-draft', 0, 'running', { sessionId: 's1' }), step('record-decisions', 1, 'pending')] })
    const el = await render(<RoutinesView token="t" />)
    await act(async () => { buttonByText(el, 'Run now').click() })
    expect(api.runRoutineNow).toHaveBeenCalledWith('t', routine.id)
    expect(el.textContent).toContain('pick-and-draft running')
    // While a step runs, the routine cannot be started again.
    expect(buttonByText(el, 'Run now').disabled).toBe(true)
  })

  it('a waiting follow-up can be run now', async () => {
    api.listRoutines.mockResolvedValue([routine])
    api.listRoutineRuns.mockResolvedValue([waitingRun])
    api.runStepNow.mockResolvedValue({ ...waitingRun, status: 'running', steps: [waitingRun.steps[0], step('record-decisions', 1, 'running', { sessionId: 's2' })] })
    const onNavigate = vi.fn()
    const el = await render(<RoutinesView token="t" onNavigateToSession={onNavigate} />)
    await act(async () => { buttonByText(el, 'Run record-decisions now').click() })
    expect(api.runStepNow).toHaveBeenCalledWith('t', waitingRun.id, 'record-decisions')
    await act(async () => { buttonByText(el, 'Open session').click() })
    expect(onNavigate).toHaveBeenCalledWith('s2')
  })

  it('says so when the server has no routines API', async () => {
    api.listRoutines.mockResolvedValue(null)
    const el = await render(<RoutinesView token="t" />)
    expect(el.textContent).toContain('no routines yet')
  })

  it('shows the error when Run now is refused', async () => {
    api.listRoutines.mockResolvedValue([routine])
    api.listRoutineRuns.mockResolvedValue([])
    api.runRoutineNow.mockRejectedValue(new Error('This routine is already running a step'))
    const el = await render(<RoutinesView token="t" />)
    await act(async () => { buttonByText(el, 'Run now').click() })
    expect(el.textContent).toContain('already running a step')
  })
})

describe('runSummary', () => {
  it('names the step that matters', () => {
    expect(runSummary({ ...waitingRun, steps: [step('a', 0, 'needs-you')] })).toBe('a needs you')
    expect(runSummary(waitingRun)).toMatch(/^record-decisions due /)
    expect(runSummary({ ...waitingRun, status: 'failed', error: 'Step "a" failed: boom', steps: [step('a', 0, 'failed')] })).toBe('Step "a" failed: boom')
  })
})
