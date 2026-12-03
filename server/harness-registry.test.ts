/** Tests for the harness registry — coverage of every provider, dispatch to the right adapter, and the claude fallback. */
import { describe, it, expect } from 'vitest'
import { HARNESSES, getHarness, takesDirsAtSpawn, type CreateProcessContext } from './harness-registry.js'
import { geminiAcpArgs, geminiVersionSupported } from './gemini-process.js'
import type { Session } from './types.js'

const ctx: CreateProcessContext = {
  sessionId: 'sess-1',
  extraEnv: { CODEKIN_PORT: '32352' },
  mergedAllowedTools: ['Read'],
}

function session(overrides: Partial<Session> = {}): Session {
  return {
    workingDir: '/repo',
    claudeSessionId: null,
    model: undefined,
    permissionMode: 'acceptEdits',
    outputHistory: [],
    ...overrides,
  } as unknown as Session
}

describe('registry coverage', () => {
  it('defines every provider exactly once, with an install hint and label', () => {
    expect(HARNESSES.map((h) => h.id).sort()).toEqual(['claude', 'codex', 'gemini', 'grok', 'opencode'])
    for (const h of HARNESSES) {
      expect(h.label.length).toBeGreaterThan(0)
      expect(h.installHint.length).toBeGreaterThan(0)
    }
  })
})

describe('getHarness', () => {
  it('resolves each provider to its own definition', () => {
    for (const id of ['claude', 'opencode', 'codex', 'grok', 'gemini'] as const) {
      expect(getHarness(id).id).toBe(id)
    }
  })

  it('falls back to claude for sessions with no recorded provider', () => {
    expect(getHarness(undefined).id).toBe('claude')
  })
})

describe('createProcess dispatch', () => {
  it('builds a process of the matching provider without starting it', () => {
    for (const h of HARNESSES) {
      const cp = h.createProcess(session(), ctx)
      expect(cp.provider).toBe(h.id)
      expect(cp.isAlive()).toBe(false)
    }
  })
})

describe('gemini', () => {
  it('requires a CLI new enough for --acp and live mode switching', () => {
    expect(geminiVersionSupported('0.71.1')).toBe(true)
    expect(geminiVersionSupported('0.71.0')).toBe(true)
    expect(geminiVersionSupported('1.2.0')).toBe(true)
    expect(geminiVersionSupported('0.29.5')).toBe(false)
    expect(geminiVersionSupported('0.70.9')).toBe(false)
    expect(geminiVersionSupported('garbage')).toBe(false)
  })

  it('trusts the session folder and passes attached folders as include-directories', () => {
    expect(geminiAcpArgs()).toEqual(['--acp', '--skip-trust'])
    expect(geminiAcpArgs(['/a', '/b'])).toEqual(['--acp', '--skip-trust', '--include-directories', '/a', '--include-directories', '/b'])
    expect(takesDirsAtSpawn('gemini')).toBe(true)
    expect(takesDirsAtSpawn('grok')).toBe(false)
  })
})
