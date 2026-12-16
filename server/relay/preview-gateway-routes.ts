/**
 * `POST /api/previews/ticket`: a one-time ticket for the web app to open one
 * of a machine's live previews on the preview domain (preview-gateway.ts).
 * Owner only; refused when the relay has no preview domain.
 */

import { Router } from 'express'
import type Database from 'better-sqlite3'
import { getUserById } from './control-plane-db.js'
import { createRequireActiveUser } from './relay-auth-routes.js'
import type { RelayConfig } from './relay-config.js'
import type { PreviewGateway } from './preview-gateway.js'

export function createPreviewGatewayRouter(db: Database.Database, config: RelayConfig, gateway: PreviewGateway | null): Router {
  const router = Router()
  const requireActiveUser = createRequireActiveUser(db, config)

  router.post('/api/previews/ticket', requireActiveUser, (req, res) => {
    res.set('Cache-Control', 'no-store')
    if (!gateway) {
      res.status(404).json({ error: 'preview_gateway_off', message: 'This relay does not serve live previews' })
      return
    }
    const sessionUser = req.session.user
    const user = sessionUser ? getUserById(db, sessionUser.id) : undefined
    if (!user) { res.status(401).json({ error: 'session_expired' }); return }
    const body = (req.body ?? {}) as { machineId?: unknown; name?: unknown; path?: unknown }
    const outcome = gateway.issueTicket(user, req.sessionID, body.machineId, body.name, body.path)
    if ('error' in outcome) {
      res.status(outcome.status).json({ error: outcome.error, message: outcome.message })
      return
    }
    res.json({ url: outcome.url, expiresAt: outcome.expiresAt })
  })

  return router
}
