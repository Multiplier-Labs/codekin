import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { _findCodexRollout, _findGeminiChat, _findGrokUpdates, claudeProjectSlug, readCondensed } from './transcript-readers.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codekin-transcripts-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function writeJsonl(name: string, lines: unknown[]): string {
  const path = join(dir, name)
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return path
}

describe('claudeProjectSlug', () => {
  it('replaces non-alphanumerics with dashes like the Claude CLI', () => {
    expect(claudeProjectSlug('/srv/repos/Multiplier-Labs/codekin')).toBe('-srv-repos-Multiplier-Labs-codekin')
    expect(claudeProjectSlug('/home/dev/.codekin/workspaces/abc')).toBe('-home-dev--codekin-workspaces-abc')
  })
})

describe('_findCodexRollout', () => {
  it('finds a rollout by thread id suffix, scanning newest day first', () => {
    const day1 = join(dir, '2026', '07', '21')
    const day2 = join(dir, '2026', '08', '05')
    mkdirSync(day1, { recursive: true })
    mkdirSync(day2, { recursive: true })
    writeFileSync(join(day1, 'rollout-2026-07-21T19-32-10-aaa.jsonl'), '')
    writeFileSync(join(day2, 'rollout-2026-08-05T15-32-07-bbb.jsonl'), '')
    expect(_findCodexRollout('bbb', dir)).toBe(join(day2, 'rollout-2026-08-05T15-32-07-bbb.jsonl'))
    expect(_findCodexRollout('aaa', dir)).toBe(join(day1, 'rollout-2026-07-21T19-32-10-aaa.jsonl'))
    expect(_findCodexRollout('missing', dir)).toBeNull()
  })

  it('returns null when the sessions root does not exist', () => {
    expect(_findCodexRollout('x', join(dir, 'nope'))).toBeNull()
  })
})

describe('readCondensed (codex)', () => {
  const rollout = [
    { type: 'session_meta', payload: { id: 'abc', cwd: '/repo' } },
    { type: 'turn_context', payload: {} },
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<permissions instructions>...' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>/repo</cwd></environment_context>' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Research the session storage format' }] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"rg --files"}' } },
    { type: 'response_item', payload: { type: 'function_call_output', output: 'file-a.ts\nfile-b.ts' } },
    { type: 'response_item', payload: { type: 'reasoning', summary: [] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Sessions are stored as JSONL rollouts.' }] } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'Sessions are stored as JSONL rollouts.' } },
  ]

  it('extracts conversation and tool lines, skipping wrappers and event_msg duplicates', () => {
    const path = writeJsonl('rollout.jsonl', rollout)
    const text = readCondensed(path, 'codex', 100_000)!
    expect(text).toContain('User: Research the session storage format')
    expect(text).toContain('[Tool: exec_command')
    expect(text).toContain('[Tool result: file-a.ts')
    expect(text).toContain('Assistant: Sessions are stored as JSONL rollouts.')
    expect(text).not.toContain('environment_context')
    expect(text).not.toContain('permissions instructions')
    // event_msg duplicate must not double the assistant line
    expect(text.match(/Sessions are stored as JSONL rollouts/g)).toHaveLength(1)
  })

  it('keeps the first user entry and drops middle entries under a tight budget', () => {
    const lines: unknown[] = [
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'GOAL: build the thing' }] } },
    ]
    for (let i = 0; i < 50; i++) {
      lines.push({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `step ${i} ${'x'.repeat(100)}` }] } })
    }
    const path = writeJsonl('big.jsonl', lines)
    const text = readCondensed(path, 'codex', 600)!
    expect(text).toContain('GOAL: build the thing')
    expect(text).toContain('earlier entries omitted')
    expect(text).toContain('step 49')
    expect(text).not.toContain('step 5 ')
  })

  it('returns null for unreadable or empty transcripts', () => {
    expect(readCondensed(join(dir, 'missing.jsonl'), 'codex', 1000)).toBeNull()
    const path = writeJsonl('meta-only.jsonl', [{ type: 'session_meta', payload: {} }])
    expect(readCondensed(path, 'codex', 1000)).toBeNull()
  })
})

describe('readCondensed (claude)', () => {
  const session = [
    { type: 'user', message: { role: 'user', content: 'Fix the login bug' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'private reasoning' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: '2 tests failed' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The auth check inverts the flag.' }] } },
    { type: 'attachment' },
    { type: 'last-prompt' },
  ]

  it('extracts messages and tool lines, excluding thinking blocks', () => {
    const path = writeJsonl('claude.jsonl', session)
    const text = readCondensed(path, 'claude', 100_000)!
    expect(text).toContain('User: Fix the login bug')
    expect(text).toContain('[Tool: Bash npm test]')
    expect(text).toContain('[Tool result: 2 tests failed]')
    expect(text).toContain('Assistant: The auth check inverts the flag.')
    expect(text).not.toContain('private reasoning')
  })

  it('handles tool_result content given as block arrays', () => {
    const path = writeJsonl('blocks.jsonl', [
      { type: 'user', message: { role: 'user', content: 'go' } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: [{ type: 'text', text: 'block text result' }] }] } },
    ])
    expect(readCondensed(path, 'claude', 100_000)).toContain('[Tool result: block text result]')
  })

  it('survives malformed lines', () => {
    const path = join(dir, 'bad.jsonl')
    writeFileSync(path, 'not json\n' + JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }) + '\n{broken')
    expect(readCondensed(path, 'claude', 1000)).toContain('User: hello')
  })
})

describe('_findGrokUpdates', () => {
  const id = '01a0f12b-a815-7d50-a6d6-964da6a8bf7e'

  it('finds updates.jsonl under the URL-encoded cwd', () => {
    const sessionDir = join(dir, encodeURIComponent('/tmp/my repo'), id)
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(join(sessionDir, 'updates.jsonl'), '')
    expect(_findGrokUpdates('/tmp/my repo', id, dir)).toBe(join(sessionDir, 'updates.jsonl'))
  })

  it('falls back to scanning cwd groups (long-path slug form)', () => {
    const sessionDir = join(dir, 'very-long-path-slug-3f2a', id)
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(join(sessionDir, 'updates.jsonl'), '')
    expect(_findGrokUpdates('/somewhere/else', id, dir)).toBe(join(sessionDir, 'updates.jsonl'))
  })

  it('rejects ids that are not UUIDs, so they never become path segments', () => {
    expect(_findGrokUpdates('/tmp', '../../etc', dir)).toBeNull()
    expect(_findGrokUpdates('/tmp', id, join(dir, 'missing'))).toBeNull()
  })
})

describe('readCondensed (grok)', () => {
  const update = (u: Record<string, unknown>, method = 'session/update') => ({ timestamp: 1, method, params: { sessionId: 's', update: u } })
  const text = (t: string) => ({ type: 'text', text: t })

  it('extracts user/agent messages and tool lines, skipping thoughts and extension updates', () => {
    const path = writeJsonl('updates.jsonl', [
      update({ sessionUpdate: 'hook_execution' }, '_x.ai/session/update'),
      update({ sessionUpdate: 'user_message_chunk', content: text('Fix the ') }),
      update({ sessionUpdate: 'user_message_chunk', content: text('login bug') }),
      update({ sessionUpdate: 'agent_thought_chunk', content: text('private reasoning') }),
      update({ sessionUpdate: 'agent_message_chunk', content: text("I'll run the tests.") }),
      update({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'run_terminal_command', rawInput: { command: 'npm test' } }),
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress', content: [{ type: 'content', content: text('...') }] }),
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ type: 'content', content: text('2 tests failed') }] }),
      update({ sessionUpdate: 'agent_message_chunk', content: text('The auth check inverts the flag.') }),
      update({ sessionUpdate: 'turn_completed', stop_reason: 'end_turn' }, '_x.ai/session/update'),
    ])
    expect(readCondensed(path, 'grok', 10_000)).toBe([
      'User: Fix the login bug',
      "Assistant: I'll run the tests.",
      '[Tool: run_terminal_command npm test]',
      '[Tool result: 2 tests failed]',
      'Assistant: The auth check inverts the flag.',
    ].join('\n'))
  })
})

describe('_findGeminiChat', () => {
  const id = '19151525-3605-4bff-ad84-622b78d8a36d'
  const header = (sessionId: string) => JSON.stringify({ sessionId, projectHash: 'h', startTime: 't', lastUpdated: 't', kind: 'main' })

  function chatsDir(project: string): string {
    const chats = join(dir, 'tmp', project, 'chats')
    mkdirSync(chats, { recursive: true })
    return chats
  }

  it('maps the cwd through projects.json and matches the file by id suffix and header', () => {
    writeFileSync(join(dir, 'projects.json'), JSON.stringify({ projects: { '/tmp/my repo': 'my-repo' } }))
    const chats = chatsDir('my-repo')
    // Same 8-char prefix, other session: must not be picked.
    writeFileSync(join(chats, 'session-2026-11-30T09-27-19151525.jsonl'), header('19151525-0000-4000-8000-000000000000') + '\n')
    writeFileSync(join(chats, 'session-2026-11-30T09-26-19151525.jsonl'), header(id) + '\n')
    expect(_findGeminiChat('/tmp/my repo', id, dir)).toBe(join(chats, 'session-2026-11-30T09-26-19151525.jsonl'))
  })

  it('falls back to the .project_root files, and reads legacy .json chats', () => {
    const chats = chatsDir('repo')
    writeFileSync(join(dir, 'tmp', 'repo', '.project_root'), '/srv/repo')
    writeFileSync(join(chats, 'session-2026-03-05T11-21-19151525.json'), JSON.stringify({ sessionId: id, messages: [] }, null, 2))
    expect(_findGeminiChat('/srv/repo', id, dir)).toBe(join(chats, 'session-2026-03-05T11-21-19151525.json'))
    expect(_findGeminiChat('/srv/other', id, dir)).toBeNull()
  })

  it('rejects non-UUID ids and unsafe project names', () => {
    expect(_findGeminiChat('/tmp', '../../etc', dir)).toBeNull()
    writeFileSync(join(dir, 'projects.json'), JSON.stringify({ projects: { '/tmp/x': '../../escape' } }))
    expect(_findGeminiChat('/tmp/x', id, dir)).toBeNull()
  })
})

describe('readCondensed (gemini)', () => {
  it('keeps the last version of each record, skips the CLI preamble and tool results', () => {
    const path = writeJsonl('session-x.jsonl', [
      { sessionId: 's', projectHash: 'h', startTime: 't', lastUpdated: 't', kind: 'main' },
      { id: 'u0', type: 'user', content: [{ text: '<session_context>\nThis is the Gemini CLI.' }] },
      { $set: { lastUpdated: 't' } },
      { id: 'u1', type: 'user', content: [{ text: 'Fix the parser' }] },
      { id: 'g1', type: 'gemini', content: '', toolCalls: [] },
      { id: 'g1', type: 'gemini', content: '', toolCalls: [{ id: 'c', name: 'run_shell_command', args: { command: 'npm test' }, status: 'success' }] },
      { id: 'u2', type: 'user', content: [{ functionResponse: { id: 'c', name: 'run_shell_command', response: {} } }] },
      { id: 'g2', type: 'gemini', content: 'Tests pass now.' },
    ])
    expect(readCondensed(path, 'gemini', 10_000)).toBe([
      'User: Fix the parser',
      '[Tool: run_shell_command npm test]',
      'Assistant: Tests pass now.',
    ].join('\n'))
  })

  it('reads the legacy single-object format', () => {
    const path = join(dir, 'session-old.json')
    writeFileSync(path, JSON.stringify({
      sessionId: 's',
      messages: [
        { id: 'a', type: 'user', content: [{ text: 'hello' }] },
        { id: 'b', type: 'gemini', content: 'hi', toolCalls: [{ name: 'read_file', args: { file_path: '/r/a.ts' }, status: 'error' }] },
      ],
    }, null, 2))
    expect(readCondensed(path, 'gemini', 10_000)).toBe('User: hello\nAssistant: hi\n[Tool: read_file /r/a.ts (error)]')
  })
})
