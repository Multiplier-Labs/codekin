/** Tests for the shared cron module — nextCronMatch (matching/validation are covered via the engine and routes re-exports). */
import { describe, it, expect } from 'vitest'
import { nextCronMatch, cronMatchesDate, isValidCron, isValidTimeZone, nextCronMatchInZone, cronMatchesInZone, instantOfWallClock, wallClockIn } from './cron.js'

describe('nextCronMatch', () => {
  it('finds the next matching minute', () => {
    const after = new Date('2026-08-29T10:30:45Z')
    const next = nextCronMatch('* * * * *', after)
    expect(next.getTime()).toBe(new Date('2026-08-29T10:31:00Z').getTime())
  })

  it('rolls forward to the next daily slot when the time has passed today', () => {
    const after = new Date(2026, 7, 29, 10, 0, 0) // local 10:00
    const next = nextCronMatch('0 9 * * *', after) // daily at 09:00 local
    expect(next.getHours()).toBe(9)
    expect(next.getMinutes()).toBe(0)
    expect(next.getDate()).toBe(30)
  })

  it('falls back to +24h for an expression that never matches', () => {
    const after = new Date('2026-08-29T10:30:00Z')
    const next = nextCronMatch('*/0 * * * *', after) // invalid step — matches nothing
    expect(next.getTime()).toBe(after.getTime() + 86400000)
  })
})

describe('re-exported helpers', () => {
  it('cronMatchesDate and isValidCron agree on a valid expression', () => {
    expect(isValidCron('0 9 * * 1')).toBe(true)
    const monday9am = new Date(2026, 8, 7, 9, 0) // Mon Sep 7 2026, 09:00 local
    expect(cronMatchesDate('0 9 * * 1', monday9am)).toBe(true)
  })
})

describe('time-zone-aware matching', () => {
  it('validates IANA zones', () => {
    expect(isValidTimeZone('Europe/Berlin')).toBe(true)
    expect(isValidTimeZone('UTC')).toBe(true)
    expect(isValidTimeZone('Mars/Olympus')).toBe(false)
    expect(isValidTimeZone('')).toBe(false)
    expect(isValidTimeZone(42)).toBe(false)
  })

  it('evaluates the expression on the zone wall clock, not the server clock', () => {
    // Monday 09:00 in Berlin (winter, UTC+1) is 08:00Z.
    const next = nextCronMatchInZone('0 9 * * 1', new Date('2026-11-29T12:00:00Z'), 'Europe/Berlin')
    expect(next?.toISOString()).toBe('2026-11-30T08:00:00.000Z')
    // The same expression in New York (UTC-5) is 14:00Z.
    expect(nextCronMatchInZone('0 9 * * 1', new Date('2026-11-29T12:00:00Z'), 'America/New_York')?.toISOString())
      .toBe('2026-11-30T14:00:00.000Z')
  })

  it('handles half-hour offsets', () => {
    // 09:00 in Kolkata (UTC+5:30) is 03:30Z.
    expect(nextCronMatchInZone('0 9 * * *', new Date('2026-11-29T00:00:00Z'), 'Asia/Kolkata')?.toISOString())
      .toBe('2026-11-29T03:30:00.000Z')
  })

  it('is strictly after `after`', () => {
    const at = new Date('2026-11-30T08:00:00Z')
    expect(nextCronMatchInZone('0 9 * * 1', at, 'Europe/Berlin')?.toISOString()).toBe('2026-12-07T08:00:00.000Z')
  })

  it('fires a time skipped by spring forward at the first valid minute after it', () => {
    // Berlin skips 02:00-02:59 on 2027-03-28 (01:00Z jumps to 03:00 local).
    const next = nextCronMatchInZone('30 2 * * *', new Date('2027-03-27T23:00:00Z'), 'Europe/Berlin')
    expect(next?.toISOString()).toBe('2027-03-28T01:00:00.000Z')
    expect(cronMatchesInZone('0 3 * * *', next!, 'Europe/Berlin')).toBe(true)
    // And the day after is back to normal (02:30 CEST = 00:30Z).
    expect(nextCronMatchInZone('30 2 * * *', next!, 'Europe/Berlin')?.toISOString()).toBe('2027-03-29T00:30:00.000Z')
  })

  it('fires a repeated fall-back time once, on its first occurrence', () => {
    // Berlin repeats 02:00-02:59 on 2026-10-25: first at 00:xxZ (CEST), again at 01:xxZ (CET).
    const first = nextCronMatchInZone('30 2 * * *', new Date('2026-10-24T22:00:00Z'), 'Europe/Berlin')
    expect(first?.toISOString()).toBe('2026-10-25T00:30:00.000Z')
    // From the first occurrence, the next fire is the following day, not the repeat an hour later.
    expect(nextCronMatchInZone('30 2 * * *', first!, 'Europe/Berlin')?.toISOString()).toBe('2026-10-26T01:30:00.000Z')
  })

  it('resolves wall clock times to instants', () => {
    expect(instantOfWallClock({ year: 2026, month: 7, day: 1, hour: 9, minute: 0 }, 'Europe/Berlin').toISOString()).toBe('2026-07-01T07:00:00.000Z')
    expect(wallClockIn(new Date('2026-07-01T07:00:00Z'), 'Europe/Berlin')).toEqual({ year: 2026, month: 7, day: 1, hour: 9, minute: 0 })
  })

  it('returns null for an invalid or never-matching expression', () => {
    expect(nextCronMatchInZone('*/0 * * * *', new Date(), 'UTC')).toBeNull()
    expect(nextCronMatchInZone('0 0 31 2 *', new Date(), 'UTC')).toBeNull()
  })
})
