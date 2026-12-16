/**
 * The owner's agreement, once per project, to show its previews live
 * through the relay. While a preview is shown that way, whoever runs the
 * relay can see the app's traffic and send its dev server requests, so the
 * dialog says so plainly. Guarded like the app confirmations: Cancel has
 * focus, the agree button works only after a short pause, Escape cancels.
 */

import { useEffect, useRef, useState } from 'react'
import { IconBroadcast } from '@tabler/icons-react'
import { ARM_MS } from '../../lib/appConfirm'

interface Props {
  /** The relay's preview domain, e.g. `preview.example.net`: the page gets an address of its own there. */
  previewDomain: string
  /** The relay's host, e.g. `codekin.example.com`. */
  relayHost: string
  onAgree: () => void
  onCancel: () => void
}

export function PreviewLiveConsent({ previewDomain, relayHost, onAgree, onCancel }: Props) {
  const cancelRef = useRef<HTMLButtonElement>(null)
  const [armed, setArmed] = useState(false)

  useEffect(() => {
    cancelRef.current?.focus()
    const timer = setTimeout(() => { setArmed(true) }, ARM_MS)
    return () => { clearTimeout(timer) }
  }, [])

  return (
    <div
      className="absolute inset-0 z-30 flex items-center justify-center bg-page/60 p-6"
      role="dialog"
      aria-modal="true"
      aria-label="Show this preview live through the relay?"
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onCancel() } }}
    >
      <div className="w-full max-w-[460px] rounded-floating border border-edge-strong bg-surface-raised p-4 shadow-floating">
        <div className="flex items-center gap-2 text-body font-bold text-ink">
          <IconBroadcast size={18} className="shrink-0 text-warning-5" aria-hidden />
          <span>Show this preview live through the relay?</span>
        </div>
        <p className="mt-3 text-meta text-ink-muted">
          Your browser loads the page from an address of its own on <span className="break-all font-mono text-ink">{previewDomain}</span>, through <span className="font-mono text-ink">{relayHost}</span>. Only you can open it.
        </p>
        <p className="mt-2 text-meta text-ink-muted">
          While it is open, whoever runs the relay can see this app&apos;s traffic, including its source code in development, and send requests to the dev server. Use test data, not real customer data, passwords or live payment keys.
        </p>
        <p className="mt-2 text-meta text-ink-muted">This applies to every preview of this project until you turn it off.</p>
        <div className="mt-3 flex justify-end gap-2">
          <button ref={cancelRef} type="button" onClick={onCancel} className="rounded-control px-3 py-1.5 text-meta text-ink-muted hover:text-ink focus:outline focus:outline-2 focus:outline-focus">Snapshots only</button>
          <button
            type="button"
            disabled={!armed}
            onClick={() => { if (armed) onAgree() }}
            className="rounded-control bg-primary-fill px-3 py-1.5 text-meta font-medium text-on-primary-fill hover:opacity-90 disabled:opacity-50"
          >
            Show live
          </button>
        </div>
      </div>
    </div>
  )
}
