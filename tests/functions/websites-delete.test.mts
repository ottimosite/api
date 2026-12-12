import { afterEach, describe, expect, it, vi } from 'vitest'

import handler from '../../netlify/functions/websites-delete.mts'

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
  return new Request('https://ottimo.test/.netlify/functions/websites-delete', {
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

function jobEnvelope(state: string, updatedAt: string) {
  return {
    value: {
      schemaVersion: 1,
      tenantId: 'workspace-1',
      updatedAt,
      data: {
        id: 'job-1',
        websiteId: 'website-1',
        state,
        createdAt: updatedAt,
        updatedAt,
      },
    },
  }
}

/**
 * Routes fetch by URL, as the handler makes several Supabase calls:
 * session verification, tenant resolution, the website lookup, the
 * latest-job pointer and job reads, then the delete.
 */
function mockSupabase(websiteRows: unknown[] = [websiteRecord()], job?: { state: string; updatedAt: string }) {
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

    if (url.includes('/rest/v1/websites') && method === 'GET') {
      return new Response(JSON.stringify(websiteRows), { status: 200 })
    }

    if (url.includes('/rest/v1/websites') && method === 'DELETE') {
      return new Response(null, { status: 204 })
    }

    if (url.includes('/rest/v1/tenant_state') && url.includes('latest%2Fwebsite-1')) {
      if (!job) return new Response(JSON.stringify([]), { status: 200 })
      return new Response(JSON.stringify([{
        value: {
          schemaVersion: 1,
          tenantId: 'workspace-1',
          updatedAt: new Date().toISOString(),
          data: 'job-1',
        },
      }]), { status: 200 })
    }

    if (url.includes('/rest/v1/tenant_state') && url.includes('audit-jobs%2Fjob-1')) {
      return new Response(JSON.stringify([jobEnvelope(job?.state ?? 'audit_running', job?.updatedAt ?? new Date().toISOString())]), { status: 200 })
    }

    return new Response('unexpected request: ' + url, { status: 500 })
  })
}

describe('websites-delete function', () => {

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('rejects unsupported methods and missing configuration', async () => {
    expect((await handler(new Request('https://ottimo.test', { method: 'GET' })))).toHaveProperty('status', 405)

    vi.stubEnv('SUPABASE_URL', '')
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', '')
    vi.stubEnv('SUPABASE_SECRET_KEY', '')

    expect((await handler(signedRequest({ websiteId: 'website-1' })))).toHaveProperty('status', 503)
  })

  it('rejects a missing website id without contacting the provider', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unused', { status: 400 }))

    for (const body of [{}, { websiteId: '' }, { websiteId: '   ' }]) {
      const response = await handler(signedRequest(body))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: 'INVALID_WEBSITE' } })
    }

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects an unauthenticated request', async () => {
    stubEnv()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unauthorized', { status: 401 }))

    const response = await handler(signedRequest({ websiteId: 'website-1' }))
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: { code: 'AUTHENTICATION_REQUIRED' } })
  })

  it('refuses to delete a website outside the resolved workspace', async () => {
    stubEnv()
    mockSupabase([])

    const response = await handler(signedRequest({ websiteId: 'website-2' }))
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'WEBSITE_NOT_FOUND' } })
  })

  it('refuses to delete while an audit is queued or running for the website', async () => {
    stubEnv()
    const fetchMock = mockSupabase([websiteRecord()], { state: 'audit_running', updatedAt: new Date().toISOString() })

    const response = await handler(signedRequest({ websiteId: 'website-1' }))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'AUDIT_RUNNING' } })
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/rest/v1/websites'),
      expect.objectContaining({ method: 'DELETE' }),
    )
  })

  it('deletes the website when no audit is active for it', async () => {
    stubEnv()
    const fetchMock = mockSupabase()

    const response = await handler(signedRequest({ websiteId: 'website-1' }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ deleted: true, websiteId: 'website-1' })

    // The delete is scoped to both the website id and the workspace id.
    const deleted = fetchMock.mock.calls.find(call => (call[1] as RequestInit | undefined)?.method === 'DELETE')
    expect(deleted?.[0]).toBe('https://example.supabase.co/rest/v1/websites?id=eq.website-1&workspace_id=eq.workspace-1')
  })

  it('deletes the website when the latest job is stale and will never complete', async () => {
    stubEnv()
    const fetchMock = mockSupabase([websiteRecord()], {
      state: 'audit_running',
      updatedAt: new Date(Date.now() - 11 * 60 * 1000).toISOString(),
    })

    const response = await handler(signedRequest({ websiteId: 'website-1' }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ deleted: true, websiteId: 'website-1' })
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/rest/v1/websites?id=eq.website-1'),
      expect.objectContaining({ method: 'DELETE' }),
    )
  })

})
