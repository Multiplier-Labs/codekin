/**
 * Connector-side REST proxy: turns a relay `request` envelope into a call
 * against the local Codekin server on 127.0.0.1, injecting the local bearer
 * token so the machine credential — not the browser — is what authorizes
 * access to the local API.
 *
 * Everything not on the allowlist is refused here, on the machine. The relay
 * is not trusted to scope requests (spec §5.2): even a fully compromised hub
 * can only reach the paths below.
 */

import { readFileSync, existsSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import {
  MAX_PROXY_BODY_BYTES,
  RELAY_ERROR,
  WEBHOOK_FORWARDED_HEADERS,
  WEBHOOK_LOCAL_PATH,
} from './relay-protocol.js'
import type { ProxyRequest, ProxyResponse, RelayError } from './relay-protocol.js'
import { canonicalizePath, checkRestPolicy, filterSessionList, needsSessionListFilter } from './connector-policy.js'
import type { ChannelPolicy } from './connector-policy.js'
import type { GrantMap } from './shares.js'

/**
 * Paths the hosted UI may read, matched as prefixes against the path (query
 * string excluded).
 */
export const ALLOWED_GET_PREFIXES = [
  '/auth-verify',
  '/api/health',
  '/api/sessions',
  '/api/repos',
  '/api/claude/models',
  '/api/codex/models',
  '/api/grok/models',
  '/api/gemini/models',
  '/api/opencode/models',
  '/api/opencode/commands',
  '/api/settings',
  '/api/approvals',
  '/api/docs',
  '/api/browse-dirs',
  '/api/orchestrator',
  // The Automations views (workflows, loops, and the unified run read model)
  // are owner-only surfaces that are otherwise unreachable over the relay —
  // without these the hosted UI renders the page and then fails every fetch.
  '/api/workflows',
  '/api/loops',
  '/api/runs',
  // Routines (recurring agent tasks outside a repo): list, runs, revisions.
  '/api/routines',
  // Same for the Deployments tab: listing the registry, reading probe samples
  // and discovering what the machine runs all happen over REST.
  '/api/deployments',
  // Settings → Webhooks: receiver status, recent events, and the per-repo PR
  // review health check. Named exactly: the receiver itself
  // (/api/webhooks/github) is reached only by forwarded deliveries.
  '/api/webhooks/config',
  '/api/webhooks/events',
  '/api/integrations/github/pr-review/health',
] as const

/**
 * Paths the hosted UI may change. Kept separate from the read list so that
 * widening reads never silently widens writes — running a session needs
 * these, browsing does not.
 */
export const ALLOWED_MUTATION_PREFIXES = [
  '/auth-verify',
  '/api/sessions',
  '/api/settings',
  '/api/approvals',
  '/api/upload',
  '/api/orchestrator',
  // Starting a session on a repo the machine has not cloned yet needs this;
  // without it the hosted UI can list remote repos but never open one. Writes
  // only inside the machine's repos root, and grantees never reach it (see
  // GRANTEE_ROUTES in connector-policy.ts).
  '/api/clone',
  // Starting a session in a fresh scratch folder (an empty directory under the
  // machine's scratch root). Owner-only: grantees reach only the routes
  // listed in connector-policy's GRANTEE_ROUTES.
  '/api/scratch',
  // Starting an org session: creates the owner folder under the machine's
  // repos root on first use. Owner-only, like /api/scratch.
  '/api/orgs',
  // Triggering, cancelling and configuring automations. `/api/runs` stays out:
  // it is a read model, so widening it here would grant nothing.
  '/api/workflows',
  '/api/loops',
  // Creating, editing, triggering and cancelling routines. Owner-only.
  '/api/routines',
  // Adding, editing and removing monitored deployments. Owner-only like the
  // rest of this list — grantees never reach it (see GRANTEE_ROUTES).
  '/api/deployments',
  // Settings → Webhooks: the PR review setup wizard (create or update the
  // repository webhook on GitHub with the machine's gh login) and its test
  // ping. Owner-only, like everything here.
  '/api/integrations/github/pr-review',
] as const

/** Methods that may be proxied at all. */
const READ_METHODS = new Set(['GET', 'HEAD'])
const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** Response headers worth forwarding; the rest are connector-local noise. */
const FORWARDED_RESPONSE_HEADERS = ['content-type', 'content-length', 'cache-control', 'etag']

export interface ProxyDecision {
  allowed: boolean
  error?: RelayError
}

/**
 * Decide whether a proxied request may proceed to the local server.
 *
 * Two independent gates: the machine's own path allowlist (what may be
 * proxied at all), and the caller's permissions (what this particular user
 * may do). Both are checked here, on the machine.
 */
export function checkProxyRequest(req: ProxyRequest): ProxyDecision {
  const principal = req.principal
  if (!principal) {
    return { allowed: false, error: { code: RELAY_ERROR.forbidden, message: 'Request carried no principal' } }
  }
  // One canonical form is authorized and executed; anything that could be
  // read as a second route (encoded dot segments, backslashes, `//host`) is
  // refused before either gate matches it.
  const canonical = canonicalizePath(req.path)
  if (!canonical) {
    return { allowed: false, error: { code: RELAY_ERROR.badRequest, message: 'Malformed path' } }
  }
  // A forwarded GitHub delivery reaches the local webhook receiver and
  // nothing else. Its authority is GitHub's HMAC signature, which the local
  // server checks and the relay cannot forge, so it never gains owner or
  // grantee standing here.
  if (principal.role === 'webhook') {
    const exact = (req.method || '').toUpperCase() === 'POST' && canonical.pathname === WEBHOOK_LOCAL_PATH && canonical.search === ''
    return exact
      ? { allowed: true }
      : { allowed: false, error: { code: RELAY_ERROR.notPermitted, message: 'Webhook deliveries may only reach the webhook receiver' } }
  }
  const permitted = checkRestPolicy(
    { role: principal.role === 'owner' ? 'owner' : 'grantee', grants: principal.grants as GrantMap },
    req.method || '',
    req.path,
  )
  if (!permitted.allowed) {
    return { allowed: false, error: { code: RELAY_ERROR.notPermitted, message: permitted.reason ?? 'Not permitted' } }
  }

  const method = (req.method || '').toUpperCase()
  const isRead = READ_METHODS.has(method)
  if (!isRead && !MUTATION_METHODS.has(method)) {
    return {
      allowed: false,
      error: { code: RELAY_ERROR.pathNotAllowed, message: `Method ${method || '(none)'} is not proxied` },
    }
  }

  const { pathname } = canonical
  const prefixes: readonly string[] = isRead ? ALLOWED_GET_PREFIXES : ALLOWED_MUTATION_PREFIXES
  const allowed = prefixes.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`))
  if (!allowed) {
    return {
      allowed: false,
      error: { code: RELAY_ERROR.pathNotAllowed, message: `${method} ${pathname} is not proxied` },
    }
  }

  return { allowed: true }
}

export interface LocalServerTarget {
  /** Origin of the local Codekin server, e.g. http://127.0.0.1:32352 */
  origin: string
  /** Bearer token for the local server, when one is configured. */
  authToken: string
  /**
   * Origin header to present on the local WebSocket. A production local
   * server only accepts `Origin === CORS_ORIGIN` (cross-site hijacking
   * defense); the connector is not a browser, so it has to be told which
   * origin to claim. Left undefined in dev, where a missing Origin is fine.
   */
  browserOrigin?: string
  /** Where the token came from, for diagnostics. Undefined when none was found. */
  tokenSource?: string
}

const DEFAULT_LOCAL_PORT = 32352

/**
 * Env files a Codekin install may keep its server configuration in. The
 * connector runs in a user's shell, which does not inherit the environment
 * the server was started with (pm2, systemd), so the same files the server
 * is configured from are consulted here.
 */
const ENV_FILE_CANDIDATES = [
  join(homedir(), '.codekin', 'env'),
  join(homedir(), '.config', 'codekin', 'env'),
]

/** Keys worth taking from an env file; anything else is the server's business. */
const ENV_FILE_KEYS = [
  'AUTH_TOKEN',
  'AUTH_TOKEN_FILE',
  'PORT',
  'CORS_ORIGIN',
  // The connector-specific overrides belong here too: putting them in an env
  // file is the whole point of not passing them on every invocation.
  'RELAY_LOCAL_ORIGIN',
  'CODEKIN_LOCAL_URL',
]

/**
 * Read `KEY=VALUE` and `export KEY=VALUE` lines, ignoring comments. Values
 * may be quoted, as they commonly are in shell env files.
 */
export function parseShellEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of content.split('\n')) {
    const trimmed = line.trim().replace(/^export\s+/, '')
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq < 1) continue
    const key = trimmed.slice(0, eq).trim()
    let value = trimmed.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

/** Merge the env files' contribution, with process.env always winning. */
function withEnvFiles(env: NodeJS.ProcessEnv, files = ENV_FILE_CANDIDATES): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...env }
  for (const file of files) {
    if (!existsSync(file)) continue
    let parsed: Record<string, string>
    try {
      parsed = parseShellEnvFile(readFileSync(file, 'utf-8'))
    } catch {
      continue
    }
    for (const key of ENV_FILE_KEYS) {
      if (!merged[key] && parsed[key]) merged[key] = parsed[key]
    }
  }
  return merged
}

/**
 * Locate the local Codekin server and its auth token, using the same
 * sources as `codekin start`: env first, then ~/.config/codekin/token.
 *
 * `RELAY_LOCAL_ORIGIN` overrides the Origin presented on the local
 * WebSocket; otherwise the server's own `CORS_ORIGIN` is used when the
 * connector shares its environment.
 */
export function resolveLocalTarget(
  processEnv: NodeJS.ProcessEnv = process.env,
  envFiles = ENV_FILE_CANDIDATES,
): LocalServerTarget {
  const env = withEnvFiles(processEnv, envFiles)

  const port = parseInt(env.PORT || String(DEFAULT_LOCAL_PORT), 10)
  const origin = env.CODEKIN_LOCAL_URL || `http://127.0.0.1:${port}`
  // Process environment wins over env files as a whole, not key by key: an
  // explicitly exported CORS_ORIGIN must not be silently overridden by a
  // RELAY_LOCAL_ORIGIN that happens to sit in a file.
  const browserOrigin =
    processEnv.RELAY_LOCAL_ORIGIN ||
    processEnv.CORS_ORIGIN ||
    env.RELAY_LOCAL_ORIGIN ||
    env.CORS_ORIGIN ||
    undefined

  let authToken = env.AUTH_TOKEN ?? ''
  let tokenSource = authToken ? 'AUTH_TOKEN' : ''
  if (!authToken) {
    // The default is where `codekin setup` writes a token, but an install
    // configured before that existed points AUTH_TOKEN_FILE elsewhere.
    const tokenFile = env.AUTH_TOKEN_FILE || join(homedir(), '.config', 'codekin', 'token')
    if (existsSync(tokenFile)) {
      try {
        authToken = readFileSync(tokenFile, 'utf-8').trim()
        tokenSource = tokenFile
      } catch {
        // Unreadable token file: proceed unauthenticated and let the local
        // server answer 401 rather than failing the whole connector.
      }
    }
  }

  return { origin, authToken, browserOrigin, tokenSource: tokenSource || undefined }
}

/**
 * The GitHub delivery headers worth passing on, by allowlist: the event name,
 * the delivery id, and the signature the local server verifies. Anything else
 * the relay put in the frame is dropped.
 */
export function webhookHeaders(raw: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const name of WEBHOOK_FORWARDED_HEADERS) {
    const value = (raw as Record<string, unknown>)[name]
    if (typeof value === 'string' && value.length > 0 && value.length <= 256 && /^[\x21-\x7e]+$/.test(value)) {
      out[name] = value
    }
  }
  return out
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

export interface ProxyExecutionOptions {
  target: LocalServerTarget
  fetchImpl?: FetchLike
  timeoutMs?: number
}

/** Result of a proxy attempt: either a response to relay back, or an error. */
export type ProxyOutcome = { response: ProxyResponse } | { error: RelayError }

/**
 * Execute an allowlisted request against the local server and package the
 * result for the relay. Local failures become relay errors rather than
 * synthetic HTTP statuses, so the browser can tell "your machine is
 * unreachable" from "your machine said 502".
 */
export async function executeProxyRequest(
  req: ProxyRequest,
  opts: ProxyExecutionOptions,
): Promise<ProxyOutcome> {
  const decision = checkProxyRequest(req)
  if (!decision.allowed) return { error: decision.error! }
  // Authorized above in exactly this form; the fetch below runs it verbatim.
  const canonical = canonicalizePath(req.path)
  if (!canonical) return { error: { code: RELAY_ERROR.badRequest, message: 'Malformed path' } }

  // Only a verified-owner principal gets the owner's unfiltered view; any
  // other role is held to grantee filtering.
  const policy: ChannelPolicy = {
    role: req.principal?.role === 'owner' ? 'owner' : 'grantee',
    grants: (req.principal?.grants ?? {}) as GrantMap,
  }

  const fetchImpl = opts.fetchImpl ?? fetch
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (opts.target.authToken) {
    headers.Authorization = `Bearer ${opts.target.authToken}`
  }
  if (req.contentType) {
    headers['Content-Type'] = req.contentType
  }
  if (req.principal?.role === 'webhook') {
    Object.assign(headers, webhookHeaders(req.headers))
  }

  let body: Buffer | undefined
  if (req.body) {
    body = Buffer.from(req.body, 'base64')
    if (body.byteLength > MAX_PROXY_BODY_BYTES) {
      return {
        error: {
          code: RELAY_ERROR.bodyTooLarge,
          message: `Request of ${body.byteLength} bytes exceeds the relay limit`,
        },
      }
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, opts.timeoutMs ?? 20_000)

  try {
    const res = await fetchImpl(`${opts.target.origin}${canonical.pathname}${canonical.search}`, {
      method: req.method.toUpperCase(),
      // A redirect would be a request to a URL nobody authorized.
      redirect: 'manual',
      headers,
      body: body as unknown as BodyInit | undefined,
      signal: controller.signal,
    })

    const buffer = Buffer.from(await res.arrayBuffer())
    if (buffer.byteLength > MAX_PROXY_BODY_BYTES) {
      return {
        error: {
          code: RELAY_ERROR.bodyTooLarge,
          message: `Response of ${buffer.byteLength} bytes exceeds the relay limit`,
        },
      }
    }

    const responseHeaders: Record<string, string> = {}
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = res.headers.get(name)
      if (value !== null) responseHeaders[name] = value
    }

    // The connector authenticates with the machine's own token, so a 401 is
    // never the browser user's fault — it means this connector is holding the
    // wrong token. Saying so beats relaying "Unauthorized" to a UI that reads
    // it as "machine unreachable".
    if (res.status === 401) {
      return {
        error: {
          code: RELAY_ERROR.localUnauthorized,
          message:
            'The local Codekin server rejected this connector\'s token. ' +
            'Set AUTH_TOKEN_FILE (or AUTH_TOKEN) to the token that server uses, then restart the connector.',
        },
      }
    }

    let payload = buffer
    // A grantee may list sessions, but only the ones shared with them: the
    // rest are filtered out here, before leaving the machine.
    if (res.ok && needsSessionListFilter(policy, req.path)) {
      const filtered = filterSessionList(policy, buffer.toString('utf-8'))
      if (filtered === null) {
        return {
          error: { code: RELAY_ERROR.notPermitted, message: 'Session list could not be filtered for this user' },
        }
      }
      payload = Buffer.from(filtered, 'utf-8')
      delete responseHeaders['content-length']
    }

    return {
      response: {
        status: res.status,
        headers: responseHeaders,
        body: payload.byteLength > 0 ? payload.toString('base64') : undefined,
      },
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      error: {
        code: RELAY_ERROR.localUnreachable,
        message: `Local Codekin server did not answer: ${message}`,
        // A timeout may have reached the server; a refused connection did not.
        ...(controller.signal.aborted ? { detail: 'timeout' } : {}),
      },
    }
  } finally {
    clearTimeout(timer)
  }
}
