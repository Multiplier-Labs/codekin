/**
 * Whether a composer message is a bare request to stop the agent ("stop",
 * "Stop!", "cancel"). Sent while the agent is working, such a message would
 * only queue behind the running turn; the composer treats it as the Stop
 * button instead. Anything longer ("stop using tabs") is a normal message.
 */
const STOP_WORDS = /^(stop|cancel|abort|halt)( it| now| please)?[.!]*$/i

export function isStopRequest(text: string): boolean {
  return STOP_WORDS.test(text.trim())
}
