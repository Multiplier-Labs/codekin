/**
 * Configuration for the hosted relay / control plane server.
 *
 * Loaded from environment variables, with a fallback env file at
 * ~/.codekin-relay/env (KEY=VALUE lines) so pm2 and manual runs share one
 * source of truth. process.env always wins over the file.
 */

import { homedir } from 'os'
import { join } from 'path'
import { readFileSync, existsSync } from 'fs'

export interface RelayConfig {
  /** Port the relay server listens on (bound to 127.0.0.1; nginx proxies to it). */
  port: number
  /** Public origin of the hosted app, e.g. https://app.codekin.ai */
  publicUrl: string
  githubClientId: string
  githubClientSecret: string
  sessionSecret: string
  /**
   * Numeric GitHub user id that gets the owner role. Ids, unlike logins, are
   * immutable: a login can be renamed and then re-registered by a stranger,
   * so authorizing by login would hand that stranger the old holder's access.
   */
  ownerGithubId: number
  /** Numeric GitHub user ids allowed in as active members (owner is always allowed). */
  allowedGithubIds: number[]
  /** Data directory for the control-plane SQLite DB. */
  dataDir: string
  /** Days to keep audit events; 0 disables pruning (spec §12). */
  auditRetentionDays: number
  /** True when running behind TLS in production (secure cookies). */
  isProduction: boolean
  /**
   * Where people without access can ask for it (RELAY_ACCESS_REQUEST_URL):
   * an https:// page or a mailto: address. Shown on the sign-in page.
   */
  accessRequestUrl?: string
  /**
   * 32-byte key (MFA_ENCRYPTION_KEY, base64 or hex) that encrypts TOTP
   * secrets at rest. Deliberately separate from SESSION_SECRET. Without it,
   * authenticator-app 2FA is unavailable; passkeys and recovery codes still work.
   */
  mfaEncryptionKey?: Buffer
  /** How the desktop app names this relay when adding it (RELAY_NAME); defaults to the public host. */
  name?: string
  /**
   * Origin of the Canvas sandbox page the web app frames
   * (RELAY_CANVAS_SANDBOX_ORIGIN, the same value the web app was built with
   * as VITE_CANVAS_SANDBOX_ORIGIN). Served by `GET /api/relay/info` so the
   * desktop app lets its location window load that frame.
   */
  canvasSandboxOrigin?: string
  /**
   * The domain live Canvas previews are served under (RELAY_PREVIEW_DOMAIN),
   * e.g. `preview.example.net`: each preview gets `<name>.<domain>`. It needs
   * a wildcard DNS record and certificate, and a reverse-proxy rule to
   * previewPort. Unset, previews through the relay are off.
   */
  previewDomain?: string
  /** Loopback port of the preview listener (RELAY_PREVIEW_PORT); defaults to port + 1. */
  previewPort: number
  /**
   * Sentry-API DSN for the relay's own errors (RELAY_ERROR_DSN). Unset, the
   * relay reports nothing anywhere.
   */
  errorDsn?: string
  /** DSN for browser errors tunnelled through the relay (RELAY_BROWSER_ERROR_DSN); defaults to errorDsn. */
  browserErrorDsn?: string
  /** `environment` on reported errors (RELAY_ERROR_ENVIRONMENT); defaults from NODE_ENV. */
  errorEnvironment: string
  /**
   * Base URL of a Trailmeter instance for product analytics
   * (RELAY_ANALYTICS_URL). Analytics is on only when this and analyticsKey
   * are both set; otherwise the relay sends nothing anywhere.
   */
  analyticsUrl?: string
  /** That instance's secret server key (RELAY_ANALYTICS_KEY). Never sent to the browser or logged. */
  analyticsKey?: string
  /** JSON file of quota limits (RELAY_QUOTAS_FILE). Unset: no limits. */
  quotasFile?: string
  /** JSON file of abuse-signal rules (RELAY_ABUSE_POLICY_FILE). Unset: nothing is evaluated. */
  abusePolicyFile?: string
  /**
   * RELAY_STAGING=1: a test deployment. The app shows a banner, responses
   * ask not to be indexed, and the admin CLI may mint test sessions. Never
   * set it on a relay real people use.
   */
  staging: boolean
}

/** Decode MFA_ENCRYPTION_KEY: 64 hex characters or base64 of exactly 32 bytes. */
export function parseMfaEncryptionKey(raw: string): Buffer | undefined {
  const value = raw.trim()
  if (!value) return undefined
  const key = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64')
  if (key.length === 32) return key
  console.warn('[relay-config] Ignoring MFA_ENCRYPTION_KEY: must be 32 bytes (64 hex chars or base64)')
  return undefined
}

/** Accept only https: and mailto: URLs for the public access-request link. */
export function parseAccessRequestUrl(raw: string): string | undefined {
  const value = raw.trim()
  if (!value) return undefined
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' || url.protocol === 'mailto:') return url.toString()
  } catch {
    // fall through
  }
  console.warn('[relay-config] Ignoring RELAY_ACCESS_REQUEST_URL: must be an https: or mailto: URL')
  return undefined
}

/**
 * RELAY_CANVAS_SANDBOX_ORIGIN as a bare origin: https://, or http:// on
 * loopback for development. Anything else is ignored with a warning.
 */
export function parseCanvasSandboxOrigin(raw: string): string | undefined {
  const value = raw.trim()
  if (!value) return undefined
  try {
    const url = new URL(value)
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) return url.origin
  } catch {
    // fall through
  }
  console.warn('[relay-config] Ignoring RELAY_CANVAS_SANDBOX_ORIGIN: must be an https: origin')
  return undefined
}

/**
 * RELAY_PREVIEW_DOMAIN as a bare lower-case hostname of at least two labels.
 * It must not be the web app's host or a parent of it: previews run code
 * from developers' machines and must never share the app's cookies. Prefer
 * a different registrable domain altogether, as for the Canvas sandbox.
 */
export function parsePreviewDomain(raw: string, publicUrl: string): string | undefined {
  const value = raw.trim().toLowerCase().replace(/\.$/, '')
  if (!value) return undefined
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
  const labels = value.split('.')
  if (labels.length < 2 || !labels.every(l => label.test(l))) {
    console.warn('[relay-config] Ignoring RELAY_PREVIEW_DOMAIN: must be a hostname such as preview.example.net')
    return undefined
  }
  let appHost = ''
  try { appHost = new URL(publicUrl).hostname.toLowerCase() } catch { /* checked elsewhere */ }
  if (appHost === value || appHost.endsWith(`.${value}`)) {
    console.warn('[relay-config] Ignoring RELAY_PREVIEW_DOMAIN: it must not be the web app\'s host or a parent of it')
    return undefined
  }
  return value
}

/** RELAY_ANALYTICS_URL as a base URL with no trailing slash, credentials, query or fragment. */
export function parseAnalyticsUrl(raw: string): string | undefined {
  const value = raw.trim()
  if (!value) return undefined
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' || url.protocol === 'http:') return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
  } catch {
    // fall through
  }
  console.warn('[relay-config] Ignoring RELAY_ANALYTICS_URL: must be an http(s) URL')
  return undefined
}

/** Parse a KEY=VALUE env file. Ignores blank lines and # comments. */
export function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq < 1) continue
    out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1)
  }
  return out
}

/**
 * Load config from process.env, falling back to the env file for any key
 * not set in the environment. Throws on missing required keys so the
 * process fails fast at boot instead of at first login.
 */
export function loadRelayConfig(opts: { envFile?: string; requireSecrets?: boolean } = {}): RelayConfig {
  const dataDir = process.env.RELAY_DATA_DIR || join(homedir(), '.codekin-relay')
  const envFile = opts.envFile ?? process.env.RELAY_ENV_FILE ?? join(dataDir, 'env')

  let fileEnv: Record<string, string | undefined> = {}
  if (existsSync(envFile)) {
    fileEnv = parseEnvFile(readFileSync(envFile, 'utf-8'))
  }

  const get = (key: string): string => process.env[key] ?? fileEnv[key] ?? ''

  const isProduction = (process.env.NODE_ENV ?? fileEnv['NODE_ENV']) === 'production'
  const requireSecrets = opts.requireSecrets ?? true

  const allowedIdsRaw = get('ALLOWED_GITHUB_IDS')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)

  const config: RelayConfig = {
    port: parseInt(get('RELAY_PORT') || '32360', 10),
    publicUrl: (get('PUBLIC_URL') || 'http://localhost:5173').replace(/\/$/, ''),
    githubClientId: get('GITHUB_CLIENT_ID'),
    githubClientSecret: get('GITHUB_CLIENT_SECRET'),
    sessionSecret: get('SESSION_SECRET'),
    ownerGithubId: /^\d+$/.test(get('OWNER_GITHUB_ID')) ? parseInt(get('OWNER_GITHUB_ID'), 10) : 0,
    allowedGithubIds: allowedIdsRaw.filter(s => /^\d+$/.test(s)).map(s => parseInt(s, 10)),
    dataDir,
    auditRetentionDays: Math.max(0, parseInt(get('AUDIT_RETENTION_DAYS') || '90', 10) || 0),
    isProduction,
    accessRequestUrl: parseAccessRequestUrl(get('RELAY_ACCESS_REQUEST_URL')),
    mfaEncryptionKey: parseMfaEncryptionKey(get('MFA_ENCRYPTION_KEY')),
    name: get('RELAY_NAME').trim().slice(0, 64) || undefined,
    canvasSandboxOrigin: parseCanvasSandboxOrigin(get('RELAY_CANVAS_SANDBOX_ORIGIN')),
    previewDomain: undefined,
    previewPort: 0,
    errorDsn: get('RELAY_ERROR_DSN').trim() || undefined,
    browserErrorDsn: get('RELAY_BROWSER_ERROR_DSN').trim() || undefined,
    errorEnvironment: get('RELAY_ERROR_ENVIRONMENT').trim() || (isProduction ? 'production' : 'development'),
    analyticsUrl: parseAnalyticsUrl(get('RELAY_ANALYTICS_URL')),
    analyticsKey: get('RELAY_ANALYTICS_KEY').trim() || undefined,
    quotasFile: get('RELAY_QUOTAS_FILE').trim() || undefined,
    abusePolicyFile: get('RELAY_ABUSE_POLICY_FILE').trim() || undefined,
    staging: get('RELAY_STAGING').trim() === '1',
  }

  config.previewDomain = parsePreviewDomain(get('RELAY_PREVIEW_DOMAIN'), config.publicUrl)
  config.previewPort = parseInt(get('RELAY_PREVIEW_PORT') || String(config.port + 1), 10)

  if (requireSecrets) {
    const missing: string[] = []
    if (!config.sessionSecret || config.sessionSecret.length < 32) missing.push('SESSION_SECRET (>= 32 chars)')
    if (!config.githubClientId || config.githubClientId === 'REPLACE_ME') missing.push('GITHUB_CLIENT_ID')
    if (!config.githubClientSecret || config.githubClientSecret === 'REPLACE_ME') missing.push('GITHUB_CLIENT_SECRET')
    if (!config.ownerGithubId) missing.push('OWNER_GITHUB_ID (numeric GitHub user id)')
    const badAllowed = allowedIdsRaw.filter(s => !/^\d+$/.test(s))
    if (badAllowed.length > 0) missing.push(`ALLOWED_GITHUB_IDS (non-numeric entries: ${badAllowed.join(', ')})`)
    if (get('ALLOWED_GITHUB_LOGINS') && allowedIdsRaw.length === 0) {
      missing.push('ALLOWED_GITHUB_IDS (replaces ALLOWED_GITHUB_LOGINS)')
    }
    if (missing.length > 0) {
      // Login-keyed access was a takeover vector: GitHub releases renamed
      // logins for anyone to claim, so the config migrated to immutable ids.
      const migration =
        get('OWNER_GITHUB_LOGIN') || get('ALLOWED_GITHUB_LOGINS')
          ? ' OWNER_GITHUB_LOGIN/ALLOWED_GITHUB_LOGINS are no longer used; look up each numeric id with' +
            ' `curl -s https://api.github.com/users/<login>` and set OWNER_GITHUB_ID / ALLOWED_GITHUB_IDS.'
          : ''
      throw new Error(
        `[relay-config] Missing required configuration: ${missing.join(', ')} (env file: ${envFile}).${migration}`,
      )
    }
  }

  return config
}
