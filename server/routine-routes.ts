/**
 * REST API for routines (docs/ROUTINES-SPEC.md "API"), mounted at
 * /api/routines, plus the user timezone setting at /api/settings/timezone.
 *
 * User token only: routines run agent sessions with pre-approved tools, so
 * only the user creates or changes them.
 */

import { Router } from 'express'
import type { Request, Response } from 'express'
import { RoutineValidationError } from './routine-spec.js'
import { RoutineConflictError } from './routine-store.js'
import { RoutineNotFoundError, RoutineStateError, type RoutineService } from './routine-service.js'
import { userTimeZoneState, writeUserTimeZone, type SettingsStore } from './user-timezone.js'

type VerifyFn = (token: string | undefined) => boolean
type ExtractFn = (req: Request) => string | undefined

const ID_RE = /^[a-z]{2}_[a-z0-9]{6,32}$/
const STEP_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/

function sendError(res: Response, err: unknown): void {
  if (err instanceof RoutineValidationError) { res.status(400).json({ error: err.message }); return }
  if (err instanceof RoutineNotFoundError) { res.status(404).json({ error: err.message }); return }
  if (err instanceof RoutineStateError) { res.status(409).json({ error: err.message }); return }
  if (err instanceof RoutineConflictError) { res.status(409).json({ error: err.message, currentRevision: err.currentRevision }); return }
  console.error('[routines] Request failed:', err)
  res.status(500).json({ error: 'Internal error' })
}

export function createRoutineRouter(verifyToken: VerifyFn, extractToken: ExtractFn, service: RoutineService): Router {
  const router = Router()

  router.use((req: Request, res: Response, next: () => void) => {
    if (!verifyToken(extractToken(req))) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    next()
  })

  const idParam = (req: Request, res: Response, name: string): string | null => {
    const value = req.params[name]
    if (typeof value !== 'string' || !ID_RE.test(value)) {
      res.status(404).json({ error: 'Not found' })
      return null
    }
    return value
  }

  router.get('/', (_req, res) => {
    try {
      res.json({ routines: service.list().map(r => service.describe(r)) })
    } catch (err) { sendError(res, err) }
  })

  router.post('/', (req, res) => {
    try {
      const routine = service.create(req.body)
      res.status(201).json({ routine: service.describe(routine) })
    } catch (err) { sendError(res, err) }
  })

  // Run routes come before /:id so "runs" is never read as a routine id.
  router.get('/runs/:runId', (req, res) => {
    const runId = idParam(req, res, 'runId')
    if (!runId) return
    try { res.json({ run: service.getRun(runId) }) } catch (err) { sendError(res, err) }
  })

  router.post('/runs/:runId/cancel', (req, res) => {
    const runId = idParam(req, res, 'runId')
    if (!runId) return
    try { res.json({ run: service.cancel(runId) }) } catch (err) { sendError(res, err) }
  })

  router.post('/runs/:runId/steps/:stepId/:action', (req, res) => {
    const runId = idParam(req, res, 'runId')
    if (!runId) return
    const { stepId, action } = req.params
    if (!STEP_ID_RE.test(stepId) || (action !== 'run-now' && action !== 'skip')) {
      res.status(404).json({ error: 'Not found' })
      return
    }
    try {
      res.json({ run: action === 'run-now' ? service.runStepNow(runId, stepId) : service.skipStep(runId, stepId) })
    } catch (err) { sendError(res, err) }
  })

  router.get('/:id', (req, res) => {
    const id = idParam(req, res, 'id')
    if (!id) return
    try { res.json({ routine: service.describe(service.get(id)) }) } catch (err) { sendError(res, err) }
  })

  router.patch('/:id', (req, res) => {
    const id = idParam(req, res, 'id')
    if (!id) return
    const body = (req.body ?? {}) as { patch?: unknown; expectedRevision?: unknown }
    if (body.expectedRevision !== undefined && (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision))) {
      res.status(400).json({ error: 'expectedRevision must be an integer' })
      return
    }
    try {
      const routine = service.update(id, body.patch, body.expectedRevision)
      res.json({ routine: service.describe(routine) })
    } catch (err) { sendError(res, err) }
  })

  router.delete('/:id', (req, res) => {
    const id = idParam(req, res, 'id')
    if (!id) return
    try {
      service.delete(id)
      res.json({ ok: true })
    } catch (err) { sendError(res, err) }
  })

  router.get('/:id/revisions', (req, res) => {
    const id = idParam(req, res, 'id')
    if (!id) return
    try {
      service.get(id)
      res.json({ revisions: service.listRevisions(id) })
    } catch (err) { sendError(res, err) }
  })

  router.post('/:id/trigger', (req, res) => {
    const id = idParam(req, res, 'id')
    if (!id) return
    try { res.status(201).json({ run: service.trigger(id) }) } catch (err) { sendError(res, err) }
  })

  router.get('/:id/runs', (req, res) => {
    const id = idParam(req, res, 'id')
    if (!id) return
    const limit = Number(req.query.limit ?? 20)
    try {
      service.get(id)
      res.json({ runs: service.listRuns({ routineId: id, limit: Number.isFinite(limit) ? limit : 20 }) })
    } catch (err) { sendError(res, err) }
  })

  return router
}

/** GET/PUT /api/settings/timezone: the user's timezone that routines follow by default. */
export function createTimeZoneRouter(
  verifyToken: VerifyFn,
  extractToken: ExtractFn,
  settings: SettingsStore,
  onChange: () => void,
): Router {
  const router = Router()

  router.get('/api/settings/timezone', (req, res) => {
    if (!verifyToken(extractToken(req))) return res.status(401).json({ error: 'Unauthorized' })
    res.json(userTimeZoneState(settings))
  })

  // `{ timeZone, onlyIfUnset? }`. Clients send `onlyIfUnset: true` when
  // filling the setting in from the browser, so a deliberate choice wins.
  router.put('/api/settings/timezone', (req, res) => {
    if (!verifyToken(extractToken(req))) return res.status(401).json({ error: 'Unauthorized' })
    const body = (req.body ?? {}) as { timeZone?: unknown; onlyIfUnset?: unknown }
    if (typeof body.timeZone !== 'string') return res.status(400).json({ error: 'timeZone must be an IANA time zone such as "Europe/Berlin"' })
    try {
      const changed = writeUserTimeZone(settings, body.timeZone, { onlyIfUnset: body.onlyIfUnset === true })
      if (changed) onChange()
      res.json({ ...userTimeZoneState(settings), changed })
    } catch {
      res.status(400).json({ error: 'timeZone must be an IANA time zone such as "Europe/Berlin"' })
    }
  })

  return router
}
