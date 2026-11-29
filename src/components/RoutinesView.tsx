/**
 * Routines tab in Automations (docs/ROUTINES-SPEC.md): each routine with its
 * schedule in its timezone, the next and last run, and manual controls.
 *
 * - Run now: start the routine's first step immediately, whatever its
 *   schedule (also for a disabled routine). Its follow-ups then wait their
 *   usual delay.
 * - Run now on a waiting follow-up: start that step without waiting.
 * - Cancel: stop a running step's agent and drop the rest of the run.
 *
 * Routines are created and edited through /api/routines for now; the editor
 * comes later.
 */

import { useCallback, useEffect, useState } from 'react'
import { IconPlayerPlay, IconPlayerStop, IconExternalLink, IconCalendarRepeat, IconAlertTriangle } from '@tabler/icons-react'
import {
  cancelRoutineRun,
  listRoutineRuns,
  listRoutines,
  runRoutineNow,
  runStepNow,
  type Routine,
  type RoutineRun,
  type RoutineStep,
} from '../lib/routinesApi'
import { subscribeWorkflowEvents } from '../lib/workflowEvents'
import { describeCron, formatTime } from '../lib/workflowHelpers'
import { routineStatusBadge, runSummary } from '../lib/routineHelpers'

interface Props {
  token: string
  onNavigateToSession?: (sessionId: string) => void
}

const ACTIVE_RUN = new Set(['running', 'waiting'])

const button = 'flex flex-shrink-0 items-center gap-1 rounded-control px-2 py-1 text-meta font-medium transition-colors disabled:opacity-50'
const primaryButton = `${button} bg-primary-8 text-on-primary hover:bg-primary-7`
const quietButton = `${button} border border-edge text-ink-muted hover:text-ink hover:bg-surface-raised`

export function RoutinesView({ token, onNavigateToSession }: Props) {
  const [items, setItems] = useState<Routine[] | null | undefined>(undefined)
  const [runs, setRuns] = useState<Record<string, RoutineRun | undefined>>({})
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async () => {
    const list = await listRoutines(token)
    const latest: Record<string, RoutineRun | undefined> = {}
    if (list) {
      await Promise.all(list.map(async (r) => {
        latest[r.id] = (await listRoutineRuns(token, r.id, 1))[0]
      }))
    }
    return { list, latest }
  }, [token])

  const refresh = useCallback(async () => {
    try {
      const { list, latest } = await load()
      setItems(list)
      setRuns(latest)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load routines')
    }
  }, [load])

  useEffect(() => {
    let cancelled = false
    load()
      .then(({ list, latest }) => {
        if (cancelled) return
        setItems(list)
        setRuns(latest)
      })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load routines') })
    return () => { cancelled = true }
  }, [load])

  useEffect(() => {
    const poll = setInterval(() => { void refresh() }, 30_000)
    let debounce: ReturnType<typeof setTimeout> | null = null
    const unsubscribe = subscribeWorkflowEvents((event) => {
      if (event.engine !== 'routine') return
      if (debounce) clearTimeout(debounce)
      debounce = setTimeout(() => { void refresh() }, 300)
    })
    return () => {
      clearInterval(poll)
      if (debounce) clearTimeout(debounce)
      unsubscribe()
    }
  }, [refresh])

  const act = useCallback(async (key: string, fn: () => Promise<RoutineRun>, routineId: string) => {
    setBusy(key)
    setError(null)
    try {
      const run = await fn()
      setRuns(prev => ({ ...prev, [routineId]: run }))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed')
    } finally {
      setBusy(null)
    }
  }, [])

  if (items === undefined) {
    return <div className="px-4 py-10 text-center text-body text-ink-muted">Loading routines…</div>
  }
  if (items === null) {
    return <div className="px-4 py-10 text-center text-body text-ink-muted">This Codekin server has no routines yet. Update it to use them.</div>
  }

  return (
    <div className="flex-1 overflow-y-auto">
      {error && <div className="border-b border-error-9/50 bg-error-10/40 px-4 py-2 text-body text-error-4">{error}</div>}
      {items.length === 0 ? (
        <div className="px-4 py-10 text-center text-body text-ink-muted">
          No routines yet. Create one with the routines API (see API-REFERENCE.md, Routines).
        </div>
      ) : (
        <ul className="divide-y divide-edge">
          {items.map((routine) => {
            const run = runs[routine.id]
            const activeStep: RoutineStep | undefined = run?.steps.find(s => s.status === 'running' || s.status === 'needs-you')
            const dueStep = run?.steps.find(s => s.status === 'due')
            const runActive = run ? ACTIVE_RUN.has(run.status) : false
            return (
              <li key={routine.id} className="flex flex-col gap-1.5 px-4 py-3">
                <div className="flex items-center gap-2">
                  <IconCalendarRepeat size={15} stroke={2} className="flex-shrink-0 text-ink-faint" />
                  <span className="truncate text-body font-medium text-ink">{routine.spec.name}</span>
                  {!routine.spec.enabled && (
                    <span className="rounded-control bg-edge-strong px-1.5 py-0.5 text-micro text-ink-muted">paused</span>
                  )}
                  <span className="ml-auto flex items-center gap-1.5">
                    <button
                      className={primaryButton}
                      disabled={busy !== null || activeStep !== undefined}
                      title={activeStep ? 'A step of this routine is running' : 'Run the first step now'}
                      onClick={() => { void act(`run:${routine.id}`, () => runRoutineNow(token, routine.id), routine.id) }}
                    >
                      <IconPlayerPlay size={13} stroke={2} />
                      {busy === `run:${routine.id}` ? 'Starting…' : 'Run now'}
                    </button>
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-ink-muted">
                  <span>
                    {describeCron(routine.spec.schedule.cron)}, {routine.timeZone}
                    {routine.followsUserTimeZone ? ' (your timezone)' : ''}
                  </span>
                  <span>Next: {routine.spec.enabled ? formatTime(routine.nextFireAt) : 'paused'}</span>
                  <span>{routine.spec.steps.length === 1 ? '1 step' : `${routine.spec.steps.length} steps`}</span>
                </div>
                {routine.lastHeldReason && routine.lastHeldAt && (!run || routine.lastHeldAt > run.firedAt) && (
                  <div className="flex items-center gap-1 text-meta text-warning-3">
                    <IconAlertTriangle size={13} stroke={2} className="flex-shrink-0" />
                    <span className="truncate">{routine.lastHeldReason}</span>
                  </div>
                )}
                {run && (
                  <div className="flex flex-wrap items-center gap-2 text-meta">
                    <span className={`inline-flex items-center rounded-control px-1.5 py-0.5 font-medium ${routineStatusBadge(activeStep?.status ?? run.status)}`}>
                      {activeStep?.status ?? run.status}
                    </span>
                    <span className="truncate text-ink-muted">
                      {run.trigger === 'manual' ? 'Manual run' : 'Scheduled run'} {formatTime(run.firedAt)} · {runSummary(run)}
                    </span>
                    <span className="ml-auto flex items-center gap-1.5">
                      {(activeStep ?? [...run.steps].reverse().find(s => s.sessionId))?.sessionId && onNavigateToSession && (
                        <button
                          className={quietButton}
                          onClick={() => {
                            const id = (activeStep ?? [...run.steps].reverse().find(s => s.sessionId))?.sessionId
                            if (id) onNavigateToSession(id)
                          }}
                        >
                          <IconExternalLink size={13} stroke={2} />
                          {activeStep?.status === 'needs-you' ? 'Answer' : 'Open session'}
                        </button>
                      )}
                      {dueStep && (
                        <button
                          className={primaryButton}
                          disabled={busy !== null}
                          title={`Run ${dueStep.stepId} now instead of ${formatTime(dueStep.dueAt)}`}
                          onClick={() => { void act(`step:${run.id}`, () => runStepNow(token, run.id, dueStep.stepId), routine.id) }}
                        >
                          <IconPlayerPlay size={13} stroke={2} />
                          {busy === `step:${run.id}` ? 'Starting…' : `Run ${dueStep.stepId} now`}
                        </button>
                      )}
                      {runActive && (
                        <button
                          className={quietButton}
                          disabled={busy !== null}
                          onClick={() => { void act(`cancel:${run.id}`, () => cancelRoutineRun(token, run.id), routine.id) }}
                        >
                          <IconPlayerStop size={13} stroke={2} />
                          Cancel
                        </button>
                      )}
                    </span>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
