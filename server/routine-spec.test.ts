import { describe, it, expect } from 'vitest'
import { parseDelay, parseRoutineSpec, patchRoutineSpec, RoutineValidationError } from './routine-spec.js'
import { isoInZone, stepDueAt } from './routine-schedule.js'

const base = {
  name: 'Weekly team survey',
  schedule: { cron: '0 9 * * 1' },
  steps: [
    { prompt: 'Pick two async items and prepare a survey post.' },
    { id: 'follow-up', after: '24h', prompt: 'Read the replies and record the decisions.' },
  ],
}

describe('parseRoutineSpec', () => {
  it('fills in defaults: enabled, follow the user timezone, collapse, Claude, 30-minute steps', () => {
    const spec = parseRoutineSpec(base)
    expect(spec).toMatchObject({
      name: 'Weekly team survey',
      enabled: true,
      schedule: { cron: '0 9 * * 1', timezone: null },
      catchUp: 'collapse',
      maxLateMinutes: 720,
      harness: 'claude',
      stepTimeoutMinutes: 30,
      toolPolicy: { allow: [] },
    })
    expect(spec.steps.map(s => s.id)).toEqual(['main', 'follow-up'])
  })

  it('rejects unknown fields instead of dropping them', () => {
    expect(() => parseRoutineSpec({ ...base, notify: 'always' })).toThrow(/Unknown field in routine: notify/)
    expect(() => parseRoutineSpec({ ...base, schedule: { cron: '0 9 * * 1', tz: 'UTC' } })).toThrow(/Unknown field in schedule: tz/)
  })

  it('validates the schedule and timezone', () => {
    expect(() => parseRoutineSpec({ ...base, schedule: { cron: 'every monday' } })).toThrow(RoutineValidationError)
    expect(() => parseRoutineSpec({ ...base, schedule: { cron: '0 9 * * 1', timezone: 'Mars/Olympus' } })).toThrow(/IANA/)
    expect(parseRoutineSpec({ ...base, schedule: { cron: '0  9 * *   1', timezone: 'Europe/Berlin' } }).schedule)
      .toEqual({ cron: '0 9 * * 1', timezone: 'Europe/Berlin' })
  })

  it('requires delays on follow-ups and forbids them on the first step', () => {
    expect(() => parseRoutineSpec({ ...base, steps: [{ prompt: 'x', after: '1h' }] })).toThrow(/first step/)
    expect(() => parseRoutineSpec({ ...base, steps: [{ prompt: 'x' }, { prompt: 'y' }] })).toThrow(/after is required/)
    expect(() => parseRoutineSpec({ ...base, steps: [{ prompt: 'x' }, { prompt: 'y', after: 'tomorrow' }] })).toThrow(/delay/)
    expect(() => parseRoutineSpec({ ...base, steps: [{ prompt: 'x' }, { prompt: 'y', after: '1d', at: '9am' }] })).toThrow(/HH:MM/)
    expect(() => parseRoutineSpec({ ...base, steps: [{ id: 'a', prompt: 'x' }, { id: 'a', prompt: 'y', after: '1h' }] })).toThrow(/duplicate/)
  })

  it('allows wildcards only on MCP tools', () => {
    expect(parseRoutineSpec({ ...base, toolPolicy: { allow: ['mcp__notes__*', 'mcp__chat__get_*', 'WebFetch', 'Bash(gh pr:*)'] } }).toolPolicy.allow)
      .toEqual(['mcp__notes__*', 'mcp__chat__get_*', 'WebFetch', 'Bash(gh pr:*)'])
    expect(() => parseRoutineSpec({ ...base, toolPolicy: { allow: ['*'] } })).toThrow()
    expect(() => parseRoutineSpec({ ...base, toolPolicy: { allow: ['Web*'] } })).toThrow(/wildcards/)
    expect(() => parseRoutineSpec({ ...base, toolPolicy: { allow: ['mcp__*'] } })).toThrow(/wildcards/)
  })

  it('patches by merging and revalidating the whole routine', () => {
    const spec = parseRoutineSpec({ ...base, model: 'claude-opus-5-5' })
    const patched = patchRoutineSpec(spec, { schedule: { timezone: 'America/New_York' }, enabled: false, model: null })
    expect(patched.schedule).toEqual({ cron: '0 9 * * 1', timezone: 'America/New_York' })
    expect(patched.enabled).toBe(false)
    expect(patched.model).toBeUndefined()
    expect(() => patchRoutineSpec(spec, { steps: [] })).toThrow(/non-empty/)
  })
})

describe('delays and due times', () => {
  it('parses delays within 1 minute to 14 days', () => {
    expect(parseDelay('90m')).toBe(90 * 60_000)
    expect(parseDelay('24h')).toBe(86_400_000)
    expect(parseDelay('2d')).toBe(2 * 86_400_000)
    expect(parseDelay('0m')).toBeNull()
    expect(parseDelay('15d')).toBeNull()
  })

  it('due time is elapsed time after the previous step', () => {
    expect(stepDueAt({ id: 'f', prompt: 'x', after: '24h' }, new Date('2026-11-30T08:20:00Z'), 'Europe/Berlin').toISOString())
      .toBe('2026-12-01T08:20:00.000Z')
  })

  it('rounds up to the next `at` wall-clock time in the zone', () => {
    // Done Monday 09:20 Berlin; "1d at 09:00" is Wednesday 09:00 (Tuesday 09:00 is less than a day later).
    expect(stepDueAt({ id: 'f', prompt: 'x', after: '1d', at: '09:00' }, new Date('2026-11-30T08:20:00Z'), 'Europe/Berlin').toISOString())
      .toBe('2026-12-02T08:00:00.000Z')
    // Done Monday 08:00 Berlin: Tuesday 09:00 is more than a day later.
    expect(stepDueAt({ id: 'f', prompt: 'x', after: '1d', at: '09:00' }, new Date('2026-11-30T07:00:00Z'), 'Europe/Berlin').toISOString())
      .toBe('2026-12-01T08:00:00.000Z')
  })

  it('formats instants with the zone offset', () => {
    expect(isoInZone(new Date('2026-12-07T08:00:00Z'), 'Europe/Berlin')).toBe('2026-12-07T09:00:00+01:00')
    expect(isoInZone(new Date('2026-07-01T07:00:00Z'), 'Europe/Berlin')).toBe('2026-07-01T09:00:00+02:00')
    expect(isoInZone(new Date('2026-12-07T08:00:00Z'), 'America/New_York')).toBe('2026-12-07T03:00:00-05:00')
  })
})
