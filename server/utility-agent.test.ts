/** Tests for the utility agent — provider ordering, fallback chain, and per-harness one-shot command mapping. */
import { describe, it, expect, beforeEach } from 'vitest'
import { existsSync } from 'node:fs'
import { runUtilityPrompt, utilityOrder, seedUtilityProbe, resetUtilityProbeCache, execOneShot } from './utility-agent.js'
import { getHarness } from './harness-registry.js'

// Seed every harness so results never depend on which CLIs this host has
// installed. Grok and Gemini default to unusable to keep the three-harness chains below.
function seedAll(overrides: Partial<Record<'claude' | 'opencode' | 'codex' | 'grok' | 'gemini', boolean>> = {}) {
  for (const id of ['claude', 'opencode', 'codex', 'grok', 'gemini'] as const) {
    const usable = overrides[id] ?? (id !== 'grok' && id !== 'gemini')
    seedUtilityProbe(id, { available: usable, version: usable ? 'v' : '', authenticated: usable })
  }
}

beforeEach(() => {
  resetUtilityProbeCache()
})

describe('utilityOrder', () => {
  it('prefers the requested provider, then registry order', () => {
    seedAll()
    expect(utilityOrder('codex').map((h) => h.id)).toEqual(['codex', 'claude', 'opencode'])
    expect(utilityOrder().map((h) => h.id)).toEqual(['claude', 'opencode', 'codex'])
    seedAll({ grok: true })
    expect(utilityOrder('grok').map((h) => h.id)).toEqual(['grok', 'claude', 'opencode', 'codex'])
    seedAll({ gemini: true })
    expect(utilityOrder().map((h) => h.id)).toEqual(['claude', 'opencode', 'codex', 'gemini'])
  })

  it('drops harnesses that are missing or unauthenticated', () => {
    seedAll({ claude: false })
    expect(utilityOrder('claude').map((h) => h.id)).toEqual(['opencode', 'codex'])
  })
})

describe('runUtilityPrompt', () => {
  it('uses the preferred harness when it succeeds', async () => {
    seedAll()
    const result = await runUtilityPrompt(
      { prompt: 'name this', prefer: 'opencode', timeoutMs: 1000 },
      async (cmd) => `${cmd.binary} said hi`,
    )
    expect(result.provider).toBe('opencode')
  })

  it('falls back down the chain and reports every failure when all fail', async () => {
    seedAll()
    const tried: string[] = []
    await expect(
      runUtilityPrompt({ prompt: 'p', timeoutMs: 1000 }, async (cmd) => {
        tried.push(cmd.binary)
        throw new Error('nope')
      }),
    ).rejects.toThrow(/claude.*opencode.*codex/s)
    expect(tried).toHaveLength(3)
  })

  it('a mid-chain success stops the fallback', async () => {
    seedAll({ claude: false })
    const result = await runUtilityPrompt({ prompt: 'p', timeoutMs: 1000 }, async (cmd) =>
      cmd.args[0] === 'run' ? 'from opencode' : Promise.reject(new Error('x')),
    )
    expect(result).toEqual({ text: 'from opencode', provider: 'opencode' })
  })

  it('throws immediately when no harness is usable', async () => {
    seedAll({ claude: false, opencode: false, codex: false })
    await expect(runUtilityPrompt({ prompt: 'p', timeoutMs: 1000 })).rejects.toThrow(/No usable coding agent/)
  })
})

describe('oneShotCommand mapping', () => {
  const opts = { prompt: 'the prompt', systemPrompt: 'be terse', fast: true }

  it('claude: -p one-shot with system prompt, fast model, prompt on stdin', () => {
    const cmd = getHarness('claude').oneShotCommand(opts)
    expect(cmd.args).toEqual(['-p', '--max-turns', '1', '--tools', '', '--system-prompt', 'be terse', '--model', 'haiku'])
    expect(cmd.stdin).toBe('the prompt')
  })

  it('codex: exec with the system prompt leading the piped text', () => {
    const cmd = getHarness('codex').oneShotCommand(opts)
    expect(cmd.args).toEqual(['exec'])
    expect(cmd.stdin).toBe('be terse\n\nthe prompt')
  })

  it('opencode: run --pure with the combined message as the argument', () => {
    const cmd = getHarness('opencode').oneShotCommand(opts)
    expect(cmd.args).toEqual(['run', '--pure', 'be terse\n\nthe prompt'])
    expect(cmd.stdin).toBe('')
  })
  it('grok: headless, read-only tools, one round, prompt via a temp file', () => {
    const cmd = getHarness('grok').oneShotCommand(opts)
    expect(cmd.args).toEqual(['--no-auto-update', '--output-format', 'plain', '--tools', 'read_file', '--max-turns', '1', '--prompt-file'])
    expect(cmd.stdin).toBe('')
    expect(cmd.promptFile).toBe('be terse\n\nthe prompt')
  })
  it('gemini: headless plan mode, trusted tmp cwd, prompt on stdin, plain text out', () => {
    const cmd = getHarness('gemini').oneShotCommand(opts)
    expect(cmd.args).toEqual(['-p', ' ', '--skip-trust', '--approval-mode', 'plan', '-o', 'text', '-m', 'gemini-3.5-flash-lite'])
    expect(cmd.stdin).toBe('be terse\n\nthe prompt')
    expect(getHarness('gemini').oneShotCommand({ ...opts, fast: false }).args).not.toContain('-m')
  })
})

describe('execOneShot', () => {
  it('writes promptFile to a temp file, appends its path, and removes it afterwards', async () => {
    // `sh -c 'cat "$0"; echo; echo "$0"' <path>` echoes the file then its path.
    const out = await execOneShot({ binary: 'sh', args: ['-c', 'cat "$0"; echo; echo "$0"'], stdin: '', promptFile: 'hello prompt' }, 5000)
    const [text, path] = out.split('\n')
    expect(text).toBe('hello prompt')
    expect(existsSync(path)).toBe(false)
  })
})
