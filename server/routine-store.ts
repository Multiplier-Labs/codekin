/**
 * Durable state for routines (docs/ROUTINES-SPEC.md "Model" and "Runs").
 *
 * Four tables in the shared runs.db, same conventions as the other stores
 * (better-sqlite3, WAL, 0o600, JSON as TEXT, ':memory:' for tests):
 *
 *   routines           — one row per routine: current spec, revision, schedule bookkeeping
 *   routine_revisions  — every spec a routine has had (append-only)
 *   routine_runs       — one row per fire, with the spec and zone it froze
 *   routine_steps      — one row per step of a run; a follow-up waits here as `due`
 *
 * Deleting a routine hides it but keeps its revisions and runs.
 */

import Database from 'better-sqlite3'
import { chmodSync, existsSync } from 'fs'
import { randomUUID } from 'crypto'
import { jsonParse } from './json-parse.js'
import { defaultRunsDbPath } from './run-db.js'
import type { RoutineSpec } from './routine-spec.js'

export type RoutineRunStatus = 'running' | 'waiting' | 'succeeded' | 'failed' | 'canceled'
export type RoutineStepStatus = 'pending' | 'due' | 'running' | 'needs-you' | 'succeeded' | 'failed' | 'skipped' | 'canceled'
export type RoutineTrigger = 'schedule' | 'manual'

export const TERMINAL_RUN_STATUSES: ReadonlySet<RoutineRunStatus> = new Set(['succeeded', 'failed', 'canceled'])
export const TERMINAL_STEP_STATUSES: ReadonlySet<RoutineStepStatus> = new Set(['succeeded', 'failed', 'skipped', 'canceled'])

export interface Routine {
  id: string
  /** The routine's working folder (fixed at creation). */
  folder: string
  revision: number
  spec: RoutineSpec
  createdAt: string
  updatedAt: string
  nextFireAt: string | null
  lastFireAt: string | null
  lastHeldAt: string | null
  lastHeldReason: string | null
}

export interface RoutineRevision {
  routineId: string
  revision: number
  spec: RoutineSpec
  createdAt: string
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
  revision: number
  /** The spec as it was when the run fired. */
  spec: RoutineSpec
  /** The effective zone at fire time; follow-up `at` times use it. */
  timeZone: string
  trigger: RoutineTrigger
  scheduledFor: string | null
  firedAt: string
  status: RoutineRunStatus
  finishedAt: string | null
  error: string | null
}

export type RoutineRunWithSteps = RoutineRun & { steps: RoutineStep[] }

export class RoutineStore {
  private db: Database.Database

  constructor(dbPath?: string) {
    const resolved = dbPath ?? defaultRunsDbPath()
    this.db = new Database(resolved, { fileMustExist: false })
    if (resolved !== ':memory:' && existsSync(resolved)) chmodSync(resolved, 0o600)
    this.db.pragma('journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS routines (
        id TEXT PRIMARY KEY,
        folder TEXT NOT NULL,
        revision INTEGER NOT NULL,
        spec TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        next_fire_at TEXT,
        last_fire_at TEXT,
        last_held_at TEXT,
        last_held_reason TEXT
      );
      CREATE TABLE IF NOT EXISTS routine_revisions (
        routine_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        spec TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (routine_id, revision)
      );
      CREATE TABLE IF NOT EXISTS routine_runs (
        id TEXT PRIMARY KEY,
        routine_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        spec TEXT NOT NULL,
        time_zone TEXT NOT NULL,
        trigger TEXT NOT NULL,
        scheduled_for TEXT,
        fired_at TEXT NOT NULL,
        status TEXT NOT NULL,
        finished_at TEXT,
        error TEXT
      );
      CREATE TABLE IF NOT EXISTS routine_steps (
        run_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        step_id TEXT NOT NULL,
        status TEXT NOT NULL,
        due_at TEXT,
        started_at TEXT,
        finished_at TEXT,
        session_id TEXT,
        output TEXT,
        error TEXT,
        PRIMARY KEY (run_id, idx)
      );
      CREATE INDEX IF NOT EXISTS idx_routine_runs_routine ON routine_runs(routine_id, fired_at);
      CREATE INDEX IF NOT EXISTS idx_routine_runs_status ON routine_runs(status);
      CREATE INDEX IF NOT EXISTS idx_routine_steps_status ON routine_steps(status, due_at);
    `)
  }

  close(): void {
    this.db.close()
  }

  // -------------------------------------------------------------------------
  // Routines
  // -------------------------------------------------------------------------

  private rowToRoutine(row: Record<string, unknown>): Routine {
    return {
      id: row.id as string,
      folder: row.folder as string,
      revision: row.revision as number,
      spec: jsonParse(row.spec as string) as RoutineSpec,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
      nextFireAt: (row.next_fire_at as string | null) ?? null,
      lastFireAt: (row.last_fire_at as string | null) ?? null,
      lastHeldAt: (row.last_held_at as string | null) ?? null,
      lastHeldReason: (row.last_held_reason as string | null) ?? null,
    }
  }

  createRoutine(input: { id?: string; folder: string; spec: RoutineSpec; nextFireAt: string | null }, now = new Date()): Routine {
    const id = input.id ?? `rt_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const at = now.toISOString()
    const spec = JSON.stringify(input.spec)
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO routines (id, folder, revision, spec, created_at, updated_at, next_fire_at) VALUES (?, ?, 1, ?, ?, ?, ?)`)
        .run(id, input.folder, spec, at, at, input.nextFireAt)
      this.db.prepare(`INSERT INTO routine_revisions (routine_id, revision, spec, created_at) VALUES (?, 1, ?, ?)`).run(id, spec, at)
    })()
    return this.getRoutine(id)!
  }

  getRoutine(id: string): Routine | null {
    const row = this.db.prepare(`SELECT * FROM routines WHERE id = ? AND deleted_at IS NULL`).get(id) as Record<string, unknown> | undefined
    return row ? this.rowToRoutine(row) : null
  }

  listRoutines(): Routine[] {
    return (this.db.prepare(`SELECT * FROM routines WHERE deleted_at IS NULL ORDER BY created_at`).all() as Record<string, unknown>[])
      .map(r => this.rowToRoutine(r))
  }

  /** Store a new revision. Returns null when the routine is gone; throws on a stale `expectedRevision`. */
  updateRoutine(id: string, spec: RoutineSpec, nextFireAt: string | null, expectedRevision?: number, now = new Date()): Routine | null {
    const current = this.getRoutine(id)
    if (!current) return null
    if (expectedRevision !== undefined && expectedRevision !== current.revision) {
      throw new RoutineConflictError(current.revision)
    }
    const revision = current.revision + 1
    const at = now.toISOString()
    const json = JSON.stringify(spec)
    this.db.transaction(() => {
      this.db.prepare(`UPDATE routines SET spec = ?, revision = ?, updated_at = ?, next_fire_at = ? WHERE id = ?`).run(json, revision, at, nextFireAt, id)
      this.db.prepare(`INSERT INTO routine_revisions (routine_id, revision, spec, created_at) VALUES (?, ?, ?, ?)`).run(id, revision, json, at)
    })()
    return this.getRoutine(id)
  }

  deleteRoutine(id: string, now = new Date()): boolean {
    return this.db.prepare(`UPDATE routines SET deleted_at = ?, next_fire_at = NULL WHERE id = ? AND deleted_at IS NULL`).run(now.toISOString(), id).changes > 0
  }

  listRevisions(id: string): RoutineRevision[] {
    return (this.db.prepare(`SELECT * FROM routine_revisions WHERE routine_id = ? ORDER BY revision DESC`).all(id) as Record<string, unknown>[])
      .map(r => ({ routineId: r.routine_id as string, revision: r.revision as number, spec: jsonParse(r.spec as string) as RoutineSpec, createdAt: r.created_at as string }))
  }

  setNextFire(id: string, nextFireAt: string | null): void {
    this.db.prepare(`UPDATE routines SET next_fire_at = ? WHERE id = ?`).run(nextFireAt, id)
  }

  recordFired(id: string, firedAt: string, nextFireAt: string | null): void {
    this.db.prepare(`UPDATE routines SET last_fire_at = ?, next_fire_at = ? WHERE id = ?`).run(firedAt, nextFireAt, id)
  }

  recordHeld(id: string, reason: string, at: string, nextFireAt: string | null): void {
    this.db.prepare(`UPDATE routines SET last_held_at = ?, last_held_reason = ?, next_fire_at = ? WHERE id = ?`).run(at, reason, nextFireAt, id)
  }

  /** Enabled routines whose next fire is due. */
  dueRoutines(now: Date): Routine[] {
    return (this.db.prepare(`SELECT * FROM routines WHERE deleted_at IS NULL AND next_fire_at IS NOT NULL AND next_fire_at <= ? ORDER BY next_fire_at`)
      .all(now.toISOString()) as Record<string, unknown>[])
      .map(r => this.rowToRoutine(r))
      .filter(r => r.spec.enabled)
  }

  // -------------------------------------------------------------------------
  // Runs and steps
  // -------------------------------------------------------------------------

  private rowToRun(row: Record<string, unknown>): RoutineRun {
    return {
      id: row.id as string,
      routineId: row.routine_id as string,
      revision: row.revision as number,
      spec: jsonParse(row.spec as string) as RoutineSpec,
      timeZone: row.time_zone as string,
      trigger: row.trigger as RoutineTrigger,
      scheduledFor: (row.scheduled_for as string | null) ?? null,
      firedAt: row.fired_at as string,
      status: row.status as RoutineRunStatus,
      finishedAt: (row.finished_at as string | null) ?? null,
      error: (row.error as string | null) ?? null,
    }
  }

  private rowToStep(row: Record<string, unknown>): RoutineStep {
    return {
      runId: row.run_id as string,
      index: row.idx as number,
      stepId: row.step_id as string,
      status: row.status as RoutineStepStatus,
      dueAt: (row.due_at as string | null) ?? null,
      startedAt: (row.started_at as string | null) ?? null,
      finishedAt: (row.finished_at as string | null) ?? null,
      sessionId: (row.session_id as string | null) ?? null,
      output: (row.output as string | null) ?? null,
      error: (row.error as string | null) ?? null,
    }
  }

  /** Create a run with its first step due now and the rest pending. */
  createRun(input: { routine: Routine; timeZone: string; trigger: RoutineTrigger; scheduledFor: string | null }, now = new Date()): RoutineRunWithSteps {
    const id = `rr_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const at = now.toISOString()
    const { routine } = input
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO routine_runs (id, routine_id, revision, spec, time_zone, trigger, scheduled_for, fired_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running')`)
        .run(id, routine.id, routine.revision, JSON.stringify(routine.spec), input.timeZone, input.trigger, input.scheduledFor, at)
      const insert = this.db.prepare(`INSERT INTO routine_steps (run_id, idx, step_id, status, due_at) VALUES (?, ?, ?, ?, ?)`)
      routine.spec.steps.forEach((step, i) => insert.run(id, i, step.id, i === 0 ? 'due' : 'pending', i === 0 ? at : null))
    })()
    return this.getRun(id)!
  }

  getRun(id: string): RoutineRunWithSteps | null {
    const row = this.db.prepare(`SELECT * FROM routine_runs WHERE id = ?`).get(id) as Record<string, unknown> | undefined
    if (!row) return null
    return { ...this.rowToRun(row), steps: this.listSteps(id) }
  }

  listSteps(runId: string): RoutineStep[] {
    return (this.db.prepare(`SELECT * FROM routine_steps WHERE run_id = ? ORDER BY idx`).all(runId) as Record<string, unknown>[])
      .map(r => this.rowToStep(r))
  }

  listRuns(opts: { routineId?: string; status?: RoutineRunStatus; limit?: number } = {}): RoutineRunWithSteps[] {
    const where: string[] = []
    const params: unknown[] = []
    if (opts.routineId) { where.push('routine_id = ?'); params.push(opts.routineId) }
    if (opts.status) { where.push('status = ?'); params.push(opts.status) }
    params.push(Math.min(Math.max(opts.limit ?? 50, 1), 500))
    const rows = this.db.prepare(`SELECT * FROM routine_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY fired_at DESC, rowid DESC LIMIT ?`)
      .all(...params) as Record<string, unknown>[]
    return rows.map(r => ({ ...this.rowToRun(r), steps: this.listSteps(r.id as string) }))
  }

  /** The routine's run that is executing a step right now (single-flight). */
  activeRunFor(routineId: string): RoutineRun | null {
    const row = this.db.prepare(`SELECT * FROM routine_runs WHERE routine_id = ? AND status = 'running' ORDER BY fired_at DESC LIMIT 1`).get(routineId) as Record<string, unknown> | undefined
    return row ? this.rowToRun(row) : null
  }

  updateRun(id: string, patch: Partial<Pick<RoutineRun, 'status' | 'finishedAt' | 'error'>>): void {
    const sets: string[] = []
    const params: unknown[] = []
    if (patch.status !== undefined) { sets.push('status = ?'); params.push(patch.status) }
    if (patch.finishedAt !== undefined) { sets.push('finished_at = ?'); params.push(patch.finishedAt) }
    if (patch.error !== undefined) { sets.push('error = ?'); params.push(patch.error) }
    if (!sets.length) return
    this.db.prepare(`UPDATE routine_runs SET ${sets.join(', ')} WHERE id = ?`).run(...params, id)
  }

  updateStep(runId: string, index: number, patch: Partial<Pick<RoutineStep, 'status' | 'dueAt' | 'startedAt' | 'finishedAt' | 'sessionId' | 'output' | 'error'>>): void {
    const columns: Record<string, string> = {
      status: 'status', dueAt: 'due_at', startedAt: 'started_at', finishedAt: 'finished_at', sessionId: 'session_id', output: 'output', error: 'error',
    }
    const sets: string[] = []
    const params: unknown[] = []
    for (const [key, column] of Object.entries(columns)) {
      const value = patch[key as keyof typeof patch]
      if (value !== undefined) { sets.push(`${column} = ?`); params.push(value) }
    }
    if (!sets.length) return
    this.db.prepare(`UPDATE routine_steps SET ${sets.join(', ')} WHERE run_id = ? AND idx = ?`).run(...params, runId, index)
  }

  /** Steps whose due time has come, oldest first. */
  dueSteps(now: Date, limit = 10): RoutineStep[] {
    return (this.db.prepare(`SELECT * FROM routine_steps WHERE status = 'due' AND due_at <= ? ORDER BY due_at LIMIT ?`).all(now.toISOString(), limit) as Record<string, unknown>[])
      .map(r => this.rowToStep(r))
  }

  /** Steps that were executing (running or waiting on the user). */
  inFlightSteps(): RoutineStep[] {
    return (this.db.prepare(`SELECT * FROM routine_steps WHERE status IN ('running', 'needs-you')`).all() as Record<string, unknown>[])
      .map(r => this.rowToStep(r))
  }

  /** The step a session belongs to, if it is a routine step session. */
  stepForSession(sessionId: string): RoutineStep | null {
    const row = this.db.prepare(`SELECT * FROM routine_steps WHERE session_id = ? ORDER BY started_at DESC LIMIT 1`).get(sessionId) as Record<string, unknown> | undefined
    return row ? this.rowToStep(row) : null
  }
}

export class RoutineConflictError extends Error {
  constructor(readonly currentRevision: number) {
    super(`The routine changed since you read it (now at revision ${currentRevision})`)
    this.name = 'RoutineConflictError'
  }
}
