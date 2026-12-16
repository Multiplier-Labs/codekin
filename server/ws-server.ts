/**
 * Main entry point for the Codekin WebSocket server.
 *
 * Provides:
 * - WebSocket server for real-time browser↔session communication
 * - REST API for session CRUD, health checks, tool approval, and hook endpoints
 * - File upload, repo listing, and clone endpoints (merged from upload-server)
 * - GitHub webhook endpoint for automated CI/CD event handling
 * - Token-based authentication (via AUTH_TOKEN env var or --auth-file)
 *
 * Single-process server on PORT (default 32352), behind nginx reverse proxy at /cc.
 */

// Must stay the first import: takes exclusive ownership of the state
// directories before any module opens state (desktop plan D7).
import { createCanvasRouter } from './canvas-routes.js'
import { sandboxConfig, sandboxFrameSrc, sandboxListening, startSandboxServer } from './canvas-sandbox.js'
import { prepareOpenCodeCanvas, verifyOpenCodeCanvasToken } from './opencode-canvas.js'
import { previewFrameSrc, previewSettings } from './preview-manager.js'
import { configureOpenCodeServerEnv } from './opencode-process.js'
import './data-ownership-boot.js'
import express from 'express'
import { createServer } from 'http'
import { WebSocketServer, WebSocket } from 'ws'
import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { createHash, randomUUID, timingSafeEqual } from 'crypto'
import { verifySessionToken } from './crypto-utils.js'
import { SessionManager } from './session-manager.js'
import type { WsClientMessage, WsServerMessage } from './types.js'
import { handleWsMessage } from './ws-message-handler.js'
import { loadWebhookConfig } from './webhook-config.js'
import { WebhookHandler } from './webhook-handler.js'
import { createWebhookRateLimiter } from './webhook-rate-limiter.js'
import { setPrReviewHold } from './pr-review-automation.js'
import { initWorkflowEngine, getWorkflowEngine, shutdownWorkflowEngine, type WorkflowEvent } from './workflow-engine.js'
import { initRepoActivityIndex, shutdownRepoActivityIndex } from './repo-activity.js'
import { initDeploymentMonitor, shutdownDeploymentMonitor } from './deployment-monitor.js'
import { createDeploymentRouter } from './deployment-routes.js'
import { OrchestratorChildManager } from './orchestrator-children.js'
import { loadDeployments } from './deployment-config.js'
import { buildIncidentTask, incidentBranchName, DIAGNOSE_COOLDOWN_MS, type BreachPayload } from './incident-response.js'
import { buildHostDigest } from './host-probe.js'
import { runDependencyAuditSweep } from './dependency-audit.js'
import { generate404Page, generate500Page } from './error-page.js'
import { loadMdWorkflows } from './workflow-loader.js'
import { createWorkflowRouter, createAutomationService, syncSchedules } from './workflow-routes.js'
import { AutomationChangeLog } from './automation-changes.js'
import { JoeSessionBridge } from './joe-session-bridge.js'
import { MaintenanceStore } from './maintenance-store.js'
import { MaintenanceService } from './maintenance-service.js'
import { LoopStore } from './loop-store.js'
import { LoopEngine } from './loop-engine.js'
import { LoopArtifactStore } from './loop-artifacts.js'
import { createLoopRouter } from './loop-routes.js'
import { RoutineStore } from './routine-store.js'
import { RoutineService, type RoutineEvent } from './routine-service.js'
import { createRoutineRouter, createTimeZoneRouter } from './routine-routes.js'
import { readUserTimeZone } from './user-timezone.js'
import { createRunsRouter } from './runs-routes.js'
import { RunStore } from './run-store.js'
import { TaskStore } from './task-store.js'
import { OrchestratorTaskService } from './orchestrator-tasks.js'
import { sendOrchestratorNotification, notifySessionPrompt } from './orchestrator-notify.js'
import { HARNESSES } from './harness-registry.js'
import { CommitEventHandler } from './commit-event-handler.js'
import { jsonParse } from './json-parse.js'
import { createMessageRateLimiter } from './ws-rate-limit.js'
import { isWsOriginAllowed } from './ws-origin-check.js'
import { broadcastToAuthenticated } from './ws-broadcast.js'
import { checkForUpdates, getUpdateNotification } from './version-check.js'
import { stopOpenCodeServer } from './opencode-process.js'
import { ensureHookConfig, syncCommitHooks } from './commit-event-hooks.js'
import { createAuthRouter, createPingRouter } from './auth-routes.js'
import { serverLifecycle } from './server-lifecycle.js'
import { createSessionRouter } from './session-routes.js'
import { configureReposPath, configureScratchRoot } from './places.js'
import { createWebhookRouter } from './webhook-routes.js'
import { createWebhookSetupRouter } from './webhook-setup-routes.js'
import { createUploadRouter } from './upload-routes.js'
import { TRUSTED_PROXY_HOPS, WS_MAX_PAYLOAD_BYTES, wsClientIp } from './ws-limits.js'
import { createDocsRouter } from './docs-routes.js'
import { EmbeddedConnectorSupervisor, createRelayStatusRouter, embeddedConnectorDisabled } from './relay/embedded-connector.js'
import { RelayPairing } from './relay/pairing-client.js'
import { createRelayPairingRouter } from './relay/pairing-local-routes.js'
import { createRelayDevicesRouter } from './relay/devices-local-routes.js'
import { resolveLocalTarget } from './relay/connector-proxy.js'
import { codekinPackageVersion } from './relay/relay-credential.js'
import { createOrchestratorRouter } from './orchestrator-routes.js'
import { ensureOrchestratorRunning, getOrchestratorProvider, getOrCreateOrchestratorId } from './orchestrator-manager.js'
import { OrchestratorMonitor } from './orchestrator-monitor.js'
import { loadExecutionConfig } from './execution-config.js'
import { ExecutionStore } from './execution-store.js'
import { ExecutionService } from './execution-service.js'
import { ExecutionClients } from './execution-auth.js'
import { CodexRunner } from './execution-codex-runner.js'
import { createExecutionRouter } from './execution-routes.js'
import { getOrchestratorOutbox } from './orchestrator-outbox.js'
import { PORT as CONFIG_PORT, BIND_HOST, AUTH_TOKEN as configAuthToken, CORS_ORIGIN, FRONTEND_DIST, AGENT_DISPLAY_NAME, getAgentDisplayName, setAgentDisplayNameResolver, TRUST_PROXY, AUTO_RESTORE_SESSIONS, ORCHESTRATOR_MONITOR, DATA_DIR, resolveRepoPathInRoot } from './config.js'

// ---------------------------------------------------------------------------
// CLI args (legacy bare-metal compat) and auth setup
// ---------------------------------------------------------------------------
const args = process.argv.slice(2)
let port = CONFIG_PORT
let authToken = configAuthToken

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port' && args[i + 1]) port = parseInt(args[i + 1], 10)
  if (args[i] === '--auth-file' && args[i + 1]) {
    const authFile = args[i + 1]
    if (existsSync(authFile)) {
      authToken = readFileSync(authFile, 'utf-8').trim()
      console.log(`Auth token loaded from ${authFile}`)
    } else {
      console.error(`Auth file not found: ${authFile}`)
      process.exit(1)
    }
  }
}

// Canvas sandbox origin for charts and HTML items (docs/CANVAS-SPEC.md §8).
const canvasSandbox = sandboxConfig(port)
// Live previews of dev servers (docs/CANVAS-SPEC.md §8): one proxy port per open preview.
const canvasPreviews = previewSettings(port, canvasSandbox.port, BIND_HOST)
const canvasFrameSrc = [sandboxFrameSrc(canvasSandbox), previewFrameSrc(canvasPreviews)].filter(Boolean).join(' ')

if (authToken) {
  console.log('Auth token configured')
} else {
  console.error('FATAL: No auth token configured. Set AUTH_TOKEN or AUTH_TOKEN_FILE.')
  process.exit(1)
}

/** Check if a token matches the configured auth token. Fails closed when no token is configured. */
function verifyToken(token: string | undefined): boolean {
  if (!authToken) return false  // No auth configured — fail closed
  if (!token) return false
  // Timing-safe comparison — hash both to fixed length to avoid leaking length info
  const a = createHash('sha256').update(authToken).digest()
  const b = createHash('sha256').update(token).digest()
  return timingSafeEqual(a, b)
}

/**
 * Verify a token that may be either the master auth token or a session-scoped
 * token derived for a specific session. Used by hook endpoints where child
 * processes authenticate with their session-scoped token.
 */
function verifyTokenOrSessionToken(token: string | undefined, sessionId: string | undefined): boolean {
  if (verifyToken(token)) return true
  if (!authToken || !token || !sessionId) return false
  return verifySessionToken(authToken, sessionId, token)
}

/**
 * The user's token or Agent Joe's scoped session token. Joe's MCP tools reach
 * the runs, loops, deployments and workflow APIs with its own token; where a
 * change must be attributed, routers tell the two apart with verifyToken.
 */
function verifyUserOrJoe(token: string | undefined): boolean {
  return verifyTokenOrSessionToken(token, getOrCreateOrchestratorId())
}

/** Extract auth token from Authorization header only. */
function extractToken(req: express.Request): string | undefined {
  const authHeader = req.headers.authorization
  if (authHeader?.startsWith('Bearer ')) {
    return authHeader.slice(7)
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Startup checks — one probe per registered harness (see harness-registry.ts)
// ---------------------------------------------------------------------------
const harnessProbes = new Map(HARNESSES.map((h) => {
  const probe = h.probe()
  if (!probe.available) {
    console.warn(`${h.label} CLI not found — ${h.installHint}`)
  } else {
    console.log(`${h.label} CLI found: ${probe.version}`)
    if (!probe.authenticated) console.warn(`${h.label} CLI found but not authenticated — ${h.installHint}`)
  }
  return [h.id, probe] as const
}))

// Legacy names, consumed by the `connected` frame and /api/health.
const claudeAvailable = harnessProbes.get('claude')?.available ?? false
const claudeVersion = harnessProbes.get('claude')?.version ?? ''
const apiKeySet = harnessProbes.get('claude')?.authenticated ?? false
const codexAvailable = harnessProbes.get('codex')?.available ?? false
const codexAuthenticated = harnessProbes.get('codex')?.authenticated ?? false
const grokAvailable = harnessProbes.get('grok')?.available ?? false
const grokAuthenticated = harnessProbes.get('grok')?.authenticated ?? false
const geminiAvailable = harnessProbes.get('gemini')?.available ?? false
const geminiAuthenticated = harnessProbes.get('gemini')?.authenticated ?? false
const openCodeAvailable = harnessProbes.get('opencode')?.available ?? false

// ---------------------------------------------------------------------------
// Core services
// ---------------------------------------------------------------------------
const sessions = new SessionManager()
sessions._serverPort = port
sessions._authToken = authToken
sessions.previews.configure(canvasPreviews)

// Wire up dynamic agent name resolution from the DB (falls back to env var / default)
setAgentDisplayNameResolver(() =>
  sessions.archive.getSetting('agent_name', '') || AGENT_DISPLAY_NAME
)

// GitHub webhook handler
const webhookConfig = loadWebhookConfig()
const webhookHandler = new WebhookHandler(webhookConfig, sessions)

// Run gh health check asynchronously at startup
if (webhookConfig.enabled) {
  if (!webhookConfig.secret) {
    console.error('[webhook] FATAL: GITHUB_WEBHOOK_ENABLED is set but GITHUB_WEBHOOK_SECRET is missing. Refusing to accept unsigned webhooks.')
    process.exit(1)
  }
  void webhookHandler.checkHealth().then(healthy => {
    if (healthy) {
      console.log('[webhook] Webhook processing enabled')
    }
  })
} else {
  console.log('[webhook] Webhook processing disabled (GITHUB_WEBHOOK_ENABLED != true)')
}

// Commit event handler — instantiated after workflow engine init.
// Wrapped in an object so the router closure captures a live reference.
const commitEventState: { handler: CommitEventHandler | undefined } = { handler: undefined }

// ---------------------------------------------------------------------------
// Express app and REST API
// ---------------------------------------------------------------------------
const app = express()

// Trust X-Forwarded-For headers when behind a reverse proxy so that
// req.ip returns the real client IP for rate limiters and logging. Trust only
// the proxy's own hop: `true` would make req.ip the leftmost, client-supplied
// entry and let any client pick its rate-limit bucket.
if (TRUST_PROXY) {
  app.set('trust proxy', TRUSTED_PROXY_HOPS)
}

// In Docker / standalone mode (FRONTEND_DIST set), the server is reached directly without nginx.
// nginx normally strips the /cc prefix before proxying; we replicate that here so the frontend
// (which hardcodes BASE = '/cc') works against the Node server without modification.
if (FRONTEND_DIST && existsSync(FRONTEND_DIST)) {
  app.use((req, _res, next) => {
    if (req.url.startsWith('/cc/')) req.url = req.url.slice(3)
    else if (req.url === '/cc') req.url = '/'
    next()
  })
}

// The webhook endpoint uses a raw body for HMAC verification — register BEFORE express.json().
// express.raw() must run before any rate limiter so req.body is a Buffer.
const githubRateLimiter = createWebhookRateLimiter()
app.post(
  '/api/webhooks/github',
  express.raw({ type: 'application/json', limit: '5mb' }),
  githubRateLimiter,
  async (req, res) => {
    const rawBody = req.body as Buffer
    if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
      return res.status(400).json({ error: 'Empty or non-JSON body' })
    }

    const result = await webhookHandler.handleWebhook(rawBody, {
      event: req.headers['x-github-event'] as string || '',
      delivery: req.headers['x-github-delivery'] as string || '',
      signature: req.headers['x-hub-signature-256'] as string || '',
    })

    res.status(result.statusCode).json(result.body)
  },
)

// Canvas items agents publish can be up to 1 MiB, past the default 100 kB
// limit, so these routes parse their own bodies — register BEFORE express.json().
// Where the browser loads the Canvas sandbox page: a configured origin, or this host on the sandbox port.
app.get('/api/canvas/sandbox', (req, res) => {
  if (!verifyToken(extractToken(req))) return res.status(401).json({ error: 'Unauthorized' })
  // The port only once Codekin's own sandbox server listens on it: another program may hold it.
  res.json({ origin: canvasSandbox.origin, port: canvasSandbox.dir && sandboxListening() ? canvasSandbox.port : null })
})

// Previews through the relay: which loopback port serves a preview name. Only
// the connector asks, with the machine token (relay/connector-preview.ts);
// the relay's REST proxy never reaches it (not on its allowlist).
app.get('/api/previews/gateway/:name', (req, res) => {
  if (!verifyToken(extractToken(req))) return res.status(401).json({ error: 'Unauthorized' })
  const port = sessions.previews.gatewayPort(req.params.name)
  if (port === null) return res.status(404).json({ error: 'not_open' })
  res.set('Cache-Control', 'no-store').json({ port })
})

configureOpenCodeServerEnv(prepareOpenCodeCanvas({ dataDir: DATA_DIR, port, masterToken: authToken }))
app.use(createCanvasRouter(extractToken, verifyTokenOrSessionToken, () => sessions.canvas, {
  verify: (token) => verifyOpenCodeCanvasToken(authToken, token),
  resolve: (oc) => sessions.findOpenCodeSession(oc),
}, () => sessions.previews))

// Execution API for applications (docs/EXECUTION-API.md). Off unless EXECUTION_ENABLED=1.
// Registered BEFORE express.json() and the per-IP limiter: it parses larger
// bodies itself and rate-limits per client token.
const executionConfig = loadExecutionConfig()
let executionService: ExecutionService | null = null
let executionStore: ExecutionStore | null = null
if (executionConfig.enabled) {
  executionStore = new ExecutionStore()
  executionService = new ExecutionService(executionStore, {
    codex: new CodexRunner({ codexHome: executionConfig.codexHome, warmMaxAgeMs: executionConfig.warmMaxAgeMs }),
  }, executionConfig.limits)
  const executionClients = new ExecutionClients(executionConfig.clientsFile)
  app.use('/api/execution/v1', createExecutionRouter(executionClients, executionService))
  const recovered = executionService.start()
  console.log(`[execution] API enabled: ${executionClients.count} client(s), concurrency ${executionService.limits.concurrency}` +
    (recovered.requeued || recovered.failed ? `; recovered ${recovered.requeued} requeued, ${recovered.failed} failed` : ''))
}

// JSON body parser for all other routes
app.use(express.json())

// ---------------------------------------------------------------------------
// Global per-IP rate limiter for API routes (excludes webhooks — they have
// their own rate limiters registered above).
// ---------------------------------------------------------------------------
const apiRateBuckets = new Map<string, { count: number; resetAt: number }>()
const API_RATE_WINDOW_MS = 60_000
const API_RATE_MAX_REQUESTS = 300
/** Maximum number of tracked IPs in the API rate-limiter map to prevent unbounded memory growth. */
const API_RATE_MAP_MAX_SIZE = 10_000

// Periodic cleanup to prevent unbounded map growth
const apiRateCleanup = setInterval(() => {
  const now = Date.now()
  for (const [ip, entry] of apiRateBuckets) {
    if (now >= entry.resetAt) apiRateBuckets.delete(ip)
  }
}, API_RATE_WINDOW_MS)
if (apiRateCleanup.unref) apiRateCleanup.unref()

app.use('/api/', (req, res, next) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown'
  const now = Date.now()
  const entry = apiRateBuckets.get(ip)
  if (!entry || now >= entry.resetAt) {
    // Reject new IPs if the map has grown too large (DoS protection)
    if (!entry && apiRateBuckets.size >= API_RATE_MAP_MAX_SIZE) {
      return res.status(429).json({ error: 'Too Many Requests', retryAfter: 60 })
    }
    apiRateBuckets.set(ip, { count: 1, resetAt: now + API_RATE_WINDOW_MS })
    return next()
  }
  entry.count++
  if (entry.count > API_RATE_MAX_REQUESTS) {
    return res.status(429).json({ error: 'Too Many Requests', retryAfter: 60 })
  }
  next()
})

// Security headers
app.use((_req, res, next) => {
  res.header('X-Content-Type-Options', 'nosniff')
  res.header('X-Frame-Options', 'DENY')
  res.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  res.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  // connect-src is restricted to same-origin: the frontend always connects to
  // `${location.host}/cc/` (see src/lib/ccApi.ts wsUrl()), and CSP 'self'
  // covers both http(s): and ws(s): schemes at the page origin.
  // Fonts are bundled with the frontend, so no third-party font origins.
  // img-src: transcript images are same-origin or data: (remote ones render as
  // links, see src/lib/remoteImage.ts); GitHub avatars are the only remote
  // images the app shows, matching the hosted CSP in docs/RELAY-HARDENING.md.
  // frame-src: only the Canvas sandbox origin and the preview proxy ports may be framed (default-src 'self' would allow none other).
  res.header('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: https://avatars.githubusercontent.com; font-src 'self'; form-action 'self'; base-uri 'none'${canvasFrameSrc ? `; frame-src ${canvasFrameSrc}` : ''}`)
  if (process.env.NODE_ENV === 'production') {
    res.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  }
  next()
})

// CORS — restrict to configured origin (default: localhost dev server)
app.use((_req, res, next) => {
  res.header('Access-Control-Allow-Origin', CORS_ORIGIN)
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.header('Vary', 'Origin')
  if (_req.method === 'OPTIONS') return res.sendStatus(204)
  next()
})

// --- Serve frontend static files (Docker / standalone mode) ---
if (FRONTEND_DIST && existsSync(FRONTEND_DIST)) {
  app.use(express.static(FRONTEND_DIST))
  console.log(`Serving frontend from ${FRONTEND_DIST}`)
}

// --- REST API routes (delegated to dedicated routers) ---
app.use(createPingRouter(codekinPackageVersion()))
app.use(createAuthRouter(verifyToken, extractToken, sessions, claudeAvailable, claudeVersion, apiKeySet))
// The Settings value for the scratch root wins over SCRATCH_ROOT (see places.ts).
configureScratchRoot(sessions.archive.getSetting('scratch_root', ''))
// Org folders sit under the same repositories root the repo list and cloning use.
configureReposPath(sessions.archive.getSetting('repos_path', ''))
app.use(createSessionRouter(verifyToken, extractToken, sessions, verifyTokenOrSessionToken))
app.use(createWebhookRouter(verifyToken, extractToken, webhookHandler))
app.use(createWebhookSetupRouter(verifyToken, extractToken, () => loadWebhookConfig()))
app.use(createUploadRouter(verifyToken, extractToken, () => sessions.archive.getSetting('repos_path', '')))
app.use(createDocsRouter(verifyToken, extractToken))

// Hosted relay connector, run in-process when this machine holds a managed
// relay credential (written by the installer / `codekin relay login`). The
// target is this very process, so it uses our own port and auth token rather
// than guessing them from env files like the standalone connector must.
const relayConnector = new EmbeddedConnectorSupervisor({
  version: codekinPackageVersion(),
  disabled: embeddedConnectorDisabled(),
  localTarget: () => {
    const target = resolveLocalTarget()
    return {
      ...target,
      origin: process.env.CODEKIN_LOCAL_URL || `http://127.0.0.1:${port}`,
      authToken,
      tokenSource: 'server process',
      browserOrigin: target.browserOrigin || CORS_ORIGIN,
    }
  },
})
app.use(createRelayStatusRouter(verifyToken, extractToken, relayConnector))
app.use(createRelayPairingRouter(verifyToken, extractToken, new RelayPairing()))
app.use(createRelayDevicesRouter(verifyToken, extractToken))

// Workflow router — commitEventHandler is set after engine init, but the
// router closure captures the variable reference so it will resolve correctly.
// One automation service for the Automations UI and Joe's automation tools —
// same config, same revision checks, one audit trail.
const automationService = createAutomationService(sessions, new AutomationChangeLog())
app.use('/api/workflows', createWorkflowRouter(verifyUserOrJoe, extractToken, sessions, commitEventState, {
  automations: automationService,
  isUserRequest: (req) => verifyToken(extractToken(req)),
}))
// Deployment registry + monitor (probes, samples, discovery)
app.use('/api/deployments', createDeploymentRouter(verifyUserOrJoe, extractToken))
// Unified run store — orchestrator children persist here as engine:'agent'
// runs. Children orphaned by the previous process are failed honestly at boot.
const runStore = new RunStore()
const interruptedAgentRuns = runStore.failInterrupted('agent')
if (interruptedAgentRuns.length) {
  console.log(`[run-store] Failed ${interruptedAgentRuns.length} agent run(s) interrupted by restart`)
}
// Set once the workflow engine is up; the loop event listener forwards to it.
const orchestratorMonitorRef: { current: OrchestratorMonitor | null } = { current: null }
// Child manager is created here (not router-internal) so the deployment
// breach handler can spawn diagnostic children through the same instance.
const childManager = new OrchestratorChildManager(sessions, { runStore })
// List the interrupted children again, tell Joe so partial work can be
// salvaged, and keep their sessions from auto-restarting unsupervised.
// Joe's per-repo task list (docs/JOE-TASKS-SPEC.md). Task status follows the
// linked child; human actions reach Joe through the durable outbox.
const taskStore = new TaskStore()
// Joe in repo sessions: @Joe requests, replies and task milestones in the
// originating conversation (docs/JOE-REPO-COLLABORATION-MAINTENANCE-SPEC.md).
let joeBridge: JoeSessionBridge | null = null
const taskService = new OrchestratorTaskService({
  store: taskStore,
  notify: (args) => sendOrchestratorNotification(sessions, { ...args, parentSessionId: getOrCreateOrchestratorId() }),
  isChildActive: (id) => {
    const status = childManager.get(id)?.status
    return status === 'starting' || status === 'running' || status === 'blocked'
  },
  onMilestone: (task, milestone) => joeBridge?.postMilestone(task, milestone),
})
joeBridge = new JoeSessionBridge({
  sessions,
  tasks: taskService,
  notifyJoe: (args) => sendOrchestratorNotification(sessions, { ...args, parentSessionId: getOrCreateOrchestratorId() }),
  ensureJoe: () => {
    const name = getAgentDisplayName()
    if (!getOrchestratorProvider(sessions)) return `Agent ${name} needs an agent before it can help — choose one in Tasks.`
    try {
      ensureOrchestratorRunning(sessions)
      return null
    } catch (err) {
      return `Agent ${name} could not start: ${err instanceof Error ? err.message : String(err)}`
    }
  },
  agentName: getAgentDisplayName,
})
// Explicit repo maintenance: plans link to existing automations; the task
// list and the scheduler both consult it (docs/JOE-REPO-COLLABORATION-MAINTENANCE-SPEC.md).
const maintenanceService = new MaintenanceService({
  store: new MaintenanceStore(),
  automations: automationService,
  tasks: taskStore,
  notifyJoe: (args) => sendOrchestratorNotification(sessions, { ...args, parentSessionId: getOrCreateOrchestratorId() }),
  isChildActive: (id) => {
    const status = childManager.get(id)?.status
    return status === 'starting' || status === 'running' || status === 'blocked'
  },
})
taskService.setGuard(maintenanceService)
automationService.setChangeObserver((id, action) => maintenanceService.affectedBy(id, action))
childManager.onChildUpdate((child) => taskService.syncFromChild(child))
childManager.recoverInterrupted(interruptedAgentRuns)
app.use(createOrchestratorRouter(verifyToken, extractToken, sessions, verifyTokenOrSessionToken, undefined, childManager, runStore, taskService, automationService, joeBridge, maintenanceService))
// Loops 2.0 — durable, event-sourced outcome loops (docs/LOOPS-REWRITE-SPEC.md).
const loopStore = new LoopStore()
const loopArtifacts = new LoopArtifactStore(join(DATA_DIR, 'loop-artifacts'))
const loopEngine = new LoopEngine(sessions, loopStore, loopArtifacts)
// Reconcile runs interrupted by the restart: durable wait states stay waiting,
// in-flight runs resume at a stage boundary in their surviving worktree.
void loopEngine.recoverAll().then(({ resumed, waiting, failed }) => {
  if (resumed.length || waiting.length || failed.length) {
    console.log(`[loops] Recovery: resumed ${resumed.length}, left waiting ${waiting.length}, failed ${failed.length}`)
  }
}).catch((err) => console.error('[loops] Recovery failed:', err))
app.use('/api/loops', createLoopRouter(verifyUserOrJoe, extractToken, loopStore, loopEngine, loopArtifacts))
// Routines: recurring agent tasks outside a repo (docs/ROUTINES-SPEC.md).
// User token only. Dispatch rides the workflow engine's tick (registered below).
const routineService = new RoutineService({
  store: new RoutineStore(),
  sessions,
  getUserTimeZone: () => readUserTimeZone(sessions.archive),
  routinesRoot: join(DATA_DIR, 'routines'),
})
{
  const { failed } = routineService.recover()
  if (failed) console.log(`[routines] Recovery: ${failed} step(s) interrupted by the restart marked failed`)
}
app.use('/api/routines', createRoutineRouter(verifyToken, extractToken, routineService))
app.use(createTimeZoneRouter(verifyToken, extractToken, sessions.archive, () => routineService.rescheduleAll()))
// Unified run read model — all engines' runs in one shape for the Automations feed.
app.use('/api/runs', createRunsRouter(verifyUserOrJoe, extractToken, () => {
  try {
    return getWorkflowEngine()
  } catch {
    return null
  }
}, loopStore, runStore))

// --- SPA fallback: serve index.html for non-API routes (client-side routing) ---
if (FRONTEND_DIST && existsSync(FRONTEND_DIST)) {
  const indexPath = join(FRONTEND_DIST, 'index.html')
  if (existsSync(indexPath)) {
    app.get('/{*splat}', (req, res) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'Not found' })
        return
      }
      res.sendFile(indexPath)
    })
  }
}

// --- Error handling: API 404s and generic error handler ---
// Unmatched API routes → JSON 404
app.use('/api/{*splat}', (_req, res) => {
  res.status(404).json({ error: 'Not found' })
})

// Fallback 404 for non-API routes when SPA fallback is not active
app.use((_req, res) => {
  res.status(404).type('html').send(generate404Page())
})

// Generic error handler — never leak stack traces
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = (err as { status?: number })?.status ?? 500
  if (res.headersSent) return
  if (status === 404) {
    res.status(404).type('html').send(generate404Page())
  } else {
    console.error('Unhandled server error:', err)
    res.status(status).type('html').send(generate500Page())
  }
})

// ---------------------------------------------------------------------------
// WebSocket server
// ---------------------------------------------------------------------------

const server = createServer(app)
// Registered before the WebSocketServer attaches its own 'error' forwarder:
// a failed bind (EADDRINUSE, EACCES) used to surface only as a logged
// uncaughtException, leaving a process that served nothing. Exit instead, so
// a supervisor (systemd, launchd, the desktop app) sees the failure.
server.on('error', (err: NodeJS.ErrnoException) => {
  if (server.listening) {
    console.error('[server] HTTP server error:', err)
    return
  }
  console.error(`[server] Can't listen on ${BIND_HOST}:${port}: ${err.code ?? err.message}`)
  serverLifecycle.emit('listen_error', err)
  process.exit(1)
})
const wss = new WebSocketServer({ server, maxPayload: WS_MAX_PAYLOAD_BYTES })

/** Connections that have completed the `auth` handshake. */
const authenticatedClients = new Set<WebSocket>()

// Wire up global broadcast so session manager can notify all authenticated
// clients (e.g. when a webhook creates a new session that all UIs should show).
// Never wss.clients: that includes sockets still inside the auth window.
sessions._globalBroadcast = (msg) => broadcastToAuthenticated(authenticatedClients, msg)
routineService.on('routine_event', (event: RoutineEvent) => {
  broadcastToAuthenticated(authenticatedClients, {
    type: 'workflow_event',
    engine: 'routine',
    eventType: event.eventType,
    runId: event.runId ?? '',
    kind: event.routineId,
    ...(event.stepId ? { stepKey: event.stepId } : {}),
    ...(event.status ? { status: event.status } : {}),
  })
})

/** Maps each WebSocket connection to its current session ID. */
const clientSessions = new Map<WebSocket, string>()

/** Timeout (ms) for WebSocket clients to send an auth message after connecting. */
const WS_AUTH_TIMEOUT_MS = 5000

/** Per-IP WebSocket connection rate limiter. */
const wsConnections = new Map<string, { count: number; resetAt: number }>()
const WS_RATE_WINDOW_MS = 60_000
const WS_RATE_MAX_CONNECTIONS = 30
/** Maximum number of tracked IPs in the rate-limiter map to prevent unbounded memory growth. */
const WS_RATE_MAP_MAX_SIZE = 10_000

// Periodically purge expired rate-limit entries to prevent unbounded memory growth
const wsRateCleanup = setInterval(() => {
  const now = Date.now()
  for (const [ip, entry] of wsConnections) {
    if (now >= entry.resetAt) wsConnections.delete(ip)
  }
}, WS_RATE_WINDOW_MS)
if (wsRateCleanup.unref) wsRateCleanup.unref()

function checkWsRateLimit(ip: string): boolean {
  const now = Date.now()
  const entry = wsConnections.get(ip)
  if (!entry || now >= entry.resetAt) {
    // Reject new IPs if the map has grown too large (DoS protection)
    if (!entry && wsConnections.size >= WS_RATE_MAP_MAX_SIZE) {
      return false
    }
    wsConnections.set(ip, { count: 1, resetAt: now + WS_RATE_WINDOW_MS })
    return true
  }
  entry.count++
  return entry.count <= WS_RATE_MAX_CONNECTIONS
}

wss.on('connection', (ws: WebSocket, req) => {
  // Validate Origin header to prevent cross-site WebSocket hijacking.
  // Production: require Origin === CORS_ORIGIN (browsers always send it; a
  // missing Origin in prod indicates a non-browser client trying to bypass
  // the check). Dev: accept missing Origin so CLI tools still work.
  const origin = req.headers.origin
  if (!isWsOriginAllowed(origin, CORS_ORIGIN, process.env.NODE_ENV === 'production', req.headers.host)) {
    ws.close(4003, 'Origin not allowed')
    return
  }

  // Rate-limit by IP before any processing
  const ip = wsClientIp(req.headers['x-forwarded-for'], req.socket.remoteAddress, TRUST_PROXY)
  if (!checkWsRateLimit(ip)) {
    ws.close(4029, 'Too many connections')
    return
  }
  let authenticated = false
  const connectionId = randomUUID()

  const send = (msg: WsServerMessage) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg))
    }
  }

  // Close unauthenticated connections after timeout
  const authTimeout = setTimeout(() => {
    if (!authenticated) {
      ws.close(4001, 'Auth timeout')
    }
  }, WS_AUTH_TIMEOUT_MS)

  const handlerCtx = { ws, sessions, clientSessions, send, joe: joeBridge ?? undefined }

  // Per-connection message rate limiting: max 60 messages per second.
  // The counter is incremented for every received frame (including those that
  // fail to parse) so a flood of malformed frames cannot bypass the limit.
  const rateLimiter = createMessageRateLimiter(60, 1000)

  ws.on('message', (raw) => {
    const decision = rateLimiter.observe()
    if (!decision.allowed) {
      if (decision.firstOverflow) {
        send({ type: 'system_message', subtype: 'error', text: 'Rate limit exceeded (60 messages/second). Message dropped.' })
      }
      if (decision.shouldDisconnect) {
        ws.close(4029, 'Message rate limit exceeded')
      }
      return
    }

    let msg: WsClientMessage
    try {
      msg = jsonParse(raw.toString()) as WsClientMessage
    } catch {
      return
    }

    // First message must be auth
    if (!authenticated) {
      if (msg.type !== 'auth' || !verifyToken(msg.token)) {
        clearTimeout(authTimeout)
        ws.close(4001, 'Unauthorized')
        return
      }
      authenticated = true
      authenticatedClients.add(ws)
      clearTimeout(authTimeout)
      send({ type: 'connected', connectionId, claudeAvailable, claudeVersion, apiKeySet, codexAvailable, codexAuthenticated, openCodeAvailable, grokAvailable, grokAuthenticated, geminiAvailable, geminiAuthenticated })

      // Notify client if a newer version is available
      void getUpdateNotification().then(text => {
        if (text) send({ type: 'system_message', subtype: 'notification', text })
      })
      return
    }

    handleWsMessage(msg, handlerCtx)
  })

  ws.on('close', () => {
    const sessionId = clientSessions.get(ws)
    if (sessionId) {
      sessions.leave(sessionId, ws)
    }
    clientSessions.delete(ws)
    authenticatedClients.delete(ws)
  })

  ws.on('error', (err) => {
    console.error('[ws error]', err.message)
  })
})

// Heartbeat pings to detect dead connections (30s interval)
const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.ping()
    }
  })
}, 30000)

wss.on('close', () => clearInterval(heartbeat))

// ---------------------------------------------------------------------------
// Start server and handle graceful shutdown
// ---------------------------------------------------------------------------

server.listen(port, BIND_HOST, () => {
  console.log(`Codekin WebSocket server listening on ${BIND_HOST}:${port}`)
  startSandboxServer(canvasSandbox, BIND_HOST)
  serverLifecycle.emit('listening', { host: BIND_HOST, port })

  // Start after listening, so the connector's first proxied call lands.
  relayConnector.start()

  // Check for newer version on npm (non-blocking)
  void checkForUpdates()

  // Auto-restart sessions that were active before the server went down,
  // and start the always-on orchestrator session. Both are opt-in: every
  // boot-time Claude process consumes the user's subscription quota even
  // when no human is connected. Quiet mode (the default) waits for an
  // explicit user action before spawning anything.
  if (AUTO_RESTORE_SESSIONS) {
    sessions.restoreActiveSessions()
    try {
      if (getOrchestratorProvider(sessions)) ensureOrchestratorRunning(sessions)
    } catch (err) {
      console.error('[orchestrator] Failed to start on boot:', err)
    }
  } else {
    console.log('[boot] Quiet mode: skipping session auto-restore and orchestrator auto-start.')
    console.log('[boot]   Set CODEKIN_AUTO_RESTORE_SESSIONS=true to re-enable.')
  }

  // Prompt listener: tell the orchestrator a session is waiting on an
  // approval or answer, so it can respond via pending_prompts. Same
  // idle-gated path as every other Joe notification.
  sessions.onSessionPrompt((sessionId, promptType, toolName, requestId) => {
    notifySessionPrompt(sessions, {
      isManagedChild: (id) => Boolean(childManager.get(id)),
      isLoopSession: (id) => loopEngine.reportsPromptsFor(id),
    }, { sessionId, promptType, toolName, requestId })
  })

  // Initialize workflow engine
  try {
    const engine = initWorkflowEngine()
    loadMdWorkflows(engine, sessions)
    engine.resumeInterrupted().catch(err => {
      console.error('[workflow] Failed to resume interrupted runs:', err)
    })

    // Maintenance: paused/off plans hold the automations adopted into them,
    // and every finished run of a linked automation is observed once.
    engine.setDispatchGate((schedule) => maintenanceService.dispatchHold(schedule.id))
    setPrReviewHold((automationId) => maintenanceService.dispatchHold(automationId))
    engine.on('workflow_event', (event: WorkflowEvent) => {
      if (event.eventType !== 'run_succeeded' && event.eventType !== 'run_failed' && event.eventType !== 'run_skipped') return
      try {
        const run = engine.getRun(event.runId)
        if (run) maintenanceService.observeRun(run)
      } catch (err) {
        console.error('[maintenance] Failed to observe run:', err)
      }
    })

    // Broadcast workflow events to all authenticated WebSocket clients
    engine.on('workflow_event', (event: WorkflowEvent) => {
      const msg: WsServerMessage = {
        type: 'workflow_event',
        eventType: event.eventType,
        runId: event.runId,
        kind: event.kind,
        stepKey: event.stepKey,
        status: event.status,
      }
      broadcastToAuthenticated(authenticatedClients, msg)
    })

    // Broadcast loop events on the same channel, tagged with engine:'loop' so
    // clients can tell the engines apart. The WS message is a ping — the
    // append-only event log behind GET /api/loops/runs/:id/events is the
    // source of truth a client reconciles against (resume with ?after=seq).
    // The orchestrator monitor rides the same listener so the supervisor
    // hears interventions, blocked sessions, and failures.
    loopStore.setEventListener((event) => {
      orchestratorMonitorRef.current?.handleLoopEvent(event)
      const run = loopStore.getRun(event.runId)
      const msg: WsServerMessage = {
        type: 'workflow_event',
        engine: 'loop',
        eventType: event.type,
        runId: event.runId,
        kind: run?.recipeId ?? '',
        status: run?.state,
      }
      broadcastToAuthenticated(authenticatedClients, msg)
    })

    // Task list changes on the same channel, so open task views refresh.
    taskStore.setEventListener((event) => {
      const msg: WsServerMessage = {
        type: 'workflow_event',
        engine: 'agent',
        eventType: 'task_updated',
        runId: event.taskId,
        kind: 'task',
        status: event.status,
      }
      broadcastToAuthenticated(authenticatedClients, msg)
    })

    // Agent (orchestrator-child) run events on the same channel.
    runStore.setEventListener((event) => {
      const msg: WsServerMessage = {
        type: 'workflow_event',
        engine: event.engine,
        eventType: event.eventType,
        runId: event.runId,
        kind: event.kind,
        status: event.status,
      }
      broadcastToAuthenticated(authenticatedClients, msg)
    })

    // Repo activity index: aggregates commits, session activity, and hook/webhook
    // events per repo; the dispatch gate consults it (dormant hold / cooling throttle).
    const activityIndex = initRepoActivityIndex({
      sessionActivity: (repoPath) => {
        let latest: string | null = null
        for (const s of sessions.list()) {
          const belongs = s.groupDir === repoPath || s.workingDir === repoPath || s.workingDir.startsWith(`${repoPath}/`)
          if (belongs && s.lastActivity && (!latest || s.lastActivity > latest)) latest = s.lastActivity
        }
        return latest
      },
    })
    engine.setActivityResolver((repoPath) => activityIndex.getFresh(repoPath))

    // Sync cron schedules with config and start scheduler
    syncSchedules(sessions)
    engine.startCronScheduler()

    // Initialize commit event handler and sync git hooks
    commitEventState.handler = new CommitEventHandler()

    // Consume commit-event signals from the durable queue. Rejection (handler
    // not ready) leaves the signal leased; the engine redelivers after lease
    // expiry — the handler's own filter chain and dedup make this idempotent.
    engine.registerSignalHandler('commit-event', async (payload) => {
      const handler = commitEventState.handler
      if (!handler) throw new Error('Commit event handler not available')
      await handler.handle(payload as unknown as import('./commit-event-handler.js').CommitEvent)
    })

    // Accepted PR webhook events ride the same durable queue: the webhook
    // handler enqueues after its filter chain, and the spawn happens here —
    // redelivery-safe via the pre-allocated session id.
    webhookHandler.setSignalPublisher((input) => { engine.enqueueSignal(input) })
    engine.registerSignalHandler('pr-review', (payload) => webhookHandler.processQueuedPrReview(payload))
    if (authToken) {
      const serverUrl = `http://localhost:${port}`
      ensureHookConfig(authToken, serverUrl)
      syncCommitHooks()
    }

    // Wire up the orchestrator proactive monitor. The 15-min poll is opt-in
    // because it pokes the orchestrator Claude session on a timer — the
    // dominant source of idle-install token consumption. Workflow events
    // are still delivered when the monitor is running.
    const monitor = new OrchestratorMonitor(sessions)
    monitor.setEngine(engine)

    // Deployment monitor: deterministic probes sampled on the engine tick;
    // breaches/recoveries flow through the durable signal queue into Joe's
    // notification stream. No LLM in the probe path.
    const deploymentMonitor = initDeploymentMonitor({
      publish: (input) => { engine.enqueueSignal(input) },
    })
    deploymentMonitor.pruneSamples()
    engine.registerTickTask('deployment-probes', 5 * 60_000, () => deploymentMonitor.sampleAll())
    // Routines: fire due schedules and due follow-up steps on every tick.
    engine.registerTickTask('routines', 60_000, () => routineService.tick())

    // Weekly host digest: checked hourly on the tick, sent when a week has
    // passed since the last one. The timestamp persists in archive settings so
    // a restart doesn't re-send (tick-task state is in-memory).
    const HOST_DIGEST_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000
    engine.registerTickTask('host-digest', 60 * 60_000, () => {
      const last = sessions.archive.getSetting('host_digest_last_at', '')
      if (last && Date.now() - new Date(last).getTime() < HOST_DIGEST_INTERVAL_MS) return

      const samples = deploymentMonitor.latestSamples()
      const hostSample = samples.find(s => s.probeType === 'host')
      if (!hostSample) return // no host probe configured — nothing to digest

      sessions.archive.setSetting('host_digest_last_at', new Date().toISOString())
      monitor.notify('info', 'Weekly host digest', buildHostDigest(hostSample, samples))
    })

    // Auto-diagnosis cooldown per probe — a flapping probe must not spawn a
    // child on every breach transition.
    const lastDiagnoseAt = new Map<string, number>()

    /**
     * When the breached deployment opted into autoDiagnose (and links a repo),
     * spawn a diagnostic child with the breach evidence. Failures here must
     * never reject the signal — the alert notification already went out, and a
     * redelivery would duplicate it.
     */
    async function maybeAutoDiagnose(payload: BreachPayload): Promise<void> {
      try {
        const deployment = loadDeployments().deployments.find(d => d.id === payload.deploymentId)
        if (!deployment?.autoDiagnose || !deployment.repoPath) return

        const now = Date.now()
        const last = lastDiagnoseAt.get(payload.probeKey) ?? 0
        if (now - last < DIAGNOSE_COOLDOWN_MS) return
        lastDiagnoseAt.set(payload.probeKey, now)

        const samples = deploymentMonitor.listSamples({ probeKey: payload.probeKey, limit: 12 })
        const incidentTask = buildIncidentTask(payload, samples, new Date(now))
        const [task] = taskService.create([{
          repo: resolveRepoPathInRoot(deployment.repoPath) ?? deployment.repoPath,
          title: `Diagnose ${payload.probeKey} breach on ${deployment.name}`,
          detail: incidentTask,
          acceptance: 'An incident report in .codekin/reports/incidents/ and a PR with it.',
          priority: 'high',
          source: 'incident',
          sourceRef: payload.probeKey,
          createdBy: 'system',
        }])
        const child = await childManager.spawn({
          repo: deployment.repoPath,
          taskId: task.id,
          task: incidentTask,
          branchName: incidentBranchName(deployment.id, new Date(now)),
          completionPolicy: 'pr',
          useWorktree: true,
          parentSessionId: getOrCreateOrchestratorId(),
        })
        monitor.notify(
          'info',
          `Diagnosing ${deployment.name} automatically`,
          `Spawned diagnostic child ${child.id} into ${deployment.repoPath} for ${payload.probeKey}. It will write an incident report and open a PR; you'll be notified when it finishes.`,
        )
      } catch (err) {
        monitor.notify(
          'action',
          `Auto-diagnosis failed to start: ${payload.deploymentName}`,
          `Could not spawn a diagnostic child for ${payload.probeKey}: ${err instanceof Error ? err.message : String(err)}. Investigate the breach manually.`,
        )
      }
    }

    engine.registerSignalHandler('probe-breach', async (payload) => {
      const breaches = Array.isArray(payload.breaches) ? payload.breaches.join('; ') : 'unknown breach'
      monitor.notify(
        'alert',
        `Probe breach: ${String(payload.deploymentName)}`,
        `${String(payload.probeKey)} — ${breaches}. Metrics: ${JSON.stringify(payload.metrics)}. Investigate if unexpected.`,
      )
      await maybeAutoDiagnose(payload as unknown as BreachPayload)
    })
    engine.registerSignalHandler('probe-recovered', async (payload) => {
      monitor.notify(
        'info',
        `Probe recovered: ${String(payload.deploymentName)}`,
        `${String(payload.probeKey)} is healthy again.`,
      )
    })
    engine.registerSignalHandler('probe-event', async (payload) => {
      monitor.notify(
        'action',
        `Deployment event: ${String(payload.deploymentName)}`,
        `${String(payload.probeKey)} — ${String(payload.event)}. Worth a look if no deploy explains it.`,
      )
    })

    // Dependency audits: activity-triggered (manifests changed since the last
    // audited commit), swept every 6h on the tick. High/critical exposure
    // reaches Joe; remediation stays operator/child-run.
    engine.registerTickTask('dependency-audit', 6 * 60 * 60_000, () =>
      runDependencyAuditSweep({ publish: (input) => { engine.enqueueSignal(input) } }))
    engine.registerSignalHandler('dependency-audit', async (payload) => {
      const counts = payload.counts as { critical?: number; high?: number } | undefined
      const critical = counts?.critical ?? 0
      const high = counts?.high ?? 0
      monitor.notify(
        critical > 0 ? 'alert' : 'action',
        `Dependency vulnerabilities: ${String(payload.repoName)}`,
        `npm audit after a dependency change found ${critical} critical / ${high} high (prod deps). Triage: spawn a child to run 'npm audit' in ${String(payload.repoPath)}, review the advisories, and apply safe upgrades via PR.`,
      )
    })
    if (ORCHESTRATOR_MONITOR) {
      monitor.start()
    } else {
      console.log('[boot] Quiet mode: orchestrator proactive monitor disabled (15-min poll).')
      console.log('[boot]   Set CODEKIN_ORCHESTRATOR_MONITOR=true to re-enable.')
    }
    orchestratorMonitorRef.current = monitor

    // Replay notifications queued while the orchestrator was down. The
    // flusher only delivers when the orchestrator session is alive and the
    // rate-limit circuit breaker is closed, so it is safe to run always.
    // Engine-driven: rides the dispatch tick instead of its own interval.
    getOrchestratorOutbox().startFlusher(sessions, undefined, engine)

    console.log('[workflow] Workflow engine ready')
  } catch (err) {
    console.error('[workflow] Failed to initialize workflow engine:', err)
    console.warn('[workflow] Server will continue without workflow support')
  }
})

// Graceful shutdown — wait for Claude processes to release session locks
async function gracefulShutdown(signal: string): Promise<void> {
  console.log(`${signal} received, shutting down...`)
  relayConnector.stop()
  routineService.shutdown()
  shutdownWorkflowEngine()
  shutdownRepoActivityIndex()
  shutdownDeploymentMonitor()
  loopStore.close()
  await executionService?.stop()
  executionStore?.close()
  commitEventState.handler?.shutdown()
  webhookHandler.shutdown()
  await sessions.shutdown()
  stopOpenCodeServer()
  wss.close()
  server.close()
  process.exit(0)
}

process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM') })
process.on('SIGINT', () => { void gracefulShutdown('SIGINT') })

process.on('uncaughtException', (err) => {
  console.error(`[fatal] Uncaught exception at ${new Date().toISOString()}:`, err)
  console.error('[fatal] Stack:', err.stack)
})

process.on('unhandledRejection', (reason) => {
  console.error(`[fatal] Unhandled rejection at ${new Date().toISOString()}:`, reason)
  if (reason instanceof Error) console.error('[fatal] Stack:', reason.stack)
})

process.on('exit', (code) => {
  console.log(`[server] Process exiting with code=${code} at ${new Date().toISOString()}`)
})
