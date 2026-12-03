#!/usr/bin/env node
/**
 * Codekin CLI
 *
 * Usage:
 *   codekin start                  Run server in foreground
 *   codekin stop                   Stop the running background service
 *   codekin restart                Restart the background service
 *   codekin setup                  First-time setup wizard
 *   codekin service install        Install + start background service
 *   codekin service uninstall      Remove background service
 *   codekin service status         Show service status
 *   codekin config                  Update settings
 *   codekin token                  Print access URL with auth token
 *   codekin relay <cmd>            Hosted relay pairing + connector
 *   codekin upgrade                Upgrade to latest version
 *   codekin uninstall              Remove Codekin entirely
 */

import { execSync, execFileSync, spawnSync } from 'child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, createReadStream, rmSync } from 'fs'
import { homedir, platform } from 'os'
import { join, dirname } from 'path'
import { pathToFileURL } from 'url'
import { createInterface } from 'readline'
import {
  PACKAGE_ROOT,
  buildServerEnv,
  configPaths,
  findFrontendDist,
  findServerScript,
  generateToken,
  readEnvFile as readEnvFileAt,
  resolvePort,
  writeEnvFile as writeEnvFileAt,
} from './lib/launch.mjs'
import { launchdJobState, scheduleLaunchdRestart, waitForLaunchdRestart } from './lib/service-restart.mjs'

const { configDir: CONFIG_DIR, tokenFile: TOKEN_FILE, envFile: ENV_FILE } = configPaths()

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ensureConfigDir() {
  mkdirSync(CONFIG_DIR, { recursive: true })
}

function readToken() {
  if (existsSync(TOKEN_FILE)) return readFileSync(TOKEN_FILE, 'utf-8').trim()
  return null
}

function readEnvFile() {
  return readEnvFileAt(ENV_FILE)
}

function writeEnvFile(vars) {
  writeEnvFileAt(ENV_FILE, vars)
}

function getPort() {
  return resolvePort(readEnvFile())
}

function openTtyInput() {
  // When piped (curl | bash), stdin is not a TTY — open /dev/tty directly
  if (process.stdin.isTTY) return { input: process.stdin, cleanup: null }
  try {
    const tty = createReadStream('/dev/tty', { encoding: 'utf-8' })
    return { input: tty, cleanup: () => tty.destroy() }
  } catch {
    // No TTY available (CI, headless) — fall back to stdin
    return { input: process.stdin, cleanup: null }
  }
}

function prompt(question) {
  const { input, cleanup } = openTtyInput()
  const rl = createInterface({ input, output: process.stdout })
  return new Promise(resolve => {
    rl.question(question, answer => {
      rl.close()
      if (cleanup) cleanup()
      resolve(answer.trim())
    })
    // If input closes without an answer (non-interactive), resolve empty
    rl.on('close', () => resolve(''))
  })
}

function printAccessUrl() {
  const token = readToken()
  const port = getPort()
  if (token) {
    // Fragment, not query: the part after '#' is never sent in the HTTP
    // request, so the token stays out of server and proxy access logs.
    console.log(`\nCodekin is running at: http://localhost:${port}/#token=${token}\n`)
  } else {
    console.log(`\nCodekin is running at: http://localhost:${port}\n`)
  }
}

// ---------------------------------------------------------------------------
// Relay (hosted control plane pairing + connector)
// ---------------------------------------------------------------------------

const RELAY_CREDENTIAL_FILE = join(CONFIG_DIR, 'relay.json')

function readRelayCredential() {
  if (!existsSync(RELAY_CREDENTIAL_FILE)) return null
  try {
    const parsed = JSON.parse(readFileSync(RELAY_CREDENTIAL_FILE, 'utf-8'))
    // The desktop app keeps the secret in the Keychain and the file only says
    // so ("secretRef"); the CLI never needs the secret itself.
    if (parsed && parsed.url && parsed.machineId && (parsed.machineSecret || parsed.secretRef)) return parsed
    return null
  } catch {
    return null
  }
}

function findConnectorScript() {
  const compiled = join(PACKAGE_ROOT, 'server', 'dist', 'relay', 'connector-cli.js')
  if (existsSync(compiled)) return { script: compiled, runner: process.execPath }
  const ts = join(PACKAGE_ROOT, 'server', 'relay', 'connector-cli.ts')
  if (existsSync(ts)) return { script: ts, runner: 'tsx' }
  throw new Error('Connector script not found. Run npm run build in server/ first.')
}

/**
 * The shared pairing client (server/relay/pairing-client.ts): the same code
 * the local server runs for the in-app "Pair with app.codekin.ai" control.
 */
async function loadPairingClient() {
  const compiled = join(PACKAGE_ROOT, 'server', 'dist', 'relay', 'pairing-client.js')
  if (!existsSync(compiled)) {
    console.error('Pairing needs the compiled server (server/dist). Run: npx tsc -p server/tsconfig.json')
    process.exit(1)
  }
  return import(pathToFileURL(compiled).href)
}

async function loadDevicesCli() {
  const compiled = join(PACKAGE_ROOT, 'server', 'dist', 'relay', 'devices-cli.js')
  if (!existsSync(compiled)) {
    console.error('This needs the compiled server (server/dist). Run: npx tsc -p server/tsconfig.json')
    process.exit(1)
  }
  return import(pathToFileURL(compiled).href)
}

/** `codekin relay devices …`: server/relay/devices-cli.ts, from the compiled server. */
async function cmdRelayDevices(args) {
  const { runDevicesCommand } = await loadDevicesCli()
  process.exit(runDevicesCommand(args, RELAY_CREDENTIAL_FILE))
}

/**
 * Right after pairing, the person is at this terminal and in the browser at
 * once: ask for the code the browser shows, so it can control this computer
 * (signed-intents spec §5.3). Skippable; `codekin relay devices approve`
 * does the same later.
 */
async function promptForBrowserCode() {
  const later = 'To let a browser control this computer later, choose "Confirm this browser" in the web app\n' +
    'and run: codekin relay devices approve <code>'
  if (!process.stdin.isTTY) {
    console.log(later)
    return
  }
  const { runDevicesCommand } = await loadDevicesCli()
  const { createInterface } = await import('node:readline/promises')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  console.log('\nYour browser now shows a code (if not, choose "Confirm this browser" for this computer there).')
  try {
    for (;;) {
      const answer = (await rl.question('Type it here to let that browser control this computer, or press Enter to skip: ')).trim()
      if (!answer) {
        console.log(later)
        break
      }
      // The browser's one-line command (or just its token) works here too.
      const token = answer.split(/\s+/).pop()
      const args = /^[A-Za-z0-9_-]{22}$/.test(token) ? ['trust', token] : ['approve', answer]
      if (runDevicesCommand(args, RELAY_CREDENTIAL_FILE) === 0) break
    }
  } finally {
    rl.close()
  }
}

/**
 * The hosted install command carries a trust token for the browser that
 * generated it (CODEKIN_TRUST_TOKEN, spec §5.2b): keep it here so that
 * browser is confirmed the moment it asks, with no code typed. Without one,
 * ask for the browser's code as before.
 */
async function confirmBrowserAfterPairing() {
  if (!process.env.CODEKIN_TRUST_TOKEN) {
    await promptForBrowserCode()
    return
  }
  const { runDevicesCommand } = await loadDevicesCli()
  runDevicesCommand(['trust'], RELAY_CREDENTIAL_FILE)
}

function printPairedNextSteps(managed) {
  if (managed) {
    console.log('The Codekin service brings this machine online within a few seconds.')
    console.log("If the service isn't running, start it with `codekin service install` (or `codekin start`).")
    console.log('Check with: codekin relay status')
  } else {
    console.log('Run `codekin relay connect` to bring this machine online.')
  }
}

async function cmdRelayLogin(args) {
  const urlFlag = args.indexOf('--url')
  const relayUrl = urlFlag !== -1 && args[urlFlag + 1] ? args[urlFlag + 1] : undefined
  const codeFlag = args.indexOf('--code')
  // The pairing token is a bearer secret: prefer the environment, which
  // (unlike argv) is not visible in `ps` or kept in shell history.
  const pairingToken = (codeFlag !== -1 ? args[codeFlag + 1] : null) || process.env.CODEKIN_PAIR_TOKEN || null
  const managed = !args.includes('--unmanaged')

  const existing = readRelayCredential()
  if (existing) {
    console.log(`Already paired with ${existing.url} (machine ${existing.machineId}).`)
    console.log('Run `codekin relay logout` first to pair again.')
    process.exit(1)
  }

  const { RelayPairing, claimPairingToken, PairingError } = await loadPairingClient()
  const as = (login) => (login ? ` as @${login}` : '')

  // Browser-first pairing: a token minted in the hosted UI claims directly —
  // no verification URL, no polling.
  if (pairingToken) {
    try {
      const result = await claimPairingToken(relayUrl, pairingToken, managed)
      console.log(`Paired${as(result.ownerLogin)}. Machine id: ${result.machineId}`)
      printPairedNextSteps(managed)
      if (managed) await confirmBrowserAfterPairing()
      return
    } catch (err) {
      if (err instanceof PairingError && err.message === 'expired') {
        console.error('Pairing token expired — generate a fresh install command in the hosted UI.')
      } else {
        console.error(`${err.message}. Generate a fresh install command in the hosted UI.`)
      }
      process.exit(1)
    }
  }

  const pairing = new RelayPairing({ managed, log: { log: () => {}, warn: () => {} } })
  let started
  try {
    started = await pairing.start(relayUrl)
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
  console.log('\nTo pair this machine, open:\n')
  console.log(`    ${started.state.verificationUrl}\n`)
  console.log(`and confirm the code: ${started.state.userCode}\n`)
  console.log('Waiting for approval (Ctrl-C to cancel)...')

  const result = await started.done
  if (result.state === 'complete') {
    console.log(`\nPaired${as(result.ownerLogin)}. Machine id: ${result.machineId}`)
    printPairedNextSteps(managed)
    if (managed) await confirmBrowserAfterPairing()
    return
  }
  if (result.state === 'denied') console.error('\nPairing was denied in the hosted UI.')
  else if (result.state === 'expired') console.error('\nPairing request expired. Run `codekin relay login` again.')
  else console.error(`\n${result.detail || 'Pairing failed.'}`)
  process.exit(1)
}

function cmdRelayConnect(args) {
  const credential = readRelayCredential()
  if (!credential) {
    console.error('Not paired. Run `codekin relay login` first.')
    process.exit(1)
  }
  if (credential.managed === true && !args.includes('--foreground')) {
    console.log('This machine is paired in managed mode: the Codekin service already runs the relay connector.')
    console.log('Check it with: codekin relay status')
    console.log('To run the connector in this terminal instead, set CODEKIN_RELAY_CONNECTOR=off for the')
    console.log('service (otherwise the two will take turns replacing each other) and use --foreground.')
    process.exit(0)
  }
  const { script, runner } = findConnectorScript()
  console.log(`Connecting to ${credential.url} as machine ${credential.machineId}...`)
  const result = spawnSync(runner, [script], {
    env: { ...process.env, ...readEnvFile() },
    stdio: 'inherit',
  })
  process.exit(result.status ?? 0)
}

/**
 * Ask the local Codekin server for its embedded connector state
 * (GET /api/relay/status). Returns null when the server is unreachable or
 * predates the endpoint.
 */
async function fetchLocalRelayStatus() {
  const env = readEnvFile()
  let token = env.AUTH_TOKEN || null
  if (!token && env.AUTH_TOKEN_FILE && existsSync(env.AUTH_TOKEN_FILE)) {
    token = readFileSync(env.AUTH_TOKEN_FILE, 'utf-8').trim()
  }
  token = token || readToken()
  try {
    const res = await fetch(`http://127.0.0.1:${getPort()}/api/relay/status`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(2000),
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

const RELAY_STATE_LABELS = {
  connected: 'online',
  update_required: 'connected, but the relay requires a newer Codekin (run `codekin upgrade`)',
  devices_unconfirmed: 'connected, but your workspace requires confirmed devices (confirm a browser: `codekin relay devices approve <code>`)',
  connecting: 'connecting',
  disconnected: 'disconnected (retrying)',
  replaced: 'stopped — another connector took over this machine',
  auth_failed: 'stopped — the relay rejected this credential (re-pair)',
  unmanaged: 'not run by the service (unmanaged credential; use `codekin relay connect`)',
  disabled: 'disabled (CODEKIN_RELAY_CONNECTOR=off)',
  unpaired: 'service has not seen a credential yet',
  stopped: 'stopped',
}

async function cmdRelayStatus() {
  const credential = readRelayCredential()
  if (!credential) {
    console.log('Not paired. Run `codekin relay login` to pair this machine.')
    return
  }
  console.log(`Relay:      ${credential.url}`)
  console.log(`Machine id: ${credential.machineId}`)
  console.log(`Mode:       ${credential.managed === true ? 'managed (connector runs inside the Codekin service)' : 'unmanaged (run `codekin relay connect` yourself)'}`)
  const local = await fetchLocalRelayStatus()
  if (local) {
    const label = RELAY_STATE_LABELS[local.state] || local.state
    console.log(`Connector:  ${label}${local.detail ? ` (${local.detail})` : ''}`)
  } else if (credential.managed === true) {
    console.log('Connector:  unknown — the local Codekin service is not reachable or is older than this CLI')
  }
  try {
    // `ready` checks the relay's database and sockets; relays older than
    // 0.11.0 only have `/api/health`, which answers the same `{ ok }` shape.
    let res = await fetch(`${credential.url}/api/health/ready`)
    if (res.status === 404) res = await fetch(`${credential.url}/api/health`)
    const data = await res.json()
    console.log(`Hub health: ${data.ok ? 'ok' : 'unhealthy'}`)
  } catch {
    console.log('Hub health: unreachable')
  }
}

function cmdRelayLogout() {
  if (!existsSync(RELAY_CREDENTIAL_FILE)) {
    console.log('Not paired; nothing to remove.')
    return
  }
  const credential = readRelayCredential()
  rmSync(RELAY_CREDENTIAL_FILE)
  // The machine identity key and device list belong to this pairing; a new
  // pairing makes new ones. (The desktop app's unpair also clears their
  // Keychain item.)
  for (const name of ['relay-identity.json', 'relay-devices.json']) {
    rmSync(join(CONFIG_DIR, name), { force: true })
  }
  console.log('Removed local pairing credential, identity key and device list.')
  if (credential?.secretRef) {
    console.log('Its secret and identity key stay in the macOS Keychain (service "ai.codekin.desktop.relay") until you remove them')
    console.log('there or unpair from the Codekin desktop app, which removes both.')
  }
  console.log('The Codekin service stops its relay connector within a few seconds.')
  console.log('To fully revoke this machine, also remove it in the hosted app under Settings → Machines.')
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdSetup({ regenerate = false } = {}) {
  ensureConfigDir()

  console.log('\n-- Codekin Setup --\n')

  const existing = readEnvFile()

  // Auth token
  const existingToken = readToken()
  if (existingToken && !regenerate) {
    console.log('Auth token: (already exists, use --regenerate to replace)')
  } else {
    const token = generateToken()
    writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 })
    console.log('Auth token: generated')
  }

  console.log('\nSession auto-naming uses the Claude CLI — no extra API keys needed.')

  // Write env file
  const frontendDist = findFrontendDist()
  const envVars = {
    ...existing,
    AUTH_TOKEN_FILE: TOKEN_FILE,
  }
  if (frontendDist) envVars.FRONTEND_DIST = frontendDist
  writeEnvFile(envVars)

  console.log(`\nConfig saved to ${CONFIG_DIR}`)

  printAccessUrl()
}

function cmdToken() {
  const token = readToken()
  if (!token) {
    console.error('No token found. Run: codekin setup')
    process.exit(1)
  }
  printAccessUrl()
}

function cmdStart() {
  const { script, runner } = findServerScript()
  const env = buildServerEnv({ baseEnv: process.env, fileVars: readEnvFile(), frontendDist: findFrontendDist() })

  console.log(`Starting Codekin server (${script})...`)
  printAccessUrl()

  const result = spawnSync(runner, [script], {
    env,
    stdio: 'inherit',
  })
  process.exit(result.status ?? 0)
}

// ---------------------------------------------------------------------------
// Service: macOS (launchd)
// ---------------------------------------------------------------------------

const LAUNCHD_LABEL = 'ai.codekin'
const LAUNCHD_PLIST = join(homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)
/** Output of the helper that restarts the launchd job (bin/lib/service-restart.mjs). */
const SERVICE_RESTART_LOG = join(homedir(), '.codekin', 'service-restart.log')

function buildPlist() {
  const { script, runner } = findServerScript()
  const envVars = readEnvFile()
  // Inject PATH and HOME so launchd service can find gh, node, etc.
  if (!envVars.PATH && process.env.PATH) envVars.PATH = process.env.PATH
  if (!envVars.HOME) envVars.HOME = homedir()
  const escXml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const envEntries = Object.entries(envVars)
    .map(([k, v]) => `\t\t<key>${escXml(k)}</key>\n\t\t<string>${escXml(v)}</string>`)
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${LAUNCHD_LABEL}</string>
\t<key>ProgramArguments</key>
\t<array>
\t\t<string>${runner}</string>
\t\t<string>${script}</string>
\t</array>
\t<key>EnvironmentVariables</key>
\t<dict>
${envEntries}
\t</dict>
\t<key>RunAtLoad</key>
\t<true/>
\t<!--
\t  KeepAlive as a dict (not <true/>) so a clean exit (e.g. \`codekin stop\`,
\t  which sends SIGTERM and triggers gracefulShutdown → exit(0)) is NOT
\t  respawned. Only crashes (non-zero exit) trigger restart, preserving
\t  the daemon UX without making the process unkillable.
\t-->
\t<key>KeepAlive</key>
\t<dict>
\t\t<key>SuccessfulExit</key>
\t\t<false/>
\t</dict>
\t<key>StandardOutPath</key>
\t<string>${join(homedir(), '.codekin', 'server.log')}</string>
\t<key>StandardErrorPath</key>
\t<string>${join(homedir(), '.codekin', 'server.log')}</string>
</dict>
</plist>
`
}

/**
 * Start the launchd job, or restart it when it is already loaded. launchd
 * reads the plist at load time, so a rewritten plist takes effect here.
 *
 * A restart is an unload followed by a load. This command may be running in a
 * Codekin session, which the unload kills, so both calls are handed to a
 * helper that outlives the service (bin/lib/service-restart.mjs).
 */
async function startOrRestartLaunchdJob() {
  const before = launchdJobState(LAUNCHD_LABEL)
  if (!before.loaded) {
    return spawnSync('launchctl', ['load', LAUNCHD_PLIST], { stdio: 'inherit' }).status === 0
  }
  mkdirSync(dirname(SERVICE_RESTART_LOG), { recursive: true })
  printRestartNotice()
  try {
    await scheduleLaunchdRestart({ plist: LAUNCHD_PLIST, label: LAUNCHD_LABEL, logFile: SERVICE_RESTART_LOG })
  } catch (err) {
    console.error(`Could not start the restart helper: ${err.message}`)
    return false
  }
  const result = await waitForLaunchdRestart({ label: LAUNCHD_LABEL, previousPid: before.pid })
  if (!result.ok) console.error(`The service did not come back within a minute. Log: ${SERVICE_RESTART_LOG}`)
  return result.ok
}

async function serviceInstallMac() {
  mkdirSync(dirname(LAUNCHD_PLIST), { recursive: true })
  mkdirSync(join(homedir(), '.codekin'), { recursive: true })

  writeFileSync(LAUNCHD_PLIST, buildPlist())
  if (await startOrRestartLaunchdJob()) {
    console.log('Codekin service installed and started.')
    printAccessUrl()
  } else {
    console.error('Failed to load launchd service.')
    process.exit(1)
  }
}

function serviceUninstallMac() {
  if (!existsSync(LAUNCHD_PLIST)) {
    console.log('Service not installed.')
    return
  }
  spawnSync('launchctl', ['unload', LAUNCHD_PLIST], { stdio: 'inherit' })
  rmSync(LAUNCHD_PLIST, { force: true })
  console.log('Codekin service removed.')
}

function serviceStatusMac() {
  if (launchdJobState(LAUNCHD_LABEL).loaded) {
    console.log('Codekin service is running.')
    printAccessUrl()
  } else {
    console.log('Codekin service is not running.')
  }
}

// ---------------------------------------------------------------------------
// Service: Linux (systemd --user)
// ---------------------------------------------------------------------------

const SYSTEMD_SERVICE_DIR = join(homedir(), '.config', 'systemd', 'user')
const SYSTEMD_SERVICE_FILE = join(SYSTEMD_SERVICE_DIR, 'codekin.service')

function buildSystemdUnit() {
  const { script, runner } = findServerScript()
  return `[Unit]
Description=Codekin - Web UI for Claude Code
After=network.target

[Service]
Type=simple
ExecStart=${runner} ${script}
EnvironmentFile=${ENV_FILE}
# on-failure (not always) so \`codekin stop\` / \`systemctl --user stop\` exits
# cleanly without an immediate respawn. Crashes still get restarted.
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`
}

function serviceInstallLinux() {
  mkdirSync(SYSTEMD_SERVICE_DIR, { recursive: true })
  mkdirSync(join(homedir(), '.codekin'), { recursive: true })

  writeFileSync(SYSTEMD_SERVICE_FILE, buildSystemdUnit())

  spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' })

  // Enable linger so service survives logout (best-effort)
  spawnSync('loginctl', ['enable-linger', process.env.USER || ''], { stdio: 'pipe' })

  let result
  if (systemdServiceActive()) {
    // `enable --now` leaves a running service alone, so after an upgrade the
    // old version would keep running. Restart is a single request that systemd
    // completes even when this command is killed along with the service (it
    // is, when run from a Codekin session), so it comes last.
    spawnSync('systemctl', ['--user', 'enable', 'codekin'], { stdio: 'inherit' })
    printRestartNotice()
    result = spawnSync('systemctl', ['--user', 'restart', 'codekin'], { stdio: 'inherit' })
  } else {
    result = spawnSync('systemctl', ['--user', 'enable', '--now', 'codekin'], { stdio: 'inherit' })
  }

  if (result.status === 0) {
    console.log('Codekin service installed and started.')
    printAccessUrl()
  } else {
    console.error('Failed to start systemd service. Check: journalctl --user -u codekin')
    process.exit(1)
  }
}

function serviceUninstallLinux() {
  spawnSync('systemctl', ['--user', 'disable', '--now', 'codekin'], { stdio: 'inherit' })
  rmSync(SYSTEMD_SERVICE_FILE, { force: true })
  spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' })
  console.log('Codekin service removed.')
}

function systemdServiceActive() {
  const result = spawnSync('systemctl', ['--user', 'is-active', 'codekin'], { encoding: 'utf-8' })
  return (result.stdout || '').trim() === 'active'
}

function serviceStatusLinux() {
  if (systemdServiceActive()) {
    console.log('Codekin service is running.')
    printAccessUrl()
  } else {
    console.log('Codekin service is not running.')
  }
}

// ---------------------------------------------------------------------------
// Stop (cross-platform)
// ---------------------------------------------------------------------------

function cmdStop() {
  const os = platform()
  if (os === 'darwin') {
    if (!existsSync(LAUNCHD_PLIST)) {
      console.log('Codekin background service is not installed.')
      console.log('If a foreground server is running, switch to its terminal and press Ctrl+C.')
      return
    }
    const result = spawnSync('launchctl', ['unload', LAUNCHD_PLIST], { stdio: 'inherit' })
    if (result.status === 0) {
      // launchctl unload (no -w) takes the agent out of the current session's
      // launchd job list. The plist file stays in ~/Library/LaunchAgents/, so
      // loginwindow loads it again at next user login (which fires RunAtLoad).
      // The user has to take an explicit action to opt out of that.
      console.log('Codekin service stopped (launchctl unload).')
      console.log('Notes:')
      console.log('  - Plist file is still at ' + LAUNCHD_PLIST + '.')
      console.log('  - It will reload automatically at next user login (RunAtLoad re-fires).')
      console.log('  - To resume now without waiting:     launchctl load ' + LAUNCHD_PLIST)
      console.log('  - To stop permanently (no auto-load): codekin service uninstall')
    } else {
      console.error('Failed to stop launchd service.')
      process.exit(1)
    }
  } else if (os === 'linux') {
    if (!existsSync(SYSTEMD_SERVICE_FILE)) {
      console.log('Codekin background service is not installed.')
      console.log('If a foreground server is running, switch to its terminal and press Ctrl+C.')
      return
    }
    const result = spawnSync('systemctl', ['--user', 'stop', 'codekin'], { stdio: 'pipe', encoding: 'utf-8' })
    if (result.status === 0) {
      console.log('Codekin service stopped. The unit remains installed —')
      console.log('  - to start it again:     systemctl --user start codekin')
      console.log('  - to remove permanently: codekin service uninstall')
    } else {
      const msg = (result.stderr || '').trim()
      if (msg) console.error(msg)
      process.exit(1)
    }
  } else {
    console.error(`Service stop is not supported on ${os}. Press Ctrl+C in the foreground server's terminal.`)
    process.exit(1)
  }
}

/**
 * Restart the background service. The server probes the agent CLIs (Claude,
 * Codex, OpenCode, Grok) only at startup, so this is also how a CLI installed
 * or signed in after boot gets picked up.
 */
async function cmdRestart() {
  const os = platform()
  if (os === 'darwin') {
    if (!existsSync(LAUNCHD_PLIST)) {
      printNoServiceHint()
      return
    }
    // Starts the job when it is stopped (`codekin stop`), restarts it otherwise.
    if (await startOrRestartLaunchdJob()) {
      console.log('Codekin service restarted.')
    } else {
      console.error('Failed to restart launchd service. Log: ~/.codekin/server.log')
      process.exit(1)
    }
  } else if (os === 'linux') {
    if (!existsSync(SYSTEMD_SERVICE_FILE)) {
      printNoServiceHint()
      return
    }
    // One request that systemd completes even when this command dies with the
    // service, as it does when run from a Codekin session.
    printRestartNotice()
    const result = spawnSync('systemctl', ['--user', 'restart', 'codekin'], { stdio: 'pipe', encoding: 'utf-8' })
    if (result.status === 0) {
      console.log('Codekin service restarted.')
    } else {
      const msg = (result.stderr || '').trim()
      if (msg) console.error(msg)
      console.error('Check: journalctl --user -u codekin')
      process.exit(1)
    }
  } else {
    console.error(`Service restart is not supported on ${os}. Press Ctrl+C in the foreground server's terminal, then run 'codekin start'.`)
    process.exit(1)
  }
}

/** Said before the restart, because from a Codekin session nothing after it is printed. */
function printRestartNotice() {
  console.log('Restarting the Codekin service...')
  if (process.env.CODEKIN_SESSION_ID) {
    console.log('This command is running in a Codekin session, which the restart interrupts. The service comes back on its own.')
  }
}

function printNoServiceHint() {
  console.log('Codekin background service is not installed.')
  console.log("  - Foreground server: press Ctrl+C in its terminal, then run 'codekin start'.")
  console.log('  - Desktop app: quit it (Cmd+Q) and open it again.')
}

// ---------------------------------------------------------------------------
// Service dispatch
// ---------------------------------------------------------------------------

/** Whether the background service is set up on this machine (running or not). */
function serviceInstalled() {
  const os = platform()
  if (os === 'darwin') return existsSync(LAUNCHD_PLIST)
  if (os === 'linux') return existsSync(SYSTEMD_SERVICE_FILE)
  return false
}

function serviceRunning() {
  const os = platform()
  if (os === 'darwin') return launchdJobState(LAUNCHD_LABEL).loaded
  if (os === 'linux') return systemdServiceActive()
  return false
}

async function serviceDispatch(action) {
  const os = platform()
  if (os === 'darwin') {
    if (action === 'install') await serviceInstallMac()
    else if (action === 'uninstall') serviceUninstallMac()
    else if (action === 'status') serviceStatusMac()
  } else if (os === 'linux') {
    if (action === 'install') serviceInstallLinux()
    else if (action === 'uninstall') serviceUninstallLinux()
    else if (action === 'status') serviceStatusLinux()
  } else {
    console.error(`Service management is not supported on ${os}. Use 'codekin start' for foreground mode.`)
    process.exit(1)
  }
}

// ---------------------------------------------------------------------------
// Uninstall
// ---------------------------------------------------------------------------

async function cmdUninstall() {
  const answer = await prompt('This will remove Codekin entirely (service, config, npm package). Continue? [y/N] ')
  if (answer.toLowerCase() !== 'y') {
    console.log('Aborted.')
    return
  }

  // 1. Stop and remove background service
  console.log('\nRemoving background service...')
  try {
    await serviceDispatch('uninstall')
  } catch {
    // Service may not be installed — that's fine
  }

  // 2. Remove config directories
  const configDir = CONFIG_DIR
  const codekinDir = join(homedir(), '.codekin')

  if (existsSync(configDir)) {
    rmSync(configDir, { recursive: true, force: true })
    console.log(`Removed ${configDir}`)
  }
  if (existsSync(codekinDir)) {
    rmSync(codekinDir, { recursive: true, force: true })
    console.log(`Removed ${codekinDir}`)
  }

  // 3. Uninstall npm package
  console.log('\nUninstalling codekin npm package...')
  spawnSync('npm', ['uninstall', '-g', 'codekin'], { stdio: 'inherit' })

  console.log('\nCodekin has been completely removed.')
}

async function cmdUpgrade() {
  // Read current version
  const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf-8'))
  const current = pkg.version

  // Check latest version on npm
  console.log('Checking for updates...')
  let latest
  try {
    latest = execSync('npm view codekin version', { encoding: 'utf-8' }).trim()
  } catch {
    console.error('Failed to check npm registry. Check your network connection.')
    process.exit(1)
  }

  if (latest === current) {
    console.log(`Already on the latest version (v${current}).`)
    return
  }

  console.log(`Current: v${current}`)
  console.log(`Latest:  v${latest}\n`)
  console.log('Upgrading...')

  const result = spawnSync('npm', ['install', '-g', 'codekin'], { stdio: 'inherit' })
  if (result.status !== 0) {
    console.error('\nUpgrade failed. Try running with sudo or check npm permissions.')
    process.exit(1)
  }

  console.log(`\nUpgraded to v${latest}.\n`)

  // Last step, because from a Codekin session the restart ends this command.
  // The newly installed CLI does it, so the service definition and the restart
  // both come from the new version.
  if (!serviceInstalled()) {
    console.log('No background service is installed. Restart Codekin to run the new version.')
  } else if (!serviceRunning()) {
    console.log('The background service is installed but stopped. Start the new version with: codekin service install')
  } else {
    const restart = spawnSync('codekin', ['service', 'install'], { stdio: 'inherit' })
    // A null status means it was killed by a signal: the restart taking this
    // session's processes down, which is not a failure.
    if (restart.status !== null && restart.status !== 0) {
      console.error('\nThe new version is installed, but the service did not restart. Run: codekin service install')
      process.exit(1)
    }
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const args = process.argv.slice(2)
const cmd = args[0]

if (cmd === 'start') {
  cmdStart()
} else if (cmd === 'app-server') {
  // Hidden: the desktop app's launcher entry point (bin/lib/app-server.mjs).
  const { runAppServer } = await import('./lib/app-server.mjs')
  const code = await runAppServer({ argv: args.slice(1) })
  if (code !== null) process.exit(code)
} else if (cmd === 'stop') {
  cmdStop()
} else if (cmd === 'restart') {
  await cmdRestart()
} else if (cmd === 'setup') {
  await cmdSetup({ regenerate: args.includes('--regenerate') })
} else if (cmd === 'config') {
  await cmdSetup()
} else if (cmd === 'token') {
  cmdToken()
} else if (cmd === 'upgrade') {
  await cmdUpgrade()
} else if (cmd === 'uninstall') {
  await cmdUninstall()
} else if (cmd === 'service') {
  const action = args[1]
  if (!['install', 'uninstall', 'status'].includes(action)) {
    console.error('Usage: codekin service <install|uninstall|status>')
    process.exit(1)
  }
  await serviceDispatch(action)
} else if (cmd === 'relay') {
  const action = args[1]
  if (action === 'login') {
    await cmdRelayLogin(args.slice(2))
  } else if (action === 'connect') {
    cmdRelayConnect(args.slice(2))
  } else if (action === 'status') {
    await cmdRelayStatus()
  } else if (action === 'logout') {
    cmdRelayLogout()
  } else if (action === 'devices') {
    await cmdRelayDevices(args.slice(2))
  } else if (action === 'audit') {
    const { runAuditCommand } = await loadDevicesCli()
    process.exit(runAuditCommand(args.slice(2)))
  } else {
    console.error('Usage: codekin relay <login|connect|status|devices|audit|logout>')
    console.error('  login   [--url <relay-url>] [--code <pairing-token>] [--unmanaged]')
    console.error('          (the pairing token may also be passed as CODEKIN_PAIR_TOKEN)')
    console.error('  connect [--foreground]')
    console.error('  devices [list [--json] | trust <token> | approve <code> | reject <requestId> | revoke <keyId> | policy <off|warn|required>]')
    console.error('  audit   [list [--limit N] [--json] | verify [file]]')
    process.exit(1)
  }
} else {
  console.log(`Codekin - Web UI for Claude Code

Usage:
  codekin start                   Run server in foreground
  codekin stop                    Stop the running background service
  codekin restart                 Restart the background service
  codekin setup                   First-time setup wizard
  codekin setup --regenerate      Regenerate auth token
  codekin config                  Update settings
  codekin service install         Install + start background service
  codekin service uninstall       Remove background service
  codekin service status          Show service status
  codekin token                   Print access URL with auth token
  codekin relay login             Pair this machine with hosted Codekin
  codekin relay connect           Run the relay connector (unmanaged pairings)
  codekin relay status            Show pairing, connector + hub status
  codekin relay devices           List or remove devices that can control this machine
  codekin relay audit             Show or verify this machine's log of signed actions
  codekin relay logout            Remove the local pairing credential
  codekin upgrade                 Upgrade to latest version
  codekin uninstall               Remove Codekin entirely
`)
}
