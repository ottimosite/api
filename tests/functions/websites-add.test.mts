import { afterEach, describe, expect, it, vi } from 'vitest'
import handler from '../../netlify/functions/websites-add.mts'
import { STORAGE_SCHEMA_VERSION, type ServerStorageAdapter } from '../../src/services/persistence'
import { billingKey } from '../../src/services/billing-plans'

const { storageValues } = vi.hoisted(() => ({ storageValues: new Map<string, unknown>() }))

/**
 * The handler reads the workspace's billing record through the real
 * DurableServerStorageAdapter over this in-memory map — the same pattern
 * as audit-start.test.mts. Without it the real Supabase store would be
 * called and every test would fail on the unmocked tenant_state request.
 */
vi.mock('../../src/services/supabase-storage', async () => {
  const { DurableServerStorageAdapter } = await import('../../src/services/durable-storage')
  return {
    createSupabaseStorageAdapter: (): ServerStorageAdapter =>
      new DurableServerStorageAdapter({
        async get<T>(key: string): Promise<T | null> {
          return (storageValues.get(key) as T | undefined) ?? null
        },
        async set<T>(key: string, value: T): Promise<void> {
          storageValues.set(key, value)
        },
      }),
  }
})

function seedBilling(record: Record<string, unknown>) {
  storageValues.set(billingKey('workspace-1'), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt: '2026-12-09T14:00:00.000Z',
    data: record,
  })
}

function token(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return header + '.' + body + '.signature'
}

function stubEnv() {
  vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
  vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'public-key')
  vi.stubEnv('SUPABASE_SECRET_KEY', 'secret-key')
}

function signedRequest(body: unknown): Request {
  return new Request('https://ottimo.test/.netlify/functions/websites-add', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: 'ottimo_auth=' + encodeURIComponent(token({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 3600 })),
    },
    body: JSON.stringify(body),
  })
}

function userResponse() {
  return new Response(JSON.stringify({ id: 'user-1', email_confirmed_at: '2026-09-24T22:00:00Z' }), { status: 200 })
}

function workspaceRecord() {
  return {
    id: 'workspace-1',
    name: 'My Ottimo workspace',
    created_by: 'user-1',
    created_at: '2026-09-20T00:00:00Z',
  }
}

function websiteRecord() {
  return {
    id: 'website-1',
    workspace_id: 'workspace-1',
    name: 'Example',
    url: 'https://example.com',
    created_by: 'user-1',
    created_at: '2026-09-20T00:00:00Z',
  }
}

/**
 * Routes fetch by URL, as the handler makes several Supabase calls:
 * session verification, tenant resolution, then the website list,
 * dedupe lookup and insert.
 */
function mockSupabase(dedupe: unknown[] = [], list: unknown[] = []) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    const method = (init as RequestInit | undefined)?.method ?? 'GET'
    if (url.includes('/auth/v1/user')) return userResponse()
    if (url.includes('/rest/v1/workspace_members?select=workspace_id')) {
      return new Response(JSON.stringify([{ workspace_id: 'workspace-1' }]), { status: 200 })
    }
    if (url.includes('/rest/v1/workspaces?select=')) {
      return new Response(JSON.stringify([workspaceRecord()]), { status: 200 })
    }
    if (url.includes('/rest/v1/websites') && method === 'GET' && url.includes('url=eq.')) {
      return new Response(JSON.stringify(dedupe), { status: 200 })
    }
    // The workspace website list (M6 site cap): the dedupe lookup also
    // carries workspace_id=eq., so it matches first.
    if (url.includes('/rest/v1/websites') && method === 'GET') {
      return new Response(JSON.stringify(list), { status: 200 })
    }
    if (url.includes('/rest/v1/websites') && method === 'POST') {
      return new Response(JSON.stringify([websiteRecord()]), { status: 201 })
    }
    return new Response('unexpected request: ' + url, { status: 500 })
  })
}

describe('websites-add function', () => {
  afterEach(() => {
    storageValues.clear()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('rejects unsupported methods and missing configuration', async () => {
    expect((await handler(new Request('https://ottimo.test', { method: 'GET' })))).toHaveProperty('status', 405)

    vi.stubEnv('SUPABASE_URL', '')
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', '')
    vi.stubEnv('SUPABASE_SECRET_KEY', '')
    expect((await handler(signedRequest({ name: 'Example', url: 'https://example.com' })))).toHaveProperty('status', 503)
  })

  it('rejects a missing name or an invalid URL without contacting the provider', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unused', { status: 400 }))

    for (const body of [
      { name: '', url: 'https://example.com' },
      { name: 'Example', url: 'not a url' },
      { name: 'Example', url: '' },
      { url: 'https://example.com' },
    ]) {
      const response = await handler(signedRequest(body))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: 'INVALID_WEBSITE' } })
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects an unauthenticated request', async () => {
    stubEnv()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unauthorized', { status: 401 }))

    const response = await handler(signedRequest({ name: 'Example', url: 'https://example.com' }))
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: { code: 'AUTHENTICATION_REQUIRED' } })
  })

  it('creates the website in the resolved workspace, canonicalising the URL', async () => {
    stubEnv()
    const fetchMock = mockSupabase()

    const response = await handler(signedRequest({ name: 'Example', url: 'HTTPS://Example.COM:443/' }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      website: {
        id: 'website-1',
        name: 'Example',
        url: 'https://example.com',
        createdAt: '2026-09-20T00:00:00Z',
      },
    })

    // The dedupe lookup and the insert both use the canonical URL.
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('url=eq.https%3A%2F%2Fexample.com'),
      expect.any(Object),
    )
    const posted = fetchMock.mock.calls.find(call => String(call[0]).endsWith('/rest/v1/websites'))
    expect(posted?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({
        workspace_id: 'workspace-1',
        name: 'Example',
        url: 'https://example.com',
        created_by: 'user-1',
      }),
    })
  })

  it('returns the existing record when the canonical URL is already in the workspace', async () => {
    stubEnv()
    const fetchMock = mockSupabase([websiteRecord()])

    const response = await handler(signedRequest({ name: 'Example', url: 'https://example.com/' }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ website: { id: 'website-1' } })
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/rest/v1/websites'),
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('refuses a second website (M6 site cap: 1 per workspace on the free tier)', async () => {
    stubEnv()
    const fetchMock = mockSupabase([], [websiteRecord()])

    const response = await handler(signedRequest({ name: 'Other', url: 'https://other.example' }))
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({
      error: {
        code: 'WEBSITE_LIMIT_REACHED',
        message: 'You can add up to 1 website per workspace. This workspace already has 1 website.',
      },
    })
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/rest/v1/websites'),
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('returns the existing record when the URL is already the workspace’s one website (M6: a duplicate is not a second site)', async () => {
    stubEnv()
    const fetchMock = mockSupabase([], [websiteRecord()])

    const response = await handler(signedRequest({ name: 'Example', url: 'https://example.com/' }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ website: { id: 'website-1' } })
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/rest/v1/websites'),
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('allows a second website on the Partner plan (M5: 3 sites)', async () => {
    stubEnv()
    mockSupabase([], [websiteRecord()])
    seedBilling({
      plan: 'partner',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      status: 'active',
      updatedAt: '2026-12-09T14:00:00.000Z',
    })

    const response = await handler(signedRequest({ name: 'Other', url: 'https://other.example' }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ website: { id: 'website-1' } })
  })

  it('refuses a fourth website on the Partner plan (M5: 3 sites)', async () => {
    stubEnv()
    const fetchMock = mockSupabase([], [websiteRecord(), websiteRecord(), websiteRecord()])
    seedBilling({
      plan: 'partner',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      status: 'active',
      updatedAt: '2026-12-09T14:00:00.000Z',
    })

    const response = await handler(signedRequest({ name: 'Fourth', url: 'https://fourth.example' }))
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({
      error: {
        code: 'WEBSITE_LIMIT_REACHED',
        message: 'You can add up to 3 websites per workspace. This workspace already has 3 websites.',
      },
    })
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/rest/v1/websites'),
      expect.objectContaining({ method: 'POST' }),
    )
  })
})
