/**
 * Restarting the launchd service from a process the service itself may own.
 *
 * `codekin upgrade`, `codekin restart` and `codekin service install` are often
 * run by an agent session, which is a child of the Codekin server. On macOS a
 * restart is two launchctl calls (unload, then load): the unload stops the
 * server, the server stops its sessions, and the command dies before it gets
 * to the load. launchd only respawns after a crash, so the service stays down.
 *
 * So the two calls are handed to a helper that outlives the service: a shell
 * in its own session (launchd kills the job's process group when it stops, and
 * a new session is a new group) whose work runs in a background subshell, so
 * it is orphaned at once and nothing walking the session's process tree finds
 * it. The caller then only watches for the result and may be killed safely.
 *
 * systemd needs none of this: `systemctl --user restart` is one request that
 * the user manager carries out even when the caller dies with the service.
 */

import { spawn, spawnSync } from 'child_process'

/**
 * The helper. Positional arguments: plist path, launchd label, log file,
 * seconds to wait before stopping (so the caller's last output is delivered).
 *
 * `launchctl load` can exit 0 without loading and can fail while the old job
 * is still being torn down, so success is judged by `launchctl list` and the
 * load is retried.
 */
export const LAUNCHD_RESTART_SCRIPT = `
trap '' HUP
plist=$1
label=$2
log=$3
delay=$4
(
  sleep "$delay"
  echo "$(date '+%Y-%m-%dT%H:%M:%S%z') restarting $label"
  launchctl unload "$plist"
  n=0
  while :; do
    launchctl load "$plist"
    if launchctl list "$label" >/dev/null 2>&1; then
      echo "$(date '+%Y-%m-%dT%H:%M:%S%z') $label loaded"
      exit 0
    fi
    n=$((n + 1))
    if [ "$n" -ge 10 ]; then
      echo "$(date '+%Y-%m-%dT%H:%M:%S%z') giving up: launchctl load did not bring $label back"
      exit 1
    fi
    sleep 2
  done
) >>"$log" 2>&1 </dev/null &
`

/**
 * Start the helper and return once it is running on its own (the outer shell
 * has exited, so the helper no longer has this process as its parent).
 *
 * The helper gets a minimal environment: launchd starts the service with the
 * plist's variables, so nothing from an agent session's shell is needed.
 */
export function scheduleLaunchdRestart({ plist, label, logFile, delaySeconds = 1, env = process.env, spawnImpl = spawn }) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(
      '/bin/sh',
      ['-c', LAUNCHD_RESTART_SCRIPT, 'codekin-restart', plist, label, logFile, String(delaySeconds)],
      {
        detached: true,
        stdio: 'ignore',
        env: { PATH: env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin', HOME: env.HOME || '' },
      },
    )
    child.once('error', reject)
    child.once('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`restart helper exited with code ${code}`))
    })
  })
}

/** Parse `launchctl list <label>`: `"PID" = 123;` is present only while the job's process runs. */
export function parseLaunchdPid(listOutput) {
  const match = /"PID"\s*=\s*(\d+);/.exec(listOutput || '')
  return match ? Number(match[1]) : null
}

/** Whether the job is loaded, and its process id when it is running. */
export function launchdJobState(label, { spawnSyncImpl = spawnSync } = {}) {
  const result = spawnSyncImpl('launchctl', ['list', label], { encoding: 'utf-8' })
  if (result.status !== 0) return { loaded: false, pid: null }
  return { loaded: true, pid: parseLaunchdPid(result.stdout) }
}

/**
 * Wait until the job runs as a process other than `previousPid`.
 * Resolves `{ ok: true, pid }`, or `{ ok: false }` after the timeout.
 */
export async function waitForLaunchdRestart({
  label,
  previousPid,
  timeoutMs = 60_000,
  intervalMs = 500,
  getState = launchdJobState,
  sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const state = getState(label)
    if (state.loaded && state.pid && state.pid !== previousPid) return { ok: true, pid: state.pid }
    if (Date.now() >= deadline) return { ok: false }
    await sleep(intervalMs)
  }
}
