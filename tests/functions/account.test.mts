import { describe, expect, it, vi, afterEach } from 'vitest'
import accountGet from '../../netlify/functions/account-get.mts'
import accountChangeEmail from '../../netlify/functions/account-change-email.mts'
import accountExport from '../../netlify/functions/account-export.mts'
import accountDelete from '../../netlify/functions/account-delete.mts'

const userId = '11111111-1111-4111-8111-111111111111'
const workspaceId = '22222222-2222-4222-8222-222222222222'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function sessionToken(): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify({
    sub: userId,
    session_id: 'session-1',
    exp: Math.floor(Date.now() / 1000) + 3600,
  })).toString('base64url')
  return `${header}.${body}.signature`
}

function stubEnv(): void {
  vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
  vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'public-key')
  vi.stubEnv('SUPABASE_SECRET_KEY', 'service-role-key')
}

type RouteHandler = (url: string, init?: RequestInit) => Response | null

function mockSupabase(overrides: RouteHandler = () => null): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const override = overrides(url, init)
    if (override) return override

    if (url.includes('/rest/v1/rpc/consume_rate_limit')) return jsonResponse(true)
    // Session verification: the cookie token belongs to a confirmed user.
    if (url.includes('/auth/v1/user')) return jsonResponse({ id: userId, email_confirmed_at: '2026-09-23T19:00:00Z' })
    // Tenant resolution + workspace listing.
    if (url.includes('/rest/v1/workspace_members?select=workspace_id&user_id=')) {
      return jsonResponse([{ workspace_id: workspaceId }])
    }
    if (url.includes('/rest/v1/workspaces?select=id,name,created_by,created_at')) {
      return jsonResponse([{ id: workspaceId, name: 'Owner workspace', created_by: userId, created_at: '2026-09-23T18:00:00Z' }])
    }
    // Account reads.
    if (url.includes(`/auth/v1/admin/users/${userId}`) && (!init?.method || init.method === 'GET')) {
      return jsonResponse({
        id: userId,
        email: 'owner@example.com',
        email_confirmed_at: '2026-09-23T19:00:00Z',
        created_at: '2026-09-23T18:00:00Z',
        last_sign_in_at: new Date().toISOString(),
      })
    }
    if (url.includes('/rest/v1/account_roles?select=role')) return jsonResponse([{ role: 'client' }])
    if (url.includes('/rest/v1/workspace_members?select=workspace_id,user_id,role,created_at')) {
      return jsonResponse([{ workspace_id: workspaceId, user_id: userId, role: 'owner', created_at: '2026-09-23T18:00:00Z' }])
    }
    if (url.includes('/rest/v1/websites?select=id&workspace_id=')) return jsonResponse([{ id: 'site-1' }])
    if (url.includes('/rest/v1/tenant_state?select=value&storage_key=eq.')) {
      return jsonResponse([{ value: { schemaVersion: 1, tenantId: workspaceId, updatedAt: '2026-09-23T19:00:00Z', data: [{ id: 'audit-1' }] } }])
    }
    if (url.includes('/rest/v1/websites?select=id,name,url,created_at')) {
      return jsonResponse([{ id: 'site-1', name: 'Example', url: 'https://example.com', created_at: '2026-09-23T18:30:00Z' }])
    }
    if (url.includes('/rest/v1/tenant_state?select=storage_key,value,created_at,updated_at')) {
      return jsonResponse([{
        storage_key: `tenant/${workspaceId}/lifecycle`,
        value: { schemaVersion: 1, tenantId: workspaceId, updatedAt: '2026-09-23T19:00:00Z', data: { account: 'verified' } },
        created_at: '2026-09-23T19:00:00Z',
        updated_at: '2026-09-23T19:00:00Z',
      }])
    }
    if (url.includes('/rest/v1/workspace_members?select=user_id&workspace_id=')) {
      return jsonResponse([{ user_id: userId }])
    }
    if (url.includes('/rest/v1/workspaces?id=eq.') && init?.method === 'DELETE') return new Response(null, { status: 204 })
    if (url.includes(`/auth/v1/admin/users/${userId}`) && init?.method === 'DELETE') return new Response(null, { status: 204 })
    return new Response('not found', { status: 404 })
  })
}

function authedRequest(url: string, init: RequestInit = {}): Request {
  return new Request(url, {
    ...init,
    headers: { cookie: `ottimo_auth=${sessionToken()}`, ...(init.headers ?? {}) },
  })
}

describe('account functions', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  describe('account-get', () => {
    it('rejects unsupported methods', async () => {
      const response = await accountGet(new Request('https://ottimo.test', { method: 'POST' }))
      expect(response.status).toBe(405)
    })

    it('fails closed when Supabase configuration is missing', async () => {
      vi.stubEnv('SUPABASE_URL', '')
      vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', '')
      vi.stubEnv('SUPABASE_SECRET_KEY', '')
      const response = await accountGet(new Request('https://ottimo.test'))
      expect(response.status).toBe(503)
    })

    it('denies requests without a valid session', async () => {
      stubEnv()
      mockSupabase(() => jsonResponse({ message: 'unauthorized' }, 401))
      const response = await accountGet(authedRequest('https://ottimo.test'))
      expect(response.status).toBe(401)
    })

    it('returns the signed-in account', async () => {
      stubEnv()
      mockSupabase()
      const response = await accountGet(authedRequest('https://ottimo.test'))
      expect(response.status).toBe(200)
      const body = await response.json() as { account: { email: string; websiteCount: number; auditCount: number } }
      expect(body.account.email).toBe('owner@example.com')
      expect(body.account.websiteCount).toBe(1)
      expect(body.account.auditCount).toBe(1)
    })
  })

  describe('account-change-email', () => {
    it('rejects unsupported methods', async () => {
      const response = await accountChangeEmail(new Request('https://ottimo.test'))
      expect(response.status).toBe(405)
    })

    it('requires a new email address', async () => {
      stubEnv()
      mockSupabase()
      const response = await accountChangeEmail(authedRequest('https://ottimo.test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }))
      expect(response.status).toBe(400)
    })

    it('stages the change when the address is new', async () => {
      stubEnv()
      mockSupabase((url, init) => {
        if (url.endsWith('/auth/v1/user') && init?.method === 'PUT') {
          expect(JSON.parse(String(init.body))).toEqual({ email: 'new@example.com' })
          return jsonResponse({ id: userId, email: 'owner@example.com' })
        }
        return null
      })
      const response = await accountChangeEmail(authedRequest('https://ottimo.test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'new@example.com' }),
      }))
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ email: 'new@example.com', confirmationSent: true })
    })

    it('reports an already-registered address with 409', async () => {
      stubEnv()
      mockSupabase((url, init) => {
        if (url.endsWith('/auth/v1/user') && init?.method === 'PUT') {
          return new Response('{"msg":"A user with this email address has already been registered"}', { status: 422 })
        }
        return null
      })
      const response = await accountChangeEmail(authedRequest('https://ottimo.test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'taken@example.com' }),
      }))
      expect(response.status).toBe(409)
    })
  })

  describe('account-export', () => {
    it('rejects unsupported methods', async () => {
      const response = await accountExport(new Request('https://ottimo.test', { method: 'POST' }))
      expect(response.status).toBe(405)
    })

    it('returns the export as a downloadable JSON file', async () => {
      stubEnv()
      mockSupabase()
      const response = await accountExport(authedRequest('https://ottimo.test'))
      expect(response.status).toBe(200)
      expect(response.headers.get('content-disposition')).toMatch(/^attachment; filename="ottimo-data-export-\d{4}-\d{2}-\d{2}\.json"$/)
      const body = await response.json() as { product: string; account: { email: string }; workspaces: unknown[]; auditData: unknown[] }
      expect(body.product).toBe('Ottimo')
      expect(body.account.email).toBe('owner@example.com')
      expect(body.workspaces).toHaveLength(1)
      expect(body.auditData).toHaveLength(1)
    })
  })

  describe('account-delete', () => {
    it('rejects unsupported methods', async () => {
      const response = await accountDelete(new Request('https://ottimo.test'))
      expect(response.status).toBe(405)
    })

    it('requires the typed confirmation', async () => {
      stubEnv()
      mockSupabase()
      const response = await accountDelete(authedRequest('https://ottimo.test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }))
      expect(response.status).toBe(400)
    })

    it('refuses a confirmation that does not match the account email', async () => {
      stubEnv()
      mockSupabase()
      const response = await accountDelete(authedRequest('https://ottimo.test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirmation: 'someone-else@example.com' }),
      }))
      expect(response.status).toBe(400)
    })

    it('deletes the account and clears the session cookie on a matching confirmation', async () => {
      stubEnv()
      mockSupabase()
      const response = await accountDelete(authedRequest('https://ottimo.test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirmation: 'owner@example.com' }),
      }))
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ deleted: true })
      expect(response.headers.get('set-cookie') ?? '').toContain('Max-Age=0')
    })

    it('refuses to delete the only administrator', async () => {
      stubEnv()
      mockSupabase((url) => {
        if (url.includes('/rest/v1/account_roles?select=role')) return jsonResponse([{ role: 'admin' }])
        if (url.includes('/rest/v1/account_roles?select=user_id&role=eq.admin')) return jsonResponse([{ user_id: userId }])
        return null
      })
      const response = await accountDelete(authedRequest('https://ottimo.test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirmation: 'owner@example.com' }),
      }))
      expect(response.status).toBe(409)
    })
  })
})
