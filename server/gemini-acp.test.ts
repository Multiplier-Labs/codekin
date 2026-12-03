/**
 * Tests for Gemini CLI's ACP dialect. Tool calls, mode notices and errors are
 * the shapes gemini-cli 0.71.1 sent in the integration spike (paths and ids
 * shortened).
 */
import { describe, it, expect } from 'vitest'
import {
  describeGeminiError,
  geminiModeIdFor,
  geminiToolName,
  isGeminiAuthError,
  isGeminiNoise,
  normalizeGeminiTool,
  summarizeGeminiThought,
  usageFromGeminiResult,
} from './gemini-acp.js'
import { isCanvasMcpTool } from './canvas-mcp-config.js'

describe('geminiModeIdFor', () => {
  it('maps every Codekin mode to a Gemini session mode', () => {
    expect(geminiModeIdFor(undefined)).toBe('default')
    expect(geminiModeIdFor('default')).toBe('default')
    expect(geminiModeIdFor('acceptEdits')).toBe('autoEdit')
    expect(geminiModeIdFor('plan')).toBe('plan')
    expect(geminiModeIdFor('bypassPermissions')).toBe('yolo')
    expect(geminiModeIdFor('dangerouslySkipPermissions')).toBe('yolo')
  })
})

describe('geminiToolName', () => {
  it('reads the native tool name from the toolCallId prefix', () => {
    expect(geminiToolName({ toolCallId: 'run_shell_command__run_shell_command_1796030714090_0' })).toBe('run_shell_command')
    expect(geminiToolName({ toolCallId: 'mcp_probe_ping__mcp_probe_ping_1796030752592_0' })).toBe('mcp_probe_ping')
  })

  it('ignores ids without the prefix form', () => {
    expect(geminiToolName({ toolCallId: 'call_1' })).toBeUndefined()
    expect(geminiToolName({ toolCallId: '__x' })).toBeUndefined()
    expect(geminiToolName({ toolCallId: '../x__y' })).toBeUndefined()
    expect(geminiToolName({})).toBeUndefined()
  })
})

describe('normalizeGeminiTool', () => {
  it('shell: the title is the command', () => {
    expect(normalizeGeminiTool({
      toolCallId: 'run_shell_command__run_shell_command_1_0',
      status: 'pending',
      title: 'echo hi > shell-out.txt',
      content: [{ type: 'content', content: { type: 'text', text: '[current working directory /repo] (scripted)' } }],
      locations: [],
      kind: 'execute',
    })).toEqual({ name: 'Bash', input: { command: 'echo hi > shell-out.txt' } })
  })

  it('a denied tool update without a title leaves the command unset (not blank)', () => {
    expect(normalizeGeminiTool({ toolCallId: 'run_shell_command__run_shell_command_1_0', status: 'failed', kind: 'execute' }))
      .toEqual({ name: 'Bash', input: {} })
  })

  it('write_file with an add diff is a Write', () => {
    expect(normalizeGeminiTool({
      toolCallId: 'write_file__write_file_1_0',
      status: 'pending',
      title: 'Writing to new-file.txt',
      content: [{ type: 'diff', path: '/repo/new-file.txt', oldText: '', newText: 'x\n', _meta: { kind: 'add' } }],
      locations: [{ path: '/repo/new-file.txt' }],
      kind: 'edit',
    })).toEqual({ name: 'Write', input: { file_path: '/repo/new-file.txt' } })
  })

  it('replace with a modify diff is an Edit', () => {
    expect(normalizeGeminiTool({
      toolCallId: 'replace__replace_1_0',
      title: 'notes.txt: hello world => hello mock',
      content: [{ type: 'diff', path: '/repo/notes.txt', oldText: 'hello world\n', newText: 'hello mock\n', _meta: { kind: 'modify' } }],
      locations: [{ path: '/repo/notes.txt' }],
      kind: 'edit',
    })).toEqual({ name: 'Edit', input: { file_path: '/repo/notes.txt' } })
  })

  it('an edit announced before its diff (auto-approved modes) uses the location and tool name', () => {
    expect(normalizeGeminiTool({
      toolCallId: 'write_file__write_file_1_0', status: 'in_progress', title: 'Writing to yolo-write.txt',
      content: [], locations: [{ path: '/repo/yolo-write.txt' }], kind: 'edit',
    })).toEqual({ name: 'Write', input: { file_path: '/repo/yolo-write.txt' } })
  })

  it('read and search', () => {
    expect(normalizeGeminiTool({
      toolCallId: 'read_file__read_file_1_0', title: 'notes.txt', content: [], locations: [{ path: '/repo/notes.txt' }], kind: 'read',
    })).toEqual({ name: 'Read', input: { file_path: '/repo/notes.txt' } })
    expect(normalizeGeminiTool({
      toolCallId: 'grep_search__grep_search_1_0', title: "'hello'", content: [], locations: [], kind: 'search',
    })).toEqual({ name: 'Grep', input: { pattern: 'hello' } })
    expect(normalizeGeminiTool({ toolCallId: 'glob__glob_1_0', title: "'**/*.ts'", kind: 'search' }))
      .toEqual({ name: 'Glob', input: { pattern: '**/*.ts' } })
  })

  it('MCP permission requests name the server and tool in _meta', () => {
    const tool = normalizeGeminiTool({
      toolCallId: 'mcp_probe_ping__mcp_probe_ping_1_0', status: 'pending', title: 'ping (probe MCP Server)',
      content: [], locations: [], kind: 'other',
      _meta: { 'gemini-cli': { mcp: { server_name: 'probe', tool_name: 'ping' } } },
    })
    expect(tool).toEqual({ name: 'mcp__probe__ping', input: {} })
  })

  it("Codekin's Canvas tools come out as names the Canvas allow-list recognises", () => {
    const tool = normalizeGeminiTool({
      toolCallId: 'mcp_codekin_canvas_canvas_show__mcp_codekin_canvas_canvas_show_1_0',
      kind: 'other',
      _meta: { 'gemini-cli': { mcp: { server_name: 'codekin_canvas', tool_name: 'canvas_show' } } },
    })
    expect(isCanvasMcpTool(tool.name)).toBe(true)
  })

  it('other tools keep their Gemini name', () => {
    expect(normalizeGeminiTool({ toolCallId: 'save_memory__save_memory_1_0', title: 'Remember tabs', kind: 'other' }))
      .toEqual({ name: 'save_memory', input: { description: 'Remember tabs' } })
  })
})

describe('isGeminiNoise', () => {
  it('drops the [MODE_UPDATE] chunk Gemini sends after session/set_mode', () => {
    expect(isGeminiNoise({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[MODE_UPDATE] plan' } })).toBe(true)
    expect(isGeminiNoise({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[MODE_UPDATE] autoEdit' } })).toBe(true)
  })

  it('drops stream-retry notices', () => {
    expect(isGeminiNoise({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '_[Stream interrupted. Retrying response...]_' },
      _meta: { retry: true },
    })).toBe(true)
  })

  it('keeps ordinary text, including text that merely mentions a mode update', () => {
    expect(isGeminiNoise({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } })).toBe(false)
    expect(isGeminiNoise({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Saw [MODE_UPDATE] plan in the log.' } })).toBe(false)
    expect(isGeminiNoise({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '[MODE_UPDATE] plan' } })).toBe(false)
  })
})

describe('usageFromGeminiResult', () => {
  it('reads the prompt result usage', () => {
    expect(usageFromGeminiResult({
      stopReason: 'end_turn',
      usage: { inputTokens: 240, outputTokens: 60, thoughtTokens: 10, totalTokens: 300 },
      _meta: { quota: { token_count: { input_tokens: 240, output_tokens: 60 } } },
    })).toEqual({ inputTokens: 240, outputTokens: 60 })
  })

  it('returns null without usage (cancelled turns)', () => {
    expect(usageFromGeminiResult({ stopReason: 'cancelled' })).toBeNull()
    expect(usageFromGeminiResult(null)).toBeNull()
  })
})

describe('summarizeGeminiThought', () => {
  it('uses the bold subject Gemini opens its thoughts with', () => {
    expect(summarizeGeminiThought('**Planning the change**\n\nI need to look at the parser first.')).toBe('Planning the change')
  })

  it('falls back to the first sentence, without stray asterisks', () => {
    expect(summarizeGeminiThought('****\nConsidering the request carefully before answering.')).toBe('Considering the request carefully before answering.')
  })
})

describe('describeGeminiError', () => {
  it('points an invalid API key at the fix', () => {
    const raw = '{"error":{"message":"{\\n  \\"error\\": {\\n    \\"code\\": 400,\\n    \\"message\\": \\"API key not valid. Please pass a valid API key.\\",\\n    \\"status\\": \\"INVALID_ARGUMENT\\"\\n  }\\n}\\n","code":400,"status":"Bad Request"}}'
    expect(describeGeminiError(raw)).toMatch(/rejected the API key.*sign in with Google/)
  })

  it('unwraps nested API error JSON to its innermost message', () => {
    const raw = '{"error":{"message":"{\\"error\\":{\\"code\\":500,\\"message\\":\\"Internal error encountered.\\"}}","code":500}}'
    expect(describeGeminiError(raw)).toBe('Internal error encountered.')
  })

  it('labels quota errors', () => {
    expect(describeGeminiError('{"error":{"code":429,"message":"Quota exceeded for metric","status":"RESOURCE_EXHAUSTED"}}'))
      .toBe('Gemini quota or rate limit reached: Quota exceeded for metric')
  })

  it('passes plain messages through', () => {
    expect(describeGeminiError('Invalid or unavailable mode: bogus')).toBe('Invalid or unavailable mode: bogus')
  })
})

describe('isGeminiAuthError', () => {
  it('recognises the sign-in failures session/new reports', () => {
    expect(isGeminiAuthError('Authentication required.')).toBe(true)
    expect(isGeminiAuthError('Gemini API key is missing or not configured.')).toBe(true)
    expect(isGeminiAuthError('API key not valid. Please pass a valid API key.')).toBe(true)
    expect(isGeminiAuthError('Invalid or unavailable mode: bogus')).toBe(false)
  })
})
