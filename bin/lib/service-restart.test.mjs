/**
 * Tests for the launchd restart helper (bin/lib/service-restart.mjs).
 *
 * The helper is a POSIX shell script, so it runs here against a stand-in
 * `launchctl` placed first on PATH, on Linux as well as macOS.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn } from 'child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import {
  launchdJobState,
  parseLaunchdPid,
  scheduleLaunchdRestart,
  waitForLaunchdRestart,
} from './service-restart.mjs'

const MODULE_URL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'service-restart.mjs')).href

/**
 * A `launchctl` that records its calls next to itself. `unload` takes a moment,
 * like a graceful shutdown. `load` fails once for each line in `fail-loads`.
 */
const FAKE_LAUNCHCTL = `#!/bin/sh
dir=$(dirname "$0")
echo "$1" >> "$dir/calls"
case "$1" in
  unload) sleep 0.3; rm -f "$dir/loaded" ;;
  load)
    if [ -s "$dir/fail-loads" ]; then
      sed 1d "$dir/fail-loads" > "$dir/fail-loads.tmp"; mv "$dir/fail-loads.tmp" "$dir/fail-loads"
      exit 0
    fi
    touch "$dir/loaded" ;;
  list) [ -f "$dir/loaded" ] ;;
esac
`

let dir
let env
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codekin-restart-'))
  writeFileSync(join(dir, 'launchctl'), FAKE_LAUNCHCTL)
  chmodSync(join(dir, 'launchctl'), 0o755)
  writeFileSync(join(dir, 'loaded'), '')
  env = { PATH: `${dir}:${process.env.PATH}`, HOME: dir }
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const calls = () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf-8').trim().split('\n') : [])
const log = () => (existsSync(join(dir, 'restart.log')) ? readFileSync(join(dir, 'restart.log'), 'utf-8') : '')

async function until(check, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out; calls: ${calls().join(',')}; log: ${log()}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

const schedule = (extra = {}) => scheduleLaunchdRestart({
  plist: join(dir, 'ai.codekin.plist'),
  label: 'ai.codekin',
  logFile: join(dir, 'restart.log'),
  delaySeconds: 0.2,
  env,
  ...extra,
})

describe.skipIf(process.platform === 'win32')('launchd restart helper', () => {
  it('unloads, loads, and confirms the job is back', async () => {
    await schedule()
    // Scheduling returns before the helper has done anything.
    expect(calls()).toEqual([])
    await until(() => log().includes('ai.codekin loaded'))
    expect(calls()).toEqual(['unload', 'load', 'list'])
    expect(existsSync(join(dir, 'loaded'))).toBe(true)
  })

  it('retries a load that did not bring the job back', async () => {
    writeFileSync(join(dir, 'fail-loads'), 'once\n')
    await schedule()
    await until(() => log().includes('ai.codekin loaded'))
    expect(calls()).toEqual(['unload', 'load', 'list', 'load', 'list'])
  })

  it('starts a job that was not loaded', async () => {
    rmSync(join(dir, 'loaded'))
    await schedule()
    await until(() => log().includes('ai.codekin loaded'))
    expect(existsSync(join(dir, 'loaded'))).toBe(true)
  })

  it('finishes the restart after the caller and its whole process group are killed', async () => {
    // The caller stands in for `codekin upgrade` run by an agent session: it
    // schedules the restart and is then killed with its process group, which
    // is what launchd does to the service's processes when the job stops.
    const script = `
      import { scheduleLaunchdRestart } from ${JSON.stringify(MODULE_URL)}
      await scheduleLaunchdRestart(JSON.parse(process.argv[1]))
      console.log('scheduled')
      setInterval(() => {}, 1000)
    `
    const options = {
      plist: join(dir, 'ai.codekin.plist'),
      label: 'ai.codekin',
      logFile: join(dir, 'restart.log'),
      delaySeconds: 1,
      env,
    }
    const caller = spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(options)], {
      detached: true,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    await new Promise((resolve, reject) => {
      caller.once('error', reject)
      caller.stdout.on('data', chunk => { if (String(chunk).includes('scheduled')) resolve() })
    })
    const exited = new Promise(resolve => caller.once('exit', resolve))
    process.kill(-caller.pid, 'SIGKILL')
    await exited
    // Killed before the helper's delay ran out, so nothing has happened yet.
    expect(calls()).toEqual([])

    await until(() => log().includes('ai.codekin loaded'))
    expect(calls()).toEqual(['unload', 'load', 'list'])
  })

  it('rejects when the helper cannot be started', async () => {
    const failing = () => {
      const child = spawn('/bin/sh', ['-c', 'exit 3'])
      return child
    }
    await expect(schedule({ spawnImpl: failing })).rejects.toThrow('code 3')
  })
})

describe('launchd job state', () => {
  it('reads the process id from `launchctl list <label>`', () => {
    const running = '{\n\t"LimitLoadToSessionType" = "Aqua";\n\t"Label" = "ai.codekin";\n\t"PID" = 4321;\n\t"Program" = "/usr/local/bin/node";\n};\n'
    const stopped = '{\n\t"Label" = "ai.codekin";\n\t"LastExitStatus" = 256;\n};\n'
    expect(parseLaunchdPid(running)).toBe(4321)
    expect(parseLaunchdPid(stopped)).toBeNull()
    expect(parseLaunchdPid('')).toBeNull()
  })

  it('reports loaded and pid from the launchctl exit status and output', () => {
    const loaded = () => ({ status: 0, stdout: '"PID" = 77;' })
    const missing = () => ({ status: 113, stdout: '' })
    expect(launchdJobState('ai.codekin', { spawnSyncImpl: loaded })).toEqual({ loaded: true, pid: 77 })
    expect(launchdJobState('ai.codekin', { spawnSyncImpl: missing })).toEqual({ loaded: false, pid: null })
  })
})

describe('waitForLaunchdRestart', () => {
  const noSleep = () => Promise.resolve()

  it('waits through the old process and the unloaded gap for a new process', async () => {
    const states = [
      { loaded: true, pid: 10 },
      { loaded: false, pid: null },
      { loaded: true, pid: null },
      { loaded: true, pid: 11 },
    ]
    const result = await waitForLaunchdRestart({
      label: 'ai.codekin', previousPid: 10, getState: () => states.shift(), sleep: noSleep,
    })
    expect(result).toEqual({ ok: true, pid: 11 })
    expect(states).toEqual([])
  })

  it('gives up after the timeout when the old process is still the one running', async () => {
    const result = await waitForLaunchdRestart({
      label: 'ai.codekin', previousPid: 10, timeoutMs: 0, getState: () => ({ loaded: true, pid: 10 }), sleep: noSleep,
    })
    expect(result).toEqual({ ok: false })
  })
})
