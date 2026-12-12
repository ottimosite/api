import { describe, expect, it, vi, afterEach } from 'vitest'
import { AccountSelfError, SupabaseSelfAccountService } from './supabase-account-self'

const config = { url: 'https://example.supabase.co', secretKey: 'service-role-key', publishableKey: 'publishable-key' }
const userId = '11111111-1111-4111-8111-111111111111'
const workspaceId = '22222222-2222-4222-8222-222222222222'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function mockFetch(handler: (url: string, init?: RequestInit) => Response): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    return handler(url, init)
  })
}

function adminUser(email = 'owner@example.com'): Record<string, unknown> {
  return {
    id: userId,
    email,
    email_confirmed_at: '2026-09-23T19:00:00Z',
    created_at: '2026-09-23T18:00:00Z',
    last_sign_in_at: new Date().toISOString(),
  }
}

function baseRoutes(url: string, init?: RequestInit): Response | null {
  if (url.includes('/rest/v1/rpc/consume_rate_limit')) return jsonResponse(true)
  if (url.includes(`/auth/v1/admin/users/${userId}`) && (!init?.method || init.method === 'GET')) {
    return jsonResponse(adminUser())
  }
  if (url.includes('/rest/v1/account_roles?select=role')) {
    return jsonResponse([{ role: 'client' }])
  }
  if (url.includes('/rest/v1/workspace_members?select=workspace_id,user_id,role,created_at')) {
    return jsonResponse([{ workspace_id: workspaceId, user_id: userId, role: 'owner', created_at: '2026-09-23T18:00:00Z' }])
  }
  if (url.includes('/rest/v1/workspaces?select=id,name,created_by,created_at')) {
    return jsonResponse([{ id: workspaceId, name: 'Owner workspace', created_by: userId, created_at: '2026-09-23T18:00:00Z' }])
  }
  if (url.includes('/rest/v1/websites?select=id&workspace_id=')) {
    return jsonResponse([{ id: 'site-1' }, { id: 'site-2' }])
  }
  if (url.includes('/rest/v1/tenant_state?select=storage_key,value,created_at,updated_at')) {
    return jsonResponse([{
      storage_key: `tenant/${workspaceId}/lifecycle`,
      value: { schemaVersion: 1, tenantId: workspaceId, updatedAt: '2026-09-23T19:00:00Z', data: { account: 'verified' } },
      created_at: '2026-09-23T19:00:00Z',
      updated_at: '2026-09-23T19:00:00Z',
    }])
  }
  if (url.includes('/rest/v1/websites?select=id,name,url,created_at')) {
    return jsonResponse([{ id: 'site-1', name: 'Example', url: 'https://example.com', created_at: '2026-09-23T18:30:00Z' }])
  }
  if (url.includes('/rest/v1/workspace_members?select=user_id&workspace_id=')) {
    return jsonResponse([{ user_id: userId }])
  }
  if (url.includes('/rest/v1/workspaces?id=eq.') && init?.method === 'DELETE') {
    return new Response(null, { status: 204 })
  }
  if (url.includes(`/auth/v1/admin/users/${userId}`) && init?.method === 'DELETE') {
    return new Response(null, { status: 204 })
  }
  return null
}

describe('self-service account', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns the account summary for the signed-in user', async () => {
    mockFetch(url => {
      if (url.includes('/rest/v1/tenant_state?select=value&storage_key=eq.')) {
        return jsonResponse([{ value: { schemaVersion: 1, tenantId: workspaceId, updatedAt: '2026-09-23T19:00:00Z', data: [{ id: 'audit-1' }, { id: 'audit-2' }] } }])
      }
      return baseRoutes(url) ?? new Response('not found', { status: 404 })
    })
    const service = new SupabaseSelfAccountService(config)

    const account = await service.getAccount(userId)

    expect(account).toEqual({
      userId,
      email: 'owner@example.com',
      emailConfirmedAt: '2026-09-23T19:00:00Z',
      createdAt: '2026-09-23T18:00:00Z',
      lastSignInAt: expect.any(String),
      role: 'client',
      workspace: { id: workspaceId, name: 'Owner workspace' },
      websiteCount: 2,
      auditCount: 2,
    })
  })

  it('reports a missing account instead of an empty summary', async () => {
    mockFetch(() => new Response('{"msg":"User not found"}', { status: 404 }))
    const service = new SupabaseSelfAccountService(config)

    await expect(service.getAccount(userId)).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' })
  })

  it('rejects an invalid new email before calling Supabase', async () => {
    const fetchMock = mockFetch(() => jsonResponse(adminUser()))
    const service = new SupabaseSelfAccountService(config)

    await expect(service.requestEmailChange(userId, 'not-an-email', 'user-token')).rejects.toMatchObject({ code: 'EMAIL_INVALID' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects changing to the address the account already has', async () => {
    mockFetch(url => baseRoutes(url) ?? new Response('not found', { status: 404 }))
    const service = new SupabaseSelfAccountService(config)

    await expect(service.requestEmailChange(userId, 'OWNER@example.com', 'user-token')).rejects.toMatchObject({ code: 'EMAIL_UNCHANGED' })
  })

  it('rate-limits email changes per account', async () => {
    mockFetch(url => baseRoutes(url) ?? new Response('not found', { status: 404 }))
    const service = new SupabaseSelfAccountService(config, { allowAll: async () => false } as never)

    await expect(service.requestEmailChange(userId, 'new@example.com', 'user-token')).rejects.toMatchObject({ code: 'EMAIL_CHANGE_RATE_LIMITED' })
  })

  it('stages an email change and reports the confirmation as sent', async () => {
    const putMock = mockFetch((url, init) => {
      // F1: the change must go through the user's own token, never the
      // Admin API (which applies it instantly with no confirmation).
      if (url.endsWith('/auth/v1/user') && init?.method === 'PUT') {
        expect(JSON.parse(String(init.body))).toEqual({ email: 'new@example.com' })
        expect((init.headers as Record<string, string>).authorization).toBe('Bearer user-token')
        return jsonResponse(adminUser('owner@example.com'))
      }
      if (url.includes('/auth/v1/admin/users/') && init?.method === 'PUT') {
        throw new Error('email change must not use the Admin API')
      }
      return baseRoutes(url, init) ?? new Response('not found', { status: 404 })
    })
    const service = new SupabaseSelfAccountService(config)

    await expect(service.requestEmailChange(userId, 'new@example.com', 'user-token')).resolves.toEqual({
      email: 'new@example.com',
      confirmationSent: true,
    })
    expect(putMock).toHaveBeenCalled()
  })

  it('reports an already-registered address instead of a generic failure', async () => {
    mockFetch((url, init) => {
      if (url.endsWith('/auth/v1/user') && init?.method === 'PUT') {
        return new Response('{"msg":"A user with this email address has already been registered"}', { status: 422 })
      }
      return baseRoutes(url, init) ?? new Response('not found', { status: 404 })
    })
    const service = new SupabaseSelfAccountService(config)

    await expect(service.requestEmailChange(userId, 'taken@example.com', 'user-token')).rejects.toMatchObject({ code: 'EMAIL_TAKEN' })
  })

  it('requires a fresh sign-in for email change, export and delete', async () => {
    mockFetch((url, init) => {
      if (url.includes(`/auth/v1/admin/users/${userId}`) && (!init?.method || init.method === 'GET')) {
        return jsonResponse({ ...adminUser(), last_sign_in_at: '2026-12-01T20:00:00Z' })
      }
      return baseRoutes(url, init) ?? new Response('not found', { status: 404 })
    })
    const service = new SupabaseSelfAccountService(config)

    await expect(service.requestEmailChange(userId, 'new@example.com', 'user-token'))
      .rejects.toMatchObject({ code: 'REAUTH_REQUIRED' })
    await expect(service.exportAccountData(userId)).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' })
    await expect(service.deleteAccount(userId)).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' })
  })

  it('exports the account, workspaces, websites and stored audit data', async () => {
    mockFetch(url => baseRoutes(url) ?? new Response('not found', { status: 404 }))
    const service = new SupabaseSelfAccountService(config)

    const exported = await service.exportAccountData(userId)

    expect(exported.product).toBe('Ottimo')
    expect(exported.account.email).toBe('owner@example.com')
    expect(exported.workspaces).toHaveLength(1)
    expect(exported.workspaces[0]?.websites).toHaveLength(1)
    expect(exported.auditData).toHaveLength(1)
    expect(exported.auditData[0]?.storageKey).toBe(`tenant/${workspaceId}/lifecycle`)
  })

  it('deletes sole-member workspaces and then the auth user', async () => {
    const calls: string[] = []
    mockFetch((url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      return baseRoutes(url, init) ?? new Response('not found', { status: 404 })
    })
    const service = new SupabaseSelfAccountService(config)

    await expect(service.deleteAccount(userId)).resolves.toEqual({ deleted: true })
    expect(calls.some(call => call.startsWith(`DELETE https://example.supabase.co/rest/v1/workspaces?id=eq.${workspaceId}`))).toBe(true)
    expect(calls.some(call => call.startsWith(`DELETE https://example.supabase.co/auth/v1/admin/users/${userId}`))).toBe(true)
  })

  it('refuses to delete the only administrator', async () => {
    mockFetch(url => {
      if (url.includes('/rest/v1/account_roles?select=role')) return jsonResponse([{ role: 'admin' }])
      if (url.includes('/rest/v1/account_roles?select=user_id&role=eq.admin')) return jsonResponse([{ user_id: userId }])
      return baseRoutes(url) ?? new Response('not found', { status: 404 })
    })
    const service = new SupabaseSelfAccountService(config)

    await expect(service.deleteAccount(userId)).rejects.toMatchObject({ code: 'LAST_ADMIN' })
  })

  it('refuses to delete an account that shares a workspace', async () => {
    mockFetch(url => {
      if (url.includes('/rest/v1/workspace_members?select=user_id&workspace_id=')) {
        return jsonResponse([{ user_id: userId }, { user_id: '99999999-9999-4999-8999-999999999999' }])
      }
      return baseRoutes(url) ?? new Response('not found', { status: 404 })
    })
    const service = new SupabaseSelfAccountService(config)

    await expect(service.deleteAccount(userId)).rejects.toMatchObject({ code: 'ACCOUNT_SHARED_WORKSPACE' })
  })
})
