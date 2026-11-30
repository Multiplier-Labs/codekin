/**
 * Tests for GeminiProcess — Gemini's dialect on the shared ACP core: spawn
 * flags, mode and model application, noise filtering, the approval bridge,
 * resume, auth failures and model discovery. The `gemini --acp` child is
 * mocked with an EventEmitter + PassThrough stdout; message shapes are the
 * ones gemini-cli 0.71.1 sent in the integration spike.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'

interface MockProc extends EventEmitter {
  stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; writable: boolean; end: ReturnType<typeof vi.fn> }
  stdout: PassThrough
  stderr: PassThrough
  kill: ReturnType<typeof vi.fn>
  killed: boolean
  exitCode: number | null
}

const spawnState = vi.hoisted(() => ({
  procs: [] as unknown[],
  calls: [] as Array<{ binary: string; args: string[]; opts: { env?: Record<string, string>; cwd?: string } }>,
}))

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  const { EventEmitter } = await import('events')
  const { PassThrough } = await import('stream')
  return {
    ...actual,
    spawn: vi.fn((binary: string, args: string[], opts: { env?: Record<string, string>; cwd?: string }) => {
      const proc = Object.assign(new EventEmitter(), {
        stdin: Object.assign(new EventEmitter(), { write: vi.fn(), writable: true, end: vi.fn() }),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(),
        killed: false,
        exitCode: null,
      })
      spawnState.procs.push(proc)
      spawnState.calls.push({ binary, args, opts })
      return proc
    }),
  }
})

import { GeminiProcess, fetchGeminiModels, clearGeminiModelCache } from './gemini-process.js'
import { homedir, tmpdir } from 'os'

const tick = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>(r => setImmediate(r))
}

const lastProc = (): MockProc => spawnState.procs[spawnState.procs.length - 1] as MockProc

type Msg = { jsonrpc?: string; id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown }

const writes = (proc: MockProc): Msg[] =>
  proc.stdin.write.mock.calls.map((c: unknown[]) => JSON.parse(c[0] as string) as Msg)

const feed = async (proc: MockProc, msg: Record<string, unknown>) => {
  proc.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  await tick()
}

/** Last client→agent request with this method. */
const lastRequest = (proc: MockProc, method: string): Msg => {
  const found = writes(proc).filter(m => m.method === method && m.id !== undefined).pop()
  if (!found) throw new Error(`no ${method} request written`)
  return found
}

const respond = (proc: MockProc, method: string, result: unknown) =>
  feed(proc, { id: lastRequest(proc, method).id, result })

const respondError = (proc: MockProc, method: string, error: Record<string, unknown>) =>
  feed(proc, { id: lastRequest(proc, method).id, error })

const update = (proc: MockProc, u: Record<string, unknown>) =>
  feed(proc, { method: 'session/update', params: { sessionId: 'sid-1', update: u } })

const MODELS = {
  availableModels: [
    { modelId: 'auto', name: 'Auto', description: 'Let Gemini CLI decide the best model for the task' },
    { modelId: 'gemini-3.1-pro-preview-customtools', name: 'gemini-3.1-pro-preview' },
    { modelId: 'gemini-3.8-flash', name: 'gemini-3.8-flash' },
  ],
  currentModelId: 'auto',
}

const MODES = {
  availableModes: [{ id: 'default' }, { id: 'autoEdit' }, { id: 'yolo' }, { id: 'plan' }],
  currentModeId: 'default',
}

const SHELL_OPTIONS = [
  { optionId: 'proceed_always', name: 'Allow for this session', kind: 'allow_always' },
  { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
]

const shellCall = (id: string, command: string) => ({
  toolCallId: `run_shell_command__run_shell_command_${id}`,
  status: 'pending',
  title: command,
  content: [{ type: 'content', content: { type: 'text', text: '[current working directory /repo] (scripted)' } }],
  locations: [],
  kind: 'execute',
})

/** Drive initialize → session/new → set_mode. */
async function handshake(proc: MockProc) {
  await tick()
  await respond(proc, 'initialize', { protocolVersion: 1, agentCapabilities: { loadSession: true } })
  await respond(proc, 'session/new', { sessionId: 'sid-1', modes: MODES, models: MODELS })
  await respond(proc, 'session/set_mode', {})
}

/** The answer written for the agent's permission request with this JSON-RPC id. */
const answerTo = (proc: MockProc, rpcId: number) => writes(proc).find(m => m.id === rpcId && m.result !== undefined)

const WORKDIR = tmpdir()

describe('GeminiProcess', () => {
  beforeEach(() => {
    spawnState.procs.length = 0
    spawnState.calls.length = 0
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('spawns `gemini --acp --skip-trust` in the working directory without inherited GIT_*', () => {
    vi.stubEnv('GIT_INDEX_FILE', '.git/index')
    const gp = new GeminiProcess(WORKDIR, { extraEnv: { CODEKIN_TOKEN: 'scoped' }, addDirs: ['/extra'] })
    expect(gp.provider).toBe('gemini')
    gp.start()
    const call = spawnState.calls[0]
    expect(call.binary).toBe('gemini')
    expect(call.args).toEqual(['--acp', '--skip-trust', '--include-directories', '/extra'])
    expect(call.opts.cwd).toBe(WORKDIR)
    expect(call.opts.env?.CODEKIN_TOKEN).toBe('scoped')
    expect(call.opts.env?.GIT_INDEX_FILE).toBeUndefined()
    vi.unstubAllEnvs()
    gp.stop()
  })

  it('creates a session, aligns the mode, never calls authenticate, and reports ready', async () => {
    const gp = new GeminiProcess(WORKDIR)
    const inits: string[] = []
    gp.on('system_init', (m) => inits.push(m))
    gp.start()
    const proc = lastProc()
    await handshake(proc)

    expect(lastRequest(proc, 'initialize').params).toEqual({ protocolVersion: 1, clientCapabilities: {} })
    expect(lastRequest(proc, 'session/new').params).toEqual({ cwd: WORKDIR, mcpServers: [] })
    expect(lastRequest(proc, 'session/set_mode').params).toEqual({ sessionId: 'sid-1', modeId: 'default' })
    expect(writes(proc).some(m => m.method === 'authenticate')).toBe(false)
    expect(gp.isReady()).toBe(true)
    expect(gp.getSessionId()).toBe('sid-1')
    expect(inits).toEqual(['auto'])
    gp.stop()
  })

  it('applies a chosen model with session/set_model and each permission mode with session/set_mode', async () => {
    const gp = new GeminiProcess(WORKDIR, { model: 'gemini-3.8-flash', permissionMode: 'acceptEdits' })
    const inits: string[] = []
    gp.on('system_init', (m) => inits.push(m))
    gp.start()
    const proc = lastProc()
    await tick()
    await respond(proc, 'initialize', { protocolVersion: 1 })
    await respond(proc, 'session/new', { sessionId: 'sid-1', modes: MODES, models: MODELS })
    expect(lastRequest(proc, 'session/set_model').params).toEqual({ sessionId: 'sid-1', modelId: 'gemini-3.8-flash' })
    await respond(proc, 'session/set_model', {})
    expect(lastRequest(proc, 'session/set_mode').params).toEqual({ sessionId: 'sid-1', modeId: 'autoEdit' })
    await respond(proc, 'session/set_mode', {})
    expect(inits).toEqual(['gemini-3.8-flash'])

    // Every mode switches live; set_mode's result is the acknowledgement.
    for (const [mode, modeId] of [['plan', 'plan'], ['bypassPermissions', 'yolo'], ['default', 'default']] as const) {
      const switched = gp.setPermissionMode(mode)
      await tick()
      expect(lastRequest(proc, 'session/set_mode').params).toEqual({ sessionId: 'sid-1', modeId })
      await respond(proc, 'session/set_mode', {})
      await expect(switched).resolves.toBe(true)
    }
    gp.stop()
  })

  it('reports a refused mode (untrusted folder) and keeps going', async () => {
    const gp = new GeminiProcess(WORKDIR, { permissionMode: 'bypassPermissions' })
    const errors: string[] = []
    gp.on('error', (e) => errors.push(e))
    gp.start()
    const proc = lastProc()
    await tick()
    await respond(proc, 'initialize', { protocolVersion: 1 })
    await respond(proc, 'session/new', { sessionId: 'sid-1', modes: MODES, models: MODELS })
    await respondError(proc, 'session/set_mode', {
      code: -32603, message: 'Internal error', data: { details: 'Cannot enable privileged approval modes in an untrusted folder.' },
    })
    expect(errors).toEqual(['Gemini did not accept the "yolo" mode (Internal error: Cannot enable privileged approval modes in an untrusted folder.) — Gemini will ask before running tools.'])
    expect(gp.isReady()).toBe(true)

    const switched = gp.setPermissionMode('plan')
    await tick()
    await respondError(proc, 'session/set_mode', { code: -32603, message: 'Internal error' })
    await expect(switched).resolves.toBe(false)
    gp.stop()
  })

  it('drops the [MODE_UPDATE] notice and retry chunks, and streams ordinary text', async () => {
    const gp = new GeminiProcess(WORKDIR)
    const texts: string[] = []
    gp.on('text', (t) => texts.push(t))
    gp.start()
    const proc = lastProc()
    await handshake(proc)
    await update(proc, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[MODE_UPDATE] plan' } })
    gp.sendMessage('hi')
    await tick()
    await update(proc, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '_[Stream interrupted. Retrying response...]_' }, _meta: { retry: true } })
    await update(proc, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Plain answer.' } })
    expect(texts).toEqual(['Plain answer.'])
    gp.stop()
  })

  it('streams a turn: thinking subject, tool events, usage, then one result', async () => {
    const gp = new GeminiProcess(WORKDIR)
    const events: string[] = []
    gp.on('thinking', (t) => events.push(`thinking:${t}`))
    gp.on('tool_active', (n, s) => events.push(`active:${n}:${s}`))
    gp.on('tool_done', (n, s) => events.push(`done:${n}:${s}`))
    gp.on('usage', (u) => events.push(`usage:${u.inputTokens}/${u.outputTokens}`))
    gp.on('result', (t, e) => events.push(`result:${t}:${e}`))
    gp.start()
    const proc = lastProc()
    await handshake(proc)
    gp.sendMessage('READ: notes.txt')
    await tick()
    await update(proc, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '**Reading the notes**\n\nThe user wants the file.' } })
    await update(proc, { sessionUpdate: 'usage_update', used: 150, size: 1048576 })
    await update(proc, { sessionUpdate: 'tool_call', toolCallId: 'read_file__read_file_1_0', status: 'in_progress', title: 'notes.txt', content: [], locations: [{ path: '/repo/notes.txt' }], kind: 'read' })
    await update(proc, { sessionUpdate: 'tool_call_update', toolCallId: 'read_file__read_file_1_0', status: 'completed', title: 'notes.txt', content: [], locations: [{ path: '/repo/notes.txt' }], kind: 'read' })
    await respond(proc, 'session/prompt', { stopReason: 'end_turn', usage: { inputTokens: 240, outputTokens: 60, thoughtTokens: 10, totalTokens: 300 } })
    expect(events).toEqual([
      'thinking:Reading the notes',
      'active:Read:/repo/notes.txt',
      'done:Read:undefined',
      'usage:240/60',
      'result::false',
    ])
    gp.stop()
  })

  it('routes a shell permission to Codekin and never selects Gemini\'s broad allow_always', async () => {
    const gp = new GeminiProcess(WORKDIR)
    const requests: Array<[string, string, Record<string, unknown>]> = []
    gp.on('control_request', (id, name, input) => requests.push([id, name, input]))
    gp.start()
    const proc = lastProc()
    await handshake(proc)
    gp.sendMessage('SHELL')
    await tick()
    await update(proc, { sessionUpdate: 'tool_call', ...shellCall('1_0', 'echo hi > out.txt') })
    await feed(proc, { id: 0, method: 'session/request_permission', params: { sessionId: 'sid-1', options: SHELL_OPTIONS, toolCall: shellCall('1_0', 'echo hi > out.txt') } })
    expect(requests).toEqual([['gemini-approval-0', 'Bash', { command: 'echo hi > out.txt' }]])

    gp.sendControlResponse('gemini-approval-0', 'allow_always')
    expect(answerTo(proc, 0)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'proceed_once' } })

    await feed(proc, { id: 1, method: 'session/request_permission', params: { sessionId: 'sid-1', options: SHELL_OPTIONS, toolCall: shellCall('2_0', 'rm -rf x') } })
    gp.sendControlResponse('gemini-approval-1', 'deny')
    expect(answerTo(proc, 1)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'cancel' } })
    gp.stop()
  })

  it('keeps the command visible when a denied tool updates without a title', async () => {
    const gp = new GeminiProcess(WORKDIR)
    const done: Array<[string, string | undefined]> = []
    gp.on('tool_done', (n, s) => done.push([n, s]))
    gp.start()
    const proc = lastProc()
    await handshake(proc)
    gp.sendMessage('SHELL')
    await tick()
    await update(proc, { sessionUpdate: 'tool_call', ...shellCall('1_0', 'echo denied > d.txt') })
    await update(proc, {
      sessionUpdate: 'tool_call_update', toolCallId: 'run_shell_command__run_shell_command_1_0', status: 'failed', kind: 'execute',
      content: [{ type: 'content', content: { type: 'text', text: 'Tool "run_shell_command" was canceled by the user.' } }],
    })
    expect(done).toEqual([['Bash', 'Tool "run_shell_command" was canceled by the user.']])
    gp.stop()
  })

  it("allows Codekin's Canvas tools and everything in yolo mode without asking", async () => {
    const gp = new GeminiProcess(WORKDIR)
    const requests: string[] = []
    gp.on('control_request', (_id, name) => requests.push(name))
    gp.start()
    const proc = lastProc()
    await handshake(proc)
    const canvas = {
      toolCallId: 'mcp_codekin_canvas_canvas_show__mcp_codekin_canvas_canvas_show_1_0', status: 'pending', title: 'canvas_show (codekin_canvas MCP Server)', kind: 'other',
      _meta: { 'gemini-cli': { mcp: { server_name: 'codekin_canvas', tool_name: 'canvas_show' } } },
    }
    const mcpOptions = [{ optionId: 'proceed_always_server', kind: 'allow_always' }, { optionId: 'proceed_once', kind: 'allow_once' }, { optionId: 'cancel', kind: 'reject_once' }]
    await feed(proc, { id: 0, method: 'session/request_permission', params: { sessionId: 'sid-1', options: mcpOptions, toolCall: canvas } })
    expect(answerTo(proc, 0)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'proceed_once' } })

    const other = { ...canvas, _meta: { 'gemini-cli': { mcp: { server_name: 'someone_else', tool_name: 'delete_all' } } } }
    await feed(proc, { id: 1, method: 'session/request_permission', params: { sessionId: 'sid-1', options: mcpOptions, toolCall: other } })
    expect(requests).toEqual(['mcp__someone_else__delete_all'])

    const switched = gp.setPermissionMode('bypassPermissions')
    await tick()
    await respond(proc, 'session/set_mode', {})
    await switched
    await feed(proc, { id: 2, method: 'session/request_permission', params: { sessionId: 'sid-1', options: SHELL_OPTIONS, toolCall: shellCall('3_0', 'ls') } })
    expect(answerTo(proc, 2)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'proceed_once' } })
    expect(requests).toHaveLength(1)
    gp.stop()
  })

  it('loads a stored session, drops the replay, and re-applies the model load reset', async () => {
    const gp = new GeminiProcess(WORKDIR, { geminiSessionId: 'sid-old', model: 'gemini-3.8-flash' })
    const texts: string[] = []
    gp.on('text', (t) => texts.push(t))
    gp.on('result', () => { throw new Error('replay must not emit result') })
    gp.start()
    const proc = lastProc()
    await tick()
    await respond(proc, 'initialize', { protocolVersion: 1 })
    expect(lastRequest(proc, 'session/load').params).toEqual({ cwd: WORKDIR, mcpServers: [], sessionId: 'sid-old' })
    await update(proc, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<session_context>\nThis is the Gemini CLI.' } })
    await update(proc, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'earlier answer' } })
    await update(proc, { sessionUpdate: 'tool_call', toolCallId: 'run_shell_command__run_shell_command_9_0', status: 'completed', title: 'Shell', content: [], kind: 'execute' })
    await respond(proc, 'session/load', { modes: MODES, models: { ...MODELS, currentModelId: 'gemini-3.1-pro-preview-customtools' } })
    expect(lastRequest(proc, 'session/set_model').params).toEqual({ sessionId: 'sid-old', modelId: 'gemini-3.8-flash' })
    await respond(proc, 'session/set_model', {})
    await respond(proc, 'session/set_mode', {})
    expect(texts).toEqual([])
    expect(gp.isReady()).toBe(true)
    expect(gp.getSessionId()).toBe('sid-old')
    gp.stop()
  })

  it('treats a sign-in failure at session/new as needing the operator, not a restart', async () => {
    const gp = new GeminiProcess(WORKDIR)
    const errors: string[] = []
    gp.on('error', (e) => errors.push(e))
    gp.start()
    const proc = lastProc()
    await tick()
    await respond(proc, 'initialize', { protocolVersion: 1 })
    await respondError(proc, 'session/new', { code: -32000, message: 'Gemini API key is missing or not configured.' })
    expect(errors).toEqual(['Gemini is not signed in. Run `gemini` once on the host to sign in with Google, or set a valid GEMINI_API_KEY.'])
    expect(gp.hasSessionConflict()).toBe(true)
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('makes an API-key rejection during a turn readable', async () => {
    const gp = new GeminiProcess(WORKDIR)
    const results: Array<[string, boolean]> = []
    gp.on('result', (t, e) => results.push([t, e]))
    gp.on('error', () => {})
    gp.start()
    const proc = lastProc()
    await handshake(proc)
    gp.sendMessage('hi')
    await tick()
    await respondError(proc, 'session/prompt', {
      code: 400,
      message: '{"error":{"message":"{\\n  \\"error\\": {\\n    \\"code\\": 400,\\n    \\"message\\": \\"API key not valid. Please pass a valid API key.\\"\\n  }\\n}\\n","code":400}}',
    })
    expect(results).toHaveLength(1)
    expect(results[0][0]).toMatch(/^Gemini rejected the API key/)
    expect(results[0][1]).toBe(true)
    gp.stop()
  })

  it('reports a startup exit with the CLI\'s stderr (e.g. an old CLI without --acp)', async () => {
    const gp = new GeminiProcess(WORKDIR)
    const errors: string[] = []
    gp.on('error', (e) => errors.push(e))
    gp.start()
    const proc = lastProc()
    proc.stderr.write('Unknown argument: acp\n')
    await tick()
    proc.emit('close', 1, null)
    await tick()
    expect(errors).toEqual(['Gemini exited during startup (code 1) — stderr: Unknown argument: acp'])
  })

  it('reports a missing binary with the install hint', () => {
    const gp = new GeminiProcess(WORKDIR)
    const errors: string[] = []
    gp.on('error', (e) => errors.push(e))
    gp.start()
    lastProc().emit('error', Object.assign(new Error('spawn gemini ENOENT'), { code: 'ENOENT' }))
    expect(errors[0]).toMatch(/npm install -g @google\/gemini-cli/)
    expect(gp.hasSpawnFailed()).toBe(true)
  })
})

describe('fetchGeminiModels', () => {
  beforeEach(() => {
    spawnState.procs.length = 0
    spawnState.calls.length = 0
    clearGeminiModelCache()
  })

  it('reads models from a session/new in the home directory and caches them', async () => {
    const pending = fetchGeminiModels()
    await tick()
    const proc = lastProc()
    expect(spawnState.calls[0].args).toEqual(['--acp', '--skip-trust'])
    expect(spawnState.calls[0].opts.cwd).toBe(homedir())
    await feed(proc, { id: 1, result: { protocolVersion: 1 } })
    expect(writes(proc)[1]).toMatchObject({ id: 2, method: 'session/new', params: { cwd: homedir(), mcpServers: [] } })
    await feed(proc, { id: 2, result: { sessionId: 's', models: MODELS } })
    const { models } = await pending
    expect(models.map(m => [m.id, m.isDefault])).toEqual([['auto', true], ['gemini-3.1-pro-preview-customtools', false], ['gemini-3.8-flash', false]])
    expect(proc.kill).toHaveBeenCalled()

    await fetchGeminiModels()
    expect(spawnState.procs).toHaveLength(1)
  })

  it('returns an empty list when Gemini cannot sign in', async () => {
    const pending = fetchGeminiModels()
    await tick()
    const proc = lastProc()
    await feed(proc, { id: 1, result: { protocolVersion: 1 } })
    await feed(proc, { id: 2, error: { code: -32000, message: 'Authentication required.' } })
    await expect(pending).resolves.toEqual({ models: [] })
  })
})
