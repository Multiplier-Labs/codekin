import { describe, it, expect } from 'vitest'
import { isStopRequest } from './stopIntent'

describe('isStopRequest', () => {
  it.each(['stop', 'Stop', 'STOP!', ' stop. ', 'cancel', 'abort', 'halt', 'stop it', 'stop now!!', 'Stop please'])(
    'treats %j as a stop request', (text) => {
      expect(isStopRequest(text)).toBe(true)
    })

  it.each(['', 'stopwatch', 'stop using tabs', 'please stop the server', 'cancel the PR', 'dont stop'])(
    'leaves %j as a normal message', (text) => {
      expect(isStopRequest(text)).toBe(false)
    })
})
