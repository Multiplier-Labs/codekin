/** Display helpers for routines (RoutinesView). */

import type { RoutineRun } from './routinesApi'
import { formatTime } from './workflowHelpers'

/** Badge classes for run and step statuses. */
export function routineStatusBadge(status: string): string {
  switch (status) {
    case 'succeeded': return 'bg-success-7 text-success-2'
    case 'failed': return 'bg-error-8 text-error-2'
    case 'canceled':
    case 'skipped': return 'bg-warning-8 text-warning-2'
    case 'needs-you': return 'bg-warning-7 text-warning-1 animate-pulse'
    case 'running': return 'bg-accent-8 text-accent-2 animate-pulse'
    default: return 'bg-edge-strong text-ink'
  }
}

/** What to show for a run, in one line: the step that matters most right now. */
export function runSummary(run: RoutineRun): string {
  const active = run.steps.find(s => s.status === 'running' || s.status === 'needs-you')
  if (active) return active.status === 'needs-you' ? `${active.stepId} needs you` : `${active.stepId} running`
  const due = run.steps.find(s => s.status === 'due')
  if (due) return `${due.stepId} due ${formatTime(due.dueAt)}`
  if (run.status === 'failed') return run.error ?? 'failed'
  return `${run.status} ${formatTime(run.finishedAt ?? run.firedAt)}`
}
