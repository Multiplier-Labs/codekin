/**
 * Hosted relay / control plane server entry point.
 *
 * Serves the control-plane REST API, the /relay/connector WebSocket (paired
 * machines) and the /relay/browser WebSocket (signed-in browsers) on
 * 127.0.0.1:<RELAY_PORT> behind nginx (app.codekin.ai). The hosted frontend
 * is static-served by nginx.
 */

import express from 'express'
import { clientErrorStatus } from './client-errors.js'
import session from 'express-session'
import { createServer, ServerResponse } from 'http'
import { WebSocketServer } from 'ws'
import type { IncomingMessage } from 'http'
import { join } from 'path'
import { loadRelayConfig } from './relay-config.js'
import { openControlPlaneDb, getUserById } from './control-plane-db.js'
import { SqliteSessionStore } from './sqlite-session-store.js'
import { createRelayAuthRouter, currentAuthLevel, toSessionUser } from './relay-auth-routes.js'
import { createMachineRouter } from './machine-routes.js'
import { createPairingRouter } from './pairing-routes.js'
import { createShareRouter } from './share-routes.js'
import { createUserRouter } from './user-routes.js'
import { createWorkspaceRouter } from './workspace-routes.js'
import { createInvitationRouter } from './invitation-routes.js'
import { createMfaRouter } from './mfa-routes.js'
import { FailedAttemptLimiter } from './mfa.js'
import { createDeviceLinkRouter } from './device-link-routes.js'
import { createDeviceKeyRouter } from './device-key-routes.js'
import { createDesktopAuthRouter, DESKTOP_CLAIM_PATH } from './desktop-auth-routes.js'
import { createWebauthnRouter } from './webauthn-routes.js'
import { createAdminStatsRouter, createHealthRouter, EventLoopLagMonitor } from './health-routes.js'
import { createCspReportRouter, CSP_REPORT_PATH } from './csp-report-routes.js'
import { createErrorReporter, reportFromError, MAX_BROWSER_MESSAGE } from './error-reporting.js'
import {
  createTelemetryEventsRouter, createTelemetryRouter,
  MAX_TELEMETRY_EVENTS_BYTES, TELEMETRY_ERRORS_PATH, TELEMETRY_EVENTS_PATH,
} from './telemetry-routes.js'
import { createAnalytics, installAnalytics } from './analytics.js'
import { codekinPackageVersion } from './relay-credential.js'
import { loadEntitlements } from './quotas.js'
import { UsageMeter, pruneUsage } from './usage-meter.js'
import { loadAbusePolicy, throttledWorkspaces } from './abuse-signals.js'
import { createAbuseRouter } from './abuse-routes.js'
import { ConnectorHub } from './connector-hub.js'
import { BrowserHub } from './browser-hub.js'
import { PreviewTunnelHub } from './preview-tunnel-hub.js'
import { PreviewGateway } from './preview-gateway.js'
import { createPreviewGatewayRouter } from './preview-gateway-routes.js'
import { PREVIEW_TUNNEL_PATH, TUNNEL_MAX_FRAME_BYTES } from './preview-tunnel.js'
import { MAX_PROXY_BODY_BYTES } from './relay-protocol.js'
import { pruneAuditEvents } from './audit.js'
import { sweepOrphanMachines } from './pairing.js'
import type { SessionUser } from './relay-auth-routes.js'
import { createMutationOriginGuard } from './origin-guard.js'
import { createMachineWebhookRouter, createWebhookIngressRouter } from './machine-webhook-routes.js'

const config = loadRelayConfig()
// Quota limits (docs/RELAY-HARDENING.md §6): none unless RELAY_QUOTAS_FILE is set.
// A malformed file stops the relay at boot rather than running unlimited.
const entitlements = loadEntitlements(config.quotasFile)
const db = openControlPlaneDb(join(config.dataDir, 'control-plane.db'))
const store = new SqliteSessionStore(db)
const usageMeter = new UsageMeter(db, entitlements)
// Abuse signals (docs/RELAY-HARDENING.md §6): rules from RELAY_ABUSE_POLICY_FILE,
// none without it. Open `throttle` flags slow their workspace until resolved.
const abusePolicy = loadAbusePolicy(config.abusePolicyFile)
const refreshAbuseThrottles = () => { usageMeter.setForcedThrottle(throttledWorkspaces(db)) }
refreshAbuseThrottles()
const hub = new ConnectorHub(db, { meter: usageMeter, abuse: abusePolicy, onAbuseFlags: refreshAbuseThrottles })
const browserHub = new BrowserHub(db, hub, { isSessionAlive: sid => store.isAlive(sid), entitlements, meter: usageMeter })
// Live previews through the relay: connectors dial a separate tunnel for preview bytes.
const previewTunnels = new PreviewTunnelHub(db, hub, { meter: usageMeter })
// …served on `<name>.<RELAY_PREVIEW_DOMAIN>` by a listener of their own (below).
const previewGateway = config.previewDomain
  ? new PreviewGateway({
      db,
      previewDomain: config.previewDomain,
      publicUrl: config.publicUrl,
      sessionSecret: config.sessionSecret,
      openStream: (machineId, name) => previewTunnels.openStream(machineId, name),
      previewRefusal: machineId => hub.previewRefusal(machineId),
      isSessionAlive: sid => store.isAlive(sid),
    })
  : null

const app = express()
const eventLoopLag = new EventLoopLagMonitor()
let shuttingDown = false

// Behind nginx: trust X-Forwarded-* so secure cookies and req.ip work.
app.set('trust proxy', 1)
app.disable('x-powered-by')

// CSP violation reports: unauthenticated (browsers send them without
// credentials), small, and mounted ahead of the 1 MB JSON parser so its own
// 8 KB limit applies. Rate-limited hard: a hostile page can trigger reports.
app.use(CSP_REPORT_PATH, ipRateLimiter(5, 60_000))
app.use(createCspReportRouter())

// Error reporting is off unless a DSN is configured (docs/RELAY-HARDENING.md §2).
const release = codekinPackageVersion()
const errorReporter = createErrorReporter(config.errorDsn, {
  release, environment: config.errorEnvironment, platform: 'node',
})
const browserErrorReporter = createErrorReporter(config.browserErrorDsn ?? config.errorDsn, {
  release, environment: config.errorEnvironment, platform: 'javascript', maxMessage: MAX_BROWSER_MESSAGE,
})
// Best effort: the process may exit before the report is delivered.
process.on('uncaughtExceptionMonitor', (err, origin) => {
  errorReporter?.capture(reportFromError(err, { kind: origin }))
})
// Browser errors from the hosted app: same origin only, small, rate-limited.
app.use(TELEMETRY_ERRORS_PATH, ipRateLimiter(10, 60_000))
app.use(createTelemetryRouter(config.publicUrl, browserErrorReporter))

// Product analytics is off unless RELAY_ANALYTICS_URL and RELAY_ANALYTICS_KEY
// are both set (docs/ANALYTICS.md). Interface events from the hosted app are
// parsed here, ahead of the 1 MB JSON parser, so their own limit applies; the
// route needs the session and is mounted after it.
const analytics = createAnalytics(config, { appVersion: release })
installAnalytics(analytics)
app.use(TELEMETRY_EVENTS_PATH, ipRateLimiter(120, 60_000), express.json({ limit: MAX_TELEMETRY_EVENTS_BYTES }))

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'same-origin')
  // The relay answers with JSON and redirects only: nothing it serves should
  // run, load or be framed if opened directly.
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
  if (config.staging) res.setHeader('X-Robots-Tag', 'noindex, nofollow')
  next()
})

/** Simple per-IP fixed-window rate limiter. */
function ipRateLimiter(limit: number, windowMs: number): express.RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>()
  setInterval(() => {
    const now = Date.now()
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key)
    }
  }, windowMs).unref()
  return (req, res, next) => {
    const now = Date.now()
    const key = req.ip ?? 'unknown'
    const entry = hits.get(key)
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs })
      next()
      return
    }
    entry.count += 1
    if (entry.count > limit) {
      res.status(429).json({ error: 'Too many requests' })
      return
    }
    next()
  }
}

// GitHub webhook receiver: before the JSON parser, which would consume the
// body GitHub's signature covers, and before the session and origin guard,
// which do not apply to it (its callers are GitHub's servers).
const webhookIngress = createWebhookIngressRouter(db, hub)
app.use('/api/hooks', ipRateLimiter(600, 60_000))
app.use(webhookIngress)

app.use(express.json({ limit: '1mb' }))

// Public probes, ahead of the rate limits, session and origin guard.
// `accepting` is read lazily, once `server` exists.
app.use(createHealthRouter(db, {
  accepting: () => !shuttingDown && server.listening,
  eventLoopLagMs: () => eventLoopLag.lagMs,
}))

// Auth endpoints: state generation + GitHub round trips.
app.use('/api/auth', ipRateLimiter(20, 60_000))
// Pairing: start writes rows; complete is polled every ~3s by the CLI.
app.use('/api/machines/pair/start', ipRateLimiter(10, 60_000))
app.use('/api/machines/pair/complete', ipRateLimiter(60, 60_000))
// Authenticated mutations and lookups: generous for people, a ceiling for scripts.
app.use('/api/machines/pair/approve', ipRateLimiter(20, 60_000))
app.use('/api/machines/pair/info', ipRateLimiter(30, 60_000))
app.use('/api/shares', ipRateLimiter(60, 60_000))
app.use('/api/users', ipRateLimiter(60, 60_000))
app.use('/api/me/preferences', ipRateLimiter(60, 60_000))
app.use('/api/workspaces', ipRateLimiter(120, 60_000))
// Unauthenticated invitation lookups: holding a link is the only credential.
app.use('/api/invitations', ipRateLimiter(20, 60_000))
// One ticket per preview load or reload.
app.use('/api/previews', ipRateLimiter(240, 60_000))

// Cookie-authenticated REST mutations must come from the app itself.
// SameSite=Lax alone still admits sibling subdomains of the site.
app.use(createMutationOriginGuard(config.publicUrl, [DESKTOP_CLAIM_PATH]))

// Held in a const so WebSocket upgrades can reuse it to resolve the session.
const sessionMiddleware = session({
  name: 'codekin_relay_sid',
  secret: config.sessionSecret,
  store,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    // Follows the public URL, not NODE_ENV: an https deployment must never
    // issue a cookie a plain-http hop could carry.
    secure: config.publicUrl.startsWith('https:'),
    // 'lax' is required for the OAuth return trip from github.com
    sameSite: 'lax',
    path: '/',
    maxAge: 30 * 24 * 60 * 60 * 1000,
  },
})

app.use(sessionMiddleware)

app.use(createTelemetryEventsRouter(db, config))
app.use(createAbuseRouter(db, config, refreshAbuseThrottles))
app.use(createAdminStatsRouter(db, config, () => ({
  machinesOnline: hub.onlineCount,
  browserClients: browserHub.clientCount,
  channelsOpen: hub.channelCount,
  connectorVersions: hub.connectorVersionCounts(),
})))
app.use(createRelayAuthRouter({
  db,
  config,
  store,
  disconnectUser: (userId, reason) => { browserHub.disconnectUser(userId, reason) },
  disconnectSession: (sessionId, reason) => { browserHub.disconnectSession(sessionId, reason) },
}))
app.use(createMachineRouter(db, hub, config))
app.use(createMachineWebhookRouter(db, config))
app.use(createPairingRouter(db, config, { connectorHub: hub, browserHub }, { entitlements }))
app.use(createShareRouter(db, browserHub, config, entitlements))
app.use(createUserRouter(db, config, browserHub, store))
app.use(createWorkspaceRouter({ db, config, browserHub, connectorHub: hub }))
app.use(createInvitationRouter({ db, config, entitlements }))
app.use(createDeviceLinkRouter(db, config))
app.use(createDeviceKeyRouter(db, config))
app.use(createDesktopAuthRouter({
  db,
  config,
  store,
  disconnectSession: (sessionId, reason) => { browserHub.disconnectSession(sessionId, reason) },
}))
// One failed-attempt budget for typed codes and passkey checks alike.
const mfaLimiter = new FailedAttemptLimiter()
const disconnectUserExcept = (userId: string, reason: string, exceptSessionId?: string) => {
  browserHub.disconnectUser(userId, reason, exceptSessionId)
}
app.use(createMfaRouter({ db, config, store, disconnectUser: disconnectUserExcept, limiter: mfaLimiter }))
app.use(createWebauthnRouter(db, config, { store, disconnectUser: disconnectUserExcept, limiter: mfaLimiter }))
app.use(createPreviewGatewayRouter(db, config, previewGateway))

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' })
})

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Express identifies error handlers by arity
app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // A client's own mistake (malformed JSON, a body over the limit): answer it,
  // and neither log nor report it. Body-parser errors carry the raw body,
  // which must not reach the logs, and anyone could send them at any rate.
  const status = clientErrorStatus(err)
  if (status !== null) {
    if (!res.headersSent) res.status(status).json({ error: status === 413 ? 'Request body too large' : 'Malformed request body' })
    return
  }
  console.error('[relay] Unhandled error:', err)
  // The route pattern, never the path: paths carry ids and tokens.
  const routePath = (req.route as { path?: unknown } | undefined)?.path
  const route = typeof routePath === 'string' ? `${req.baseUrl}${routePath}` : 'unmatched'
  errorReporter?.capture(reportFromError(err, { method: req.method, route }))
  if (!res.headersSent) {
    res.status(500).json({ error: 'Internal server error' })
  }
})

// Audit retention (spec §12): prune daily, and once at boot so a lowered
// retention setting takes effect without waiting a day.
if (config.auditRetentionDays > 0) {
  const prune = () => {
    const removed = pruneAuditEvents(db, config.auditRetentionDays)
    if (removed > 0) console.log(`[relay] Pruned ${removed} audit events older than ${config.auditRetentionDays} days`)
  }
  prune()
  setInterval(prune, 24 * 60 * 60 * 1000).unref()
}

// Usage rows are kept 400 days (docs/RELAY-HARDENING.md §6).
const pruneOldUsage = () => {
  const removed = pruneUsage(db)
  if (removed > 0) console.log(`[relay] Pruned ${removed} usage row(s) past retention`)
}
pruneOldUsage()
setInterval(pruneOldUsage, 24 * 60 * 60 * 1000).unref()

// Install commands that were never run leave a machine row behind. Sweep the
// ones whose pairing expired unclaimed (GET /api/machines also sweeps lazily).
// Machines that have ever held a credential are never touched.
const sweepOrphans = () => {
  const removed = sweepOrphanMachines(db)
  if (removed.length > 0) console.log(`[relay] Swept ${removed.length} unclaimed machine(s) with expired pairing`)
}
sweepOrphans()
setInterval(sweepOrphans, 5 * 60 * 1000).unref()

const server = createServer(app)

// Path-routed WebSocket upgrades (noServer — reject unknown paths).
// maxPayload bounds a single frame; base64 bodies expand by ~4/3.
const wssOptions = { noServer: true, maxPayload: Math.ceil(MAX_PROXY_BODY_BYTES * 1.4) }
const connectorWss = new WebSocketServer(wssOptions)
connectorWss.on('connection', socket => { hub.handleConnection(socket); })

const browserWss = new WebSocketServer(wssOptions)

const previewTunnelWss = new WebSocketServer({ noServer: true, maxPayload: TUNNEL_MAX_FRAME_BYTES })
previewTunnelWss.on('connection', socket => { previewTunnels.handleConnection(socket) })

/**
 * Resolve the express-session user for an upgrade request.
 *
 * WebSocket upgrades are not covered by the same-origin policy but do carry
 * cookies, so the Origin is checked explicitly — otherwise any site could
 * open an authenticated relay socket in a signed-in user's browser.
 *
 * Status comes from the database, not the session snapshot, for the same
 * reason requireActiveUser re-reads it: a socket opened on a stale session
 * would outlive the revocation by as long as the tab stays open.
 */
function authenticateUpgrade(req: IncomingMessage): Promise<{ user: SessionUser; sessionId: string } | null> {
  const origin = req.headers.origin
  if (origin !== config.publicUrl) return Promise.resolve(null)

  return new Promise(resolve => {
    const res = new ServerResponse(req) as unknown as express.Response
    sessionMiddleware(req as express.Request, res, () => {
      const expressReq = req as express.Request
      const user = expressReq.session?.user
      if (!user) {
        resolve(null)
        return
      }
      const current = getUserById(db, user.id)
      // Only a fully signed-in session (second factor done, 2FA enrolled
      // where required) may reach a machine.
      const full = current?.status === 'active' && currentAuthLevel(db, expressReq, current, config) === 'full'
      resolve(current && full ? { user: toSessionUser(current), sessionId: expressReq.sessionID } : null)
    })
  })
}

server.on('upgrade', (req, socket, head) => {
  const path = (req.url ?? '').split('?')[0]
  if (path === '/relay/connector') {
    connectorWss.handleUpgrade(req, socket, head, ws => {
      connectorWss.emit('connection', ws, req)
    })
    return
  }
  if (path === PREVIEW_TUNNEL_PATH) {
    previewTunnelWss.handleUpgrade(req, socket, head, ws => {
      previewTunnelWss.emit('connection', ws, req)
    })
    return
  }
  if (path === '/relay/browser') {
    void authenticateUpgrade(req).then(auth => {
      if (!auth) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
        socket.destroy()
        return
      }
      browserWss.handleUpgrade(req, socket, head, ws => {
        browserHub.handleConnection(ws, auth.user, auth.sessionId)
      })
    })
    return
  }
  socket.destroy()
})

server.listen(config.port, '127.0.0.1', () => {
  console.log(`[relay] Control plane listening on 127.0.0.1:${config.port} (${config.publicUrl})`)
})

// Live previews: `https://<name>.<RELAY_PREVIEW_DOMAIN>`, behind the reverse
// proxy's wildcard server block. Not the control plane's app: no session,
// JSON parser or relay headers; the gateway sets its own.
const previewServer = previewGateway
  ? createServer((req, res) => { previewGateway.handleRequest(req, res) })
  : null
if (previewServer && previewGateway) {
  previewServer.on('upgrade', (req, socket, head) => { previewGateway.handleUpgrade(req, socket, head) })
  previewServer.listen(config.previewPort, '127.0.0.1', () => {
    console.log(`[relay] Preview listener on 127.0.0.1:${config.previewPort} (*.${config.previewDomain})`)
  })
}

function shutdown() {
  console.log('[relay] Shutting down')
  // Report not ready first, so a probe stops sending traffic here.
  shuttingDown = true
  eventLoopLag.stop()
  browserHub.close()
  previewTunnels.close()
  hub.close()
  usageMeter.close()
  webhookIngress.close()
  // Queued analytics events get one second to leave; the fallback below still bounds the exit.
  const analyticsFlushed = analytics?.close() ?? Promise.resolve()
  previewServer?.close()
  previewServer?.closeAllConnections()
  server.close(() => {
    store.close()
    db.close()
    void analyticsFlushed.then(() => process.exit(0))
  })
  // Fallback if connections keep the server open
  setTimeout(() => process.exit(0), 5000).unref()
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
