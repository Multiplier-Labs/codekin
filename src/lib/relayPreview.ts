/**
 * Live previews through the relay (hosted web app only): the relay's preview
 * domain, from its /api/relay/info, and one-time tickets that open a
 * preview on `https://<name>.<preview domain>`. Same-origin calls to the
 * relay's own API, not proxied to the machine.
 */

import { useEffect, useState } from 'react'

let domain: Promise<string | null> | null = null

/** The relay's preview domain, or null when it serves no live previews. Asked once per page. */
export function relayPreviewDomain(): Promise<string | null> {
  domain ??= fetch('/api/relay/info', { credentials: 'omit' })
    .then(res => (res.ok ? (res.json() as Promise<{ previewDomain?: unknown }>) : null))
    .then(info => (typeof info?.previewDomain === 'string' && /^[a-z0-9.-]+$/.test(info.previewDomain) ? info.previewDomain : null))
    .catch(() => null)
  return domain
}

/** Test hook: forget the cached answer. */
export function resetRelayPreviewDomain(): void {
  domain = null
}

/** The relay's preview domain: undefined while asking, null when there is none (or `enabled` is false). */
export function useRelayPreviewDomain(enabled: boolean): string | null | undefined {
  const [value, setValue] = useState<string | null | undefined>(enabled ? undefined : null)
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void relayPreviewDomain().then(d => { if (!cancelled) setValue(d) })
    return () => { cancelled = true }
  }, [enabled])
  return value
}

export class PreviewTicketError extends Error {
  readonly status: number
  readonly code: string | null
  constructor(status: number, code: string | null, message: string) {
    super(message)
    this.name = 'PreviewTicketError'
    this.status = status
    this.code = code
  }
}

/** A one-time URL (valid for a minute) that opens `path` of a preview the signed-in owner may see. */
export async function previewTicket(machineId: string, name: string, path: string): Promise<string> {
  const res = await fetch('/api/previews/ticket', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ machineId, name, path }),
  })
  const body = await res.json().catch(() => null) as { url?: unknown; error?: unknown; message?: unknown } | null
  if (!res.ok || typeof body?.url !== 'string') {
    throw new PreviewTicketError(res.status, typeof body?.error === 'string' ? body.error : null,
      typeof body?.message === 'string' ? body.message : 'The relay would not open this preview.')
  }
  return body.url
}
