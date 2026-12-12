/**
 * Auth state for the hosted app: one /api/me probe on boot, cookie-based.
 *
 * `initialized` is a one-shot latch so route decisions never bounce back to
 * a loading state after the first resolution (prevents login-screen flash).
 */

import { useState, useEffect, useCallback } from 'react'
import type { Workspace } from './workspace'
import type { AuthLevel } from './mfa'
import { seedUserPrefs, type UserPrefs } from './userPrefs'
import { setAnalyticsEnabled } from './analytics'

export interface HostedUser {
  id: string
  login: string
  displayName: string | null
  avatarUrl: string | null
  status: 'active' | 'pending' | 'disabled'
}

/** Account-level facts /api/me reports alongside the user. */
export interface HostedAccount {
  /** How far sign-in has got; anything but 'full' means a 2FA screen. */
  authLevel: AuthLevel
  /** Workspaces the user is an active member of, default first. */
  workspaces: Workspace[]
  isOperator: boolean
  canCreateWorkspaces: boolean
}

const NO_ACCOUNT: HostedAccount = { authLevel: 'full', workspaces: [], isOperator: false, canCreateWorkspaces: false }

export interface HostedAuthState {
  user: HostedUser | null
  account: HostedAccount
  /** True once the first /api/me probe has resolved (success or failure). */
  initialized: boolean
  /** Error code passed back from a failed OAuth callback (?auth_error=...). */
  authError: string | null
  refresh: () => Promise<void>
  logout: () => Promise<void>
}

/** Read and strip the ?auth_error= param the OAuth callback may redirect with. */
function consumeAuthError(): string | null {
  const params = new URLSearchParams(window.location.search)
  const err = params.get('auth_error')
  if (err) {
    params.delete('auth_error')
    const qs = params.toString()
    history.replaceState(null, '', window.location.pathname + (qs ? `?${qs}` : ''))
  }
  return err
}

export function useHostedAuth(): HostedAuthState {
  const [user, setUser] = useState<HostedUser | null>(null)
  const [account, setAccount] = useState(NO_ACCOUNT)
  const [initialized, setInitialized] = useState(false)
  const [authError] = useState<string | null>(consumeAuthError)

  const refresh = useCallback(async () => {
    try {
      const res = await fetch('/api/me', { credentials: 'include' })
      if (res.ok) {
        const data = await res.json() as { user: HostedUser | null; preferences?: UserPrefs | null; analytics?: boolean } & Partial<HostedAccount>
        // Before the user state below, so the workspace pick and the machine
        // restore it triggers already see the remembered choices.
        seedUserPrefs(data.preferences)
        // Interface events are sent only for a signed-in user of a relay that
        // has analytics configured (docs/ANALYTICS.md); also before the app mounts.
        setAnalyticsEnabled(data.user !== null && data.analytics === true)
        setUser(data.user)
        setAccount({
          authLevel: data.authLevel ?? 'full',
          workspaces: data.workspaces ?? [],
          isOperator: data.isOperator ?? false,
          canCreateWorkspaces: data.canCreateWorkspaces ?? false,
        })
      } else {
        setAnalyticsEnabled(false)
        setUser(null)
      }
    } catch {
      setAnalyticsEnabled(false)
      setUser(null)
    } finally {
      setInitialized(true)
    }
  }, [])

  const logout = useCallback(async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' })
    } catch {
      // Cookie may already be gone; clearing local state is what matters
    }
    setAnalyticsEnabled(false)
    setUser(null)
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  return { user, account, initialized, authError, refresh, logout }
}
