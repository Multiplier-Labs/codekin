/**
 * HTTP client for the routines API (/api/routines, docs/ROUTINES-SPEC.md).
 * Shapes mirror server/routine-store.ts and server/routine-service.ts.
 */

import { request, type RequestOptions } from './request'
import { track } from './analytics'

const BASE = '/api/routines'

function routines<T = unknown>(token: string, path: string, opts: Omit<RequestOptions, 'token'>): Promise<T> {
  return request<T>(`${BASE}${path}`, { token, jsonHeader: true, serverMessage: ['error'], ...opts })
}

export type RoutineRunStatus = 'running' | 'waiting' | 'succeeded' | 'failed' | 'canceled'
export type RoutineStepStatus = 'pending' | 'due' | 'running' | 'needs-you' | 'succeeded' | 'failed' | 'skipped' | 'canceled'

export interface RoutineStepSpec {
  id: string
  prompt: string
  after?: string
  at?: string
}

export interface Routine {
  id: string
  folder: string
  revision: number
  spec: {
    name: string
    enabled: boolean
    schedule: { cron: string; timezone: string | null }
    harness: string
    model?: string
    steps: RoutineStepSpec[]
    toolPolicy: { allow: string[] }
  }
  nextFireAt: string | null
  lastFireAt: string | null
  lastHeldAt: string | null
  lastHeldReason: string | null
  /** The zone the schedule runs in right now. */
  timeZone: string
  followsUserTimeZone: boolean
}

export interface RoutineStep {
  runId: string
  index: number
  stepId: string
  status: RoutineStepStatus
  dueAt: string | null
  startedAt: string | null
  finishedAt: string | null
  sessionId: string | null
  output: string | null
  error: string | null
}

export interface RoutineRun {
  id: string
  routineId: string
  trigger: 'schedule' | 'manual'
  firedAt: string
  status: RoutineRunStatus
  finishedAt: string | null
  error: string | null
  steps: RoutineStep[]
}

/** Routines on this machine; null when the server has no routines API (older version). */
export async function listRoutines(token: string): Promise<Routine[] | null> {
  try {
    return (await routines<{ routines: Routine[] }>(token, '', { error: 'Failed to list routines' })).routines
  } catch (err) {
    if (err instanceof Error && /\b404\b|not found/i.test(err.message)) return null
    throw err
  }
}

export async function listRoutineRuns(token: string, routineId: string, limit = 5): Promise<RoutineRun[]> {
  return (await routines<{ runs: RoutineRun[] }>(token, `/${encodeURIComponent(routineId)}/runs?limit=${limit}`, { error: 'Failed to list runs' })).runs
}

/** Run a routine's first step now, whatever its schedule. */
export async function runRoutineNow(token: string, routineId: string): Promise<RoutineRun> {
  const { run } = await routines<{ run: RoutineRun }>(token, `/${encodeURIComponent(routineId)}/trigger`, { method: 'POST', error: 'Failed to start the routine' })
  track('workflow_run_started', { kind: 'routine' })
  return run
}

/** Start a waiting follow-up step now instead of at its due time. */
export async function runStepNow(token: string, runId: string, stepId: string): Promise<RoutineRun> {
  return (await routines<{ run: RoutineRun }>(token, `/runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepId)}/run-now`, { method: 'POST', error: 'Failed to start the step' })).run
}

export async function cancelRoutineRun(token: string, runId: string): Promise<RoutineRun> {
  return (await routines<{ run: RoutineRun }>(token, `/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST', error: 'Failed to cancel the run' })).run
}
