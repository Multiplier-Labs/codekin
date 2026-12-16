/**
 * What live previews through the relay keep on disk (DATA_DIR/preview-gateway.json):
 *
 * - each preview's name, `<name>.<preview domain>` on the relay. Stable, so
 *   the app's storage and logins on that origin survive closing, reopening
 *   and restarting Codekin, as a preview's sticky local port does.
 * - which projects the owner agreed may show previews through the relay
 *   (the relay can see that traffic and reach that dev server while a
 *   preview is open), keyed by the project's real path.
 *
 * Names are not secrets: the relay lets only the machine's owner reach them,
 * and only while the preview is open.
 */

import { randomBytes } from 'crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'fs'
import { dirname, resolve } from 'path'

const NAME_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'
/** As the relay expects (relay/preview-tunnel.ts PREVIEW_NAME_PATTERN). */
const NAME_LENGTH = 20

interface StoreFile {
  names: Record<string, string>
  consent: Record<string, { at: string }>
}

function entriesOf<T>(value: unknown, valid: (v: unknown) => v is T): Map<string, T> {
  const out = new Map<string, T>()
  if (typeof value === 'object' && value !== null) for (const [k, v] of Object.entries(value)) if (valid(v)) out.set(k, v)
  return out
}

/** A new preview name: 20 characters from a–z and 0–9. */
export function newPreviewName(): string {
  const bytes = randomBytes(NAME_LENGTH * 2)
  let out = ''
  for (let i = 0; out.length < NAME_LENGTH && i < bytes.length; i++) {
    // 252 = 7 × 36: reject the top values so every character is equally likely.
    if (bytes[i] < 252) out += NAME_ALPHABET[bytes[i] % 36]
  }
  return out.length === NAME_LENGTH ? out : newPreviewName()
}

/** A project's key: its real path, so links and `..` name one project once. */
export function projectKey(dir: string): string {
  try { return realpathSync(dir) } catch { return resolve(dir) }
}

export class PreviewGatewayStore {
  private names = new Map<string, string>()
  private consent = new Map<string, { at: string }>()

  /** `file` null keeps everything in memory (tests, or no data directory). */
  constructor(private readonly file: string | null) {
    if (!file) return
    try {
      const raw = JSON.parse(readFileSync(file, 'utf-8')) as Partial<StoreFile>
      this.names = entriesOf(raw.names, (v): v is string => typeof v === 'string' && /^[a-z0-9]{20}$/.test(v))
      this.consent = entriesOf(raw.consent, (v): v is { at: string } => typeof v === 'object' && v !== null && typeof (v as { at?: unknown }).at === 'string')
    } catch {
      // Missing or unreadable: start empty (names are made again, consent asked again).
    }
  }

  /** The preview's name, made on first use. */
  nameFor(sessionId: string, itemId: string): string {
    const key = `${sessionId}/${itemId}`
    let name = this.names.get(key)
    if (!name) {
      name = newPreviewName()
      this.names.set(key, name)
      this.save()
    }
    return name
  }

  forget(sessionId: string, itemId: string): void {
    if (this.names.delete(`${sessionId}/${itemId}`)) this.save()
  }

  forgetSession(sessionId: string): void {
    const prefix = `${sessionId}/`
    const keys = [...this.names.keys()].filter(k => k.startsWith(prefix))
    for (const k of keys) this.names.delete(k)
    if (keys.length) this.save()
  }

  hasConsent(dir: string): boolean {
    return this.consent.has(projectKey(dir))
  }

  grant(dir: string): void {
    this.consent.set(projectKey(dir), { at: new Date().toISOString() })
    this.save()
  }

  /** True when the project had consent. */
  revoke(dir: string): boolean {
    if (!this.consent.delete(projectKey(dir))) return false
    this.save()
    return true
  }

  private save(): void {
    if (!this.file) return
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.${process.pid}.tmp`
      const data: StoreFile = { names: Object.fromEntries(this.names), consent: Object.fromEntries(this.consent) }
      writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
      renameSync(tmp, this.file)
    } catch (err) {
      console.warn('[preview] could not save preview-gateway.json:', err instanceof Error ? err.message : err)
    }
  }
}
