/**
 * Product analytics, as the app's code sees it: `track(name, properties)`
 * with a name and properties from the closed list in
 * `server/relay/analytics-events.ts` (docs/ANALYTICS.md).
 *
 * This module sends nothing. An event goes to a sink, and only the hosted
 * shell installs one, and only when its relay says analytics is configured
 * (src/hosted/analytics.ts). In the local app and the desktop app's own
 * window there is never a sink, so every call here is a no-op.
 */

import type { PropValue, UiEventName, UiEventProps } from '../../server/relay/analytics-events'

export type AnalyticsSink = (name: UiEventName, properties: Record<string, PropValue>) => void

let sink: AnalyticsSink | null = null

/** Say where events go; null stops them. */
export function setAnalyticsSink(next: AnalyticsSink | null): void {
  sink = next
}

/**
 * Record an interface event. Properties are fixed words, booleans and small
 * integers: never anything a person typed, or the name of anything of theirs.
 * Does nothing without a sink, and never throws.
 */
export function track<N extends UiEventName>(name: N, properties: UiEventProps<N>): void {
  if (!sink) return
  try {
    sink(name, properties as Record<string, PropValue>)
  } catch {
    // Analytics never changes what the app does.
  }
}
