import { afterEach, describe, expect, it, vi } from 'vitest'
import handler from '../../netlify/functions/admin-users.mts'

const ADMIN_ID = '11111111-1111-1111-1111-111111111111'
const CLIENT_ID = '33333333-3333-3333-3333-333333333333'

const adminUser = {
  id: ADMIN_ID,
  email: 'admin@example.com',
  email_confirmed_at: '2026-01-01T00:00:00Z',
  created_at: '2026-01-01T00:00:00Z',
}

const clientUser = {
  id: CLIENT_ID,
  email: 'client@example.com',
  email_confirmed_at: '2026-01-02T00:00:00Z',
  created_at: '2026-01-02T00:00:00Z',
}

function makeToken(expSeconds = Math.floor(Date.now() / 1000) + 3600): string {
  const header = btoa(JSON.stringify({ alg: 'none', typ: 'JWT' }))
  const payload = btoa(JSON.stringify({ sub: ADMIN_ID, session_id: 'session-1', exp: expSeconds }))
  return `${header}.${payload}.signature`
}

const TOKEN = makeToken()

function request(method = 'GET', body?: unknown): Request {
  return new Request('https://ottimo.test/.netlify/functions/admin-users', {
    method,
    headers: {
      cookie: `ottimo_auth=${TOKEN}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

interface StubOptions {
  role?: 'admin' | 'client'
  users?: typeof adminUser[]
  rpcStatus?: number
  rpcMessage?: string
}

function stubSupabase(options: StubOptions = {}) {
  const { role = 'admin', users = [adminUser, clientUser], rpcStatus = 200, rpcMessage = '' } = options

  return vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input)

    if (url.includes('/auth/v1/admin/users')) {
      return Response.json({ users })
    }
    if (url.includes('/auth/v1/user')) {
      return Response.json({ id: ADMIN_ID, email_confirmed_at: '2026-01-01T00:00:00Z' })
    }
    if (url.includes('/rest/v1/account_roles')) {
      return Response.json([{ user_id: ADMIN_ID, role }])
    }
    if (url.includes('/rest/v1/workspace_members')) {
      return Response.json([{ user_id: ADMIN_ID, workspace_id: 'ws-1' }])
    }
    if (url.includes('/rest/v1/workspaces')) {
      return Response.json([{ id: 'ws-1', name: 'Admin workspace', created_at: '2026-01-01T00:00:00Z' }])
    }
    if (url.includes('/rest/v1/websites')) {
      return Response.json([{ id: 'site-1', workspace_id: 'ws-1' }])
    }
    if (url.includes('/rest/v1/tenant_state')) {
          // Saved audits live in the tenant_state envelope, not public.audits.
          return Response.json([
            {
              tenant_id: 'ws-1',
              value: {
                tenantId: 'ws-1',
                data: [{ id: 'audit-1', createdAt: '2026-02-01T00:00:00Z' }],
              },
            },
          ])
        }
    if (url.includes('/rest/v1/rpc/set_account_role')) {
      if (rpcStatus >= 400) return Response.json({ message: rpcMessage }, { status: rpcStatus })
      return Response.json(role)
    }
    return Response.json([], { status: 200 })
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('admin-users function', () => {
  it('rejects unsupported methods', async () => {
    const response = await handler(request('PATCH'))
    expect(response.status).toBe(405)
  })

  it('fails closed when Supabase configuration is missing', async () => {
    vi.stubEnv('SUPABASE_URL', '')
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', '')
    vi.stubEnv('SUPABASE_SECRET_KEY', '')

    const response = await handler(request())
    expect(response.status).toBe(503)
  })

  it('denies requests without a valid Supabase session', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'public-key')
    vi.stubEnv('SUPABASE_SECRET_KEY', 'service-role-key')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unauthorized', { status: 401 }))

    const response = await handler(request())
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Authentication required.' })
  })

  it('denies an authenticated user who is not a platform admin', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'public-key')
    vi.stubEnv('SUPABASE_SECRET_KEY', 'service-role-key')
    stubSupabase({ role: 'client' })

    const response = await handler(request())
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'Administrator access required.' })
  })

  it('returns account summaries for a platform admin', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'public-key')
    vi.stubEnv('SUPABASE_SECRET_KEY', 'service-role-key')
    stubSupabase()

    const response = await handler(request())
    expect(response.status).toBe(200)

    const payload = await response.json() as { users: Array<Record<string, unknown>> }
    expect(payload.users).toHaveLength(2)
    expect(payload.users[0]).toMatchObject({
      userId: ADMIN_ID,
      role: 'admin',
      workspaceName: 'Admin workspace',
      websiteCount: 1,
      latestAudit: { status: 'complete', createdAt: '2026-02-01T00:00:00Z' },
    })
    expect(payload.users[1]).toMatchObject({ userId: CLIENT_ID, role: 'client' })
  })

  it('rejects demoting the last accessible admin self', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'public-key')
    vi.stubEnv('SUPABASE_SECRET_KEY', 'service-role-key')
    stubSupabase({ rpcStatus: 400, rpcMessage: 'CANNOT_DEMOTE_SELF' })

    const response = await handler(request('POST', { action: 'demote', userId: ADMIN_ID }))
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'This account cannot be changed.' })
  })

  it('promotes a client and returns the new role', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'public-key')
    vi.stubEnv('SUPABASE_SECRET_KEY', 'service-role-key')
    stubSupabase()

    const response = await handler(request('POST', { action: 'promote', userId: CLIENT_ID }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ userId: CLIENT_ID, role: 'admin' })
  })

  it('rejects an unknown action without calling the database', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'public-key')
    vi.stubEnv('SUPABASE_SECRET_KEY', 'service-role-key')
    const fetchMock = stubSupabase()

    const response = await handler(request('POST', { action: 'delete', userId: CLIENT_ID }))
    expect(response.status).toBe(400)
    const rpcCall = fetchMock.mock.calls.find(([input]) => String(input).includes('/rpc/set_account_role'))
    expect(rpcCall).toBeUndefined()
  })
})