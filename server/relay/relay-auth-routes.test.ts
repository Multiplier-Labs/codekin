/** End-to-end tests for the GitHub OAuth flow with a mocked GitHub and a real express app. */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import express from 'express'
import session from 'express-session'
import type { AddressInfo } from 'net'
import type { Server } from 'http'
import type Database from 'better-sqlite3'
import { openControlPlaneDb } from './control-plane-db.js'
import { SqliteSessionStore } from './sqlite-session-store.js'
import { createRelayAuthRouter, createRequireActiveUser } from './relay-auth-routes.js'
import type { RelayConfig } from './relay-config.js'
import { installAnalytics } from './analytics.js'

const CONFIG: RelayConfig = {
  port: 0,
  publicUrl: 'https://app.example.com',
  githubClientId: 'client-id',
  githubClientSecret: 'client-secret',
  sessionSecret: 's'.repeat(32),
  ownerGithubId: 1,
  allowedGithubIds: [1],
  dataDir: '/tmp',
  isProduction: false,
}

/** Mocked GitHub: token exchange + profile fetch. */
function githubFetchMock(profile: { id: number; login: string }) {
  return vi.fn(async (url: RequestInfo | URL) => {
    const u = String(url)
    if (u.includes('login/oauth/access_token')) {
      return new Response(JSON.stringify({ access_token: 'gh-token' }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.endsWith('/user')) {
      return new Response(
        JSON.stringify({ ...profile, name: 'Name', email: null, avatar_url: 'https://a/b.png' }),
        { headers: { 'content-type': 'application/json' } },
      )
    }
    if (u.endsWith('/user/emails')) {
      return new Response(JSON.stringify([{ email: 'p@example.com', primary: true }]), {
        headers: { 'content-type': 'application/json' },
      })
    }
    throw new Error(`Unexpected URL: ${u}`)
  }) as unknown as typeof fetch
}

describe('relay auth routes', () => {
  let db: Database.Database
  let store: SqliteSessionStore
  let server: Server
  let baseUrl: string
  const disconnectUser = vi.fn()

  async function start(fetchImpl: typeof fetch, config: RelayConfig = CONFIG) {
    db = openControlPlaneDb(':memory:')
    store = new SqliteSessionStore(db)
    const app = express()
    app.use(express.json())
    app.use(
      session({
        name: 'codekin_relay_sid',
        secret: CONFIG.sessionSecret,
        store,
        resave: false,
        saveUninitialized: false,
        cookie: { httpOnly: true, sameSite: 'lax', maxAge: 60_000 },
      }),
    )
    app.use(createRelayAuthRouter({ db, config, fetchImpl, store, disconnectUser }))
    app.get('/api/protected', createRequireActiveUser(db), (_req, res) => res.json({ ok: true }))
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        resolve()
      })
    })
  }

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    store.close()
    db.close()
  })

  function cookieOf(res: Response): string {
    return (res.headers.get('set-cookie') ?? '').split(';')[0]
  }

  /** Run the full start → callback flow and return the session cookie. */
  async function login(): Promise<string> {
    const startRes = await fetch(`${baseUrl}/api/auth/github/start`, { redirect: 'manual' })
    expect(startRes.status).toBe(302)
    const location = new URL(startRes.headers.get('location') ?? '')
    expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize')
    expect(location.searchParams.get('redirect_uri')).toBe('https://app.example.com/api/auth/github/callback')
    const state = location.searchParams.get('state') ?? ''
    const cookie = cookieOf(startRes)

    const cbRes = await fetch(
      `${baseUrl}/api/auth/github/callback?code=abc&state=${state}`,
      { redirect: 'manual', headers: { cookie } },
    )
    expect(cbRes.status).toBe(302)
    expect(cbRes.headers.get('location')).toBe('/')
    // Session was regenerated at login — a fresh cookie is issued
    const newCookie = cookieOf(cbRes)
    expect(newCookie).not.toBe('')
    return newCookie
  }

  it('signs in an allowlisted member as active and serves /api/me', async () => {
    await start(githubFetchMock({ id: 2, login: 'teammate' }), { ...CONFIG, allowedGithubIds: [1, 2] })
    const cookie = await login()

    const meRes = await fetch(`${baseUrl}/api/me`, { headers: { cookie } })
    const me = (await meRes.json()) as {
      user: { login: string; status: string }
      authLevel: string
      workspaces: Array<{ id: string; role: string }>
      isOperator: boolean
    }
    expect(me.user.login).toBe('teammate')
    expect(me.user.status).toBe('active')
    expect(me.authLevel).toBe('full')
    expect(me.workspaces).toEqual([expect.objectContaining({ id: 'org-default', role: 'member' })])
    expect(me.isOperator).toBe(false)

    const prot = await fetch(`${baseUrl}/api/protected`, { headers: { cookie } })
    expect(prot.status).toBe(200)
  })

  describe('/api/me/preferences', () => {
    async function signIn(): Promise<string> {
      await start(githubFetchMock({ id: 2, login: 'teammate' }), { ...CONFIG, allowedGithubIds: [1, 2] })
      return await login()
    }
    const put = (cookie: string, body: unknown) => fetch(`${baseUrl}/api/me/preferences`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const me = async (cookie: string) =>
      ((await (await fetch(`${baseUrl}/api/me`, { headers: { cookie } })).json()) as { preferences: unknown }).preferences

    it('starts empty and round-trips through /api/me', async () => {
      const cookie = await signIn()
      expect(await me(cookie)).toEqual({ workspaceId: null, machineId: null })

      const res = await put(cookie, { workspaceId: 'org-default', machineId: 'm-1' })
      expect(res.status).toBe(200)
      expect(await me(cookie)).toEqual({ workspaceId: 'org-default', machineId: 'm-1' })
    })

    it('merges partial updates and clears with null', async () => {
      const cookie = await signIn()
      await put(cookie, { workspaceId: 'org-default', machineId: 'm-1' })
      await put(cookie, { machineId: null })
      expect(await me(cookie)).toEqual({ workspaceId: 'org-default', machineId: null })
    })

    it('refuses a workspace the user is not a member of', async () => {
      const cookie = await signIn()
      const res = await put(cookie, { workspaceId: 'someone-elses' })
      expect(res.status).toBe(400)
      expect(await me(cookie)).toEqual({ workspaceId: null, machineId: null })
    })

    it('rejects malformed ids', async () => {
      const cookie = await signIn()
      expect((await put(cookie, { machineId: 42 })).status).toBe(400)
      expect((await put(cookie, { machineId: 'x'.repeat(200) })).status).toBe(400)
      expect((await put(cookie, { machineId: '../etc' })).status).toBe(400)
    })

    it('requires a signed-in user', async () => {
      await signIn()
      const res = await fetch(`${baseUrl}/api/me/preferences`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}',
      })
      expect(res.status).toBe(401)
    })
  })

  it('sends the operator to 2FA enrollment when they have no second factor', async () => {
    await start(githubFetchMock({ id: 1, login: 'alari76' }))
    const cookie = await login()
    const me = (await (await fetch(`${baseUrl}/api/me`, { headers: { cookie } })).json()) as {
      authLevel: string
      workspaces: unknown[]
      mfa: { required: boolean }
    }
    expect(me.authLevel).toBe('enrollment_required')
    expect(me.mfa.required).toBe(true)
    // Nothing about the account's workspaces until sign-in is complete.
    expect(me.workspaces).toEqual([])
    const prot = await fetch(`${baseUrl}/api/protected`, { headers: { cookie } })
    expect(prot.status).toBe(401)
    expect(await prot.json()).toEqual({ error: 'mfa_required', authLevel: 'enrollment_required' })
  })

  it('rejects a non-allowlisted user without creating an account', async () => {
    await start(githubFetchMock({ id: 2, login: 'stranger' }))
    const startRes = await fetch(`${baseUrl}/api/auth/github/start`, { redirect: 'manual' })
    const location = new URL(startRes.headers.get('location') ?? '')
    const cbRes = await fetch(
      `${baseUrl}/api/auth/github/callback?code=abc&state=${location.searchParams.get('state') ?? ''}`,
      { redirect: 'manual', headers: { cookie: cookieOf(startRes) } },
    )
    expect(cbRes.headers.get('location')).toBe('/?auth_error=access_not_allowed')
    const count = db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }
    expect(count.count).toBe(0)
  })

  it('keeps rejecting a non-allowlisted identity that already has a pending row', async () => {
    await start(githubFetchMock({ id: 2, login: 'stranger' }))
    // A `pending` row is the residue of a login the policy already refused, not
    // an admission — it must not become a standing exemption from the gate.
    db.prepare(
      `INSERT INTO users (id, github_id, login, status)
       VALUES ('u-stranger', 2, 'stranger', 'pending')`,
    ).run()

    const startRes = await fetch(`${baseUrl}/api/auth/github/start`, { redirect: 'manual' })
    const location = new URL(startRes.headers.get('location') ?? '')
    const cbRes = await fetch(
      `${baseUrl}/api/auth/github/callback?code=abc&state=${location.searchParams.get('state') ?? ''}`,
      { redirect: 'manual', headers: { cookie: cookieOf(startRes) } },
    )
    expect(cbRes.headers.get('location')).toBe('/?auth_error=access_not_allowed')
    expect(
      (db.prepare('SELECT status FROM users WHERE github_id = 2').get() as { status: string }).status,
    ).toBe('pending')
  })

  it('still admits a manually activated user who is not in the allowlist', async () => {
    await start(githubFetchMock({ id: 77, login: 'manual' }))
    // The escape hatch: an operator who activated someone by hand is making a
    // real decision, and an env allowlist that omits them must not undo it.
    db.prepare(
      `INSERT INTO users (id, github_id, login, status)
       VALUES ('u-manual', 77, 'manual', 'active')`,
    ).run()

    const cookie = await login()
    const me = (await (await fetch(`${baseUrl}/api/me`, { headers: { cookie } })).json()) as {
      user: { login: string; status: string }
    }
    expect(me.user.login).toBe('manual')
    expect(me.user.status).toBe('active')
  })

  it('does not grant owner to a different GitHub account that claimed the owner login', async () => {
    // GitHub releases renamed logins for re-registration; the numeric id is
    // the identity, so the same login with a different id is rejected.
    await start(githubFetchMock({ id: 31337, login: 'alari76' }))
    const startRes = await fetch(`${baseUrl}/api/auth/github/start`, { redirect: 'manual' })
    const location = new URL(startRes.headers.get('location') ?? '')
    const cbRes = await fetch(
      `${baseUrl}/api/auth/github/callback?code=abc&state=${location.searchParams.get('state') ?? ''}`,
      { redirect: 'manual', headers: { cookie: cookieOf(startRes) } },
    )
    expect(cbRes.headers.get('location')).toBe('/?auth_error=access_not_allowed')
    const count = db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }
    expect(count.count).toBe(0)
  })

  it('blocks a live session as soon as the user is disabled in the database', async () => {
    await start(githubFetchMock({ id: 2, login: 'teammate' }), { ...CONFIG, allowedGithubIds: [1, 2] })
    const cookie = await login()
    expect((await fetch(`${baseUrl}/api/protected`, { headers: { cookie } })).status).toBe(200)

    // Revocation happens in the users table; the 30-day rolling cookie the
    // browser already holds must stop working on the very next request.
    db.prepare("UPDATE users SET status = 'disabled' WHERE login = ?").run('teammate')

    const prot = await fetch(`${baseUrl}/api/protected`, { headers: { cookie } })
    expect(prot.status).toBe(403)
    expect((await prot.json() as { status: string }).status).toBe('disabled')
  })

  it('reflects a status change in /api/me without requiring a fresh login', async () => {
    await start(githubFetchMock({ id: 1, login: 'alari76' }))
    const cookie = await login()
    db.prepare("UPDATE users SET status = 'disabled' WHERE login = ?").run('alari76')

    // /api/me is unguarded, so it still serves the snapshot; the next guarded
    // request is what refreshes it.
    await fetch(`${baseUrl}/api/protected`, { headers: { cookie } })
    const me = (await (await fetch(`${baseUrl}/api/me`, { headers: { cookie } })).json()) as {
      user: { status: string }
    }
    expect(me.user.status).toBe('disabled')
  })

  it('401s a live session whose user row was deleted', async () => {
    await start(githubFetchMock({ id: 1, login: 'alari76' }))
    const cookie = await login()
    db.prepare('DELETE FROM workspace_memberships WHERE user_id IN (SELECT id FROM users WHERE login = ?)').run('alari76')
    db.prepare('DELETE FROM users WHERE login = ?').run('alari76')

    expect((await fetch(`${baseUrl}/api/protected`, { headers: { cookie } })).status).toBe(401)
  })

  it('rejects a callback with a mismatched state', async () => {
    await start(githubFetchMock({ id: 1, login: 'alari76' }))
    const startRes = await fetch(`${baseUrl}/api/auth/github/start`, { redirect: 'manual' })
    const cookie = cookieOf(startRes)
    const cbRes = await fetch(`${baseUrl}/api/auth/github/callback?code=abc&state=wrong`, {
      redirect: 'manual',
      headers: { cookie },
    })
    expect(cbRes.status).toBe(302)
    expect(cbRes.headers.get('location')).toContain('auth_error=state_mismatch')
  })

  it('rejects a callback with no session at all', async () => {
    await start(githubFetchMock({ id: 1, login: 'alari76' }))
    const cbRes = await fetch(`${baseUrl}/api/auth/github/callback?code=abc&state=x`, {
      redirect: 'manual',
    })
    expect(cbRes.headers.get('location')).toContain('auth_error=state_mismatch')
  })

  it('returns user: null from /api/me when signed out, and 401 from protected routes', async () => {
    await start(githubFetchMock({ id: 1, login: 'alari76' }))
    const me = (await (await fetch(`${baseUrl}/api/me`)).json()) as { user: null }
    expect(me.user).toBeNull()
    expect((await fetch(`${baseUrl}/api/protected`)).status).toBe(401)
  })

  it('logout destroys the session', async () => {
    await start(githubFetchMock({ id: 1, login: 'alari76' }))
    const cookie = await login()
    await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { cookie } })
    const me = (await (await fetch(`${baseUrl}/api/me`, { headers: { cookie } })).json()) as { user: null }
    expect(me.user).toBeNull()
  })

  it('logout-all destroys every session for the user and disconnects live sockets', async () => {
    await start(githubFetchMock({ id: 1, login: 'alari76' }))
    const first = await login()
    const second = await login()

    const res = await fetch(`${baseUrl}/api/auth/logout-all`, { method: 'POST', headers: { cookie: first } })
    expect(res.status).toBe(200)
    expect((await res.json() as { destroyed: number }).destroyed).toBe(2)
    expect((await fetch(`${baseUrl}/api/me`, { headers: { cookie: second } }).then(r => r.json()) as { user: null }).user).toBeNull()
    expect(disconnectUser).toHaveBeenCalledWith(expect.any(String), 'all sessions logged out')
  })

  /** Start → callback with an optional returnTo; returns the callback's Location. */
  async function loginVia(startQuery: string): Promise<string | null> {
    const startRes = await fetch(`${baseUrl}/api/auth/github/start${startQuery}`, { redirect: 'manual' })
    const location = new URL(startRes.headers.get('location') ?? '')
    // The destination stays server-side: it is not handed to GitHub.
    expect(location.search).not.toContain('pair')
    const cbRes = await fetch(
      `${baseUrl}/api/auth/github/callback?code=abc&state=${location.searchParams.get('state') ?? ''}`,
      { redirect: 'manual', headers: { cookie: cookieOf(startRes) } },
    )
    expect(cbRes.status).toBe(302)
    return cbRes.headers.get('location')
  }

  it('returns to the pairing approval page a sign-in started from', async () => {
    await start(githubFetchMock({ id: 1, login: 'alari76' }))
    const dest = await loginVia(`?returnTo=${encodeURIComponent('/pair?code=ABCD-EF23')}`)
    expect(dest).toBe('/pair?code=ABCD-EF23')
  })

  it.each([
    '//evil.example',
    '/\\evil.example',
    'https://evil.example/pair',
    'javascript:alert(1)',
    '%2F%2Fevil.example',
    '/pair?code=ABCD&next=//evil.example',
    '/link',
  ])('ignores a hostile or unknown returnTo %j and lands on /', async (raw) => {
    await start(githubFetchMock({ id: 1, login: 'alari76' }))
    expect(await loginVia(`?returnTo=${encodeURIComponent(raw)}`)).toBe('/')
  })

  it('ignores a returnTo given as an array', async () => {
    await start(githubFetchMock({ id: 1, login: 'alari76' }))
    expect(await loginVia('?returnTo=/pair&returnTo=//evil.example')).toBe('/')
  })

  it('does not carry a returnTo from an earlier sign-in attempt', async () => {
    await start(githubFetchMock({ id: 1, login: 'alari76' }))
    const first = await fetch(`${baseUrl}/api/auth/github/start?returnTo=%2Fpair`, { redirect: 'manual' })
    const cookie = cookieOf(first)
    const second = await fetch(`${baseUrl}/api/auth/github/start`, { redirect: 'manual', headers: { cookie } })
    const state = new URL(second.headers.get('location') ?? '').searchParams.get('state') ?? ''
    const cbRes = await fetch(`${baseUrl}/api/auth/github/callback?code=abc&state=${state}`, {
      redirect: 'manual',
      headers: { cookie },
    })
    expect(cbRes.headers.get('location')).toBe('/')
  })

  it('still rejects a non-allowlisted user to the login screen, whatever the returnTo', async () => {
    await start(githubFetchMock({ id: 2, login: 'stranger' }))
    expect(await loginVia(`?returnTo=${encodeURIComponent('/pair?code=ABCD-EF23')}`)).toBe('/?auth_error=access_not_allowed')
  })

  it('publishes invite-only admission without an access route by default', async () => {
    await start(githubFetchMock({ id: 1, login: 'alari76' }))
    const res = await fetch(`${baseUrl}/api/auth/config`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ inviteOnly: true })
  })

  it('publishes the configured access-request route, identically for everyone', async () => {
    await start(githubFetchMock({ id: 1, login: 'alari76' }), { ...CONFIG, accessRequestUrl: 'https://codekin.ai/access' })
    const anonymous = await (await fetch(`${baseUrl}/api/auth/config`)).json()
    expect(anonymous).toEqual({ inviteOnly: true, accessUrl: 'https://codekin.ai/access' })
    // A signed-in (allowlisted) caller gets the same answer: nothing about
    // any particular account is revealed.
    const cookie = await login()
    const signedIn = await (await fetch(`${baseUrl}/api/auth/config`, { headers: { cookie } })).json()
    expect(signedIn).toEqual(anonymous)
  })

  /** Product analytics (docs/ANALYTICS.md): what the sign-in routes record when a sender is installed. */
  describe('analytics facts', () => {
    const facts = vi.fn()
    const MEMBERS: RelayConfig = { ...CONFIG, allowedGithubIds: [1, 2] }
    const userIdOf = (githubId: number) => (db.prepare('SELECT id FROM users WHERE github_id = ?').get(githubId) as { id: string }).id

    beforeEach(() => {
      facts.mockClear()
      installAnalytics({ track: facts })
    })
    afterEach(() => { installAnalytics(null) })

    it('records the sign-up once, and every completed sign-in, under the relay\'s own user id', async () => {
      await start(githubFetchMock({ id: 2, login: 'teammate' }), MEMBERS)
      await login()
      const userId = userIdOf(2)
      expect(facts.mock.calls).toEqual([
        ['user_signed_up', userId, { invited: false }],
        ['user_logged_in', userId, { method: 'github', surface: 'web' }],
      ])

      facts.mockClear()
      const cookie = await login()
      expect(facts.mock.calls).toEqual([['user_logged_in', userId, { method: 'github', surface: 'web' }]])

      facts.mockClear()
      await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { cookie } })
      expect(facts.mock.calls).toEqual([['user_logged_out', userId, { scope: 'session', surface: 'web' }]])
    })

    it('never sends the GitHub id, login, name or email', async () => {
      await start(githubFetchMock({ id: 987654, login: 'teammate' }), { ...CONFIG, allowedGithubIds: [987654] })
      await login()
      const sent = JSON.stringify(facts.mock.calls)
      for (const personal of ['987654', 'teammate', 'Name', 'p@example.com']) expect(sent).not.toContain(personal)
    })

    it('does not count a sign-in that still owes a second factor', async () => {
      await start(githubFetchMock({ id: 1, login: 'alari76' }))
      await login()
      expect(facts.mock.calls).toEqual([['user_signed_up', userIdOf(1), { invited: false }]])
    })

    it('records logging out everywhere', async () => {
      await start(githubFetchMock({ id: 2, login: 'teammate' }), MEMBERS)
      const cookie = await login()
      facts.mockClear()
      await fetch(`${baseUrl}/api/auth/logout-all`, { method: 'POST', headers: { cookie } })
      expect(facts.mock.calls).toEqual([['user_logged_out', userIdOf(2), { scope: 'all', surface: 'web' }]])
    })

    it('tells a signed-in app that analytics is on, and nothing about where events go', async () => {
      await start(githubFetchMock({ id: 2, login: 'teammate' }), { ...MEMBERS, analyticsUrl: 'https://analytics.example.com', analyticsKey: 'tms_test-key_1' })
      const cookie = await login()
      const me = await (await fetch(`${baseUrl}/api/me`, { headers: { cookie } })).text()
      expect((JSON.parse(me) as { analytics?: boolean }).analytics).toBe(true)
      expect(me).not.toContain('analytics.example.com')
      expect(me).not.toContain('tms_')
      // Signed out, and on the public config endpoint: not a word.
      expect(await (await fetch(`${baseUrl}/api/me`)).json()).toEqual({ user: null })
      expect(await (await fetch(`${baseUrl}/api/auth/config`)).json()).toEqual({ inviteOnly: true })
    })
  })

  it('says nothing about analytics when it is not configured', async () => {
    await start(githubFetchMock({ id: 2, login: 'teammate' }), { ...CONFIG, allowedGithubIds: [1, 2] })
    const cookie = await login()
    const me = (await (await fetch(`${baseUrl}/api/me`, { headers: { cookie } })).json()) as Record<string, unknown>
    expect(me.user).not.toBeNull()
    expect('analytics' in me).toBe(false)
  })
})
