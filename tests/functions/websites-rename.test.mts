import { afterEach, describe, expect, it, vi } from 'vitest'

import handler from '../../netlify/functions/websites-rename.mts'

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
  return new Request('https://ottimo.test/.netlify/functions/websites-rename', {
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
 * session verification, tenant resolution, then the website lookup/update.
 */
function mockSupabase(websiteRows: unknown[] = [websiteRecord()]) {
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

    if (url.includes('/rest/v1/websites') && method === 'PATCH') {
      const body = JSON.parse(String((init as RequestInit | undefined)?.body ?? '{}')) as { name?: string }
      return new Response(JSON.stringify([{ ...websiteRecord(), name: body.name ?? 'Example' }]), { status: 200 })
    }

    return new Response('unexpected request: ' + url, { status: 500 })
  })
}

describe('websites-rename function', () => {

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('rejects unsupported methods and missing configuration', async () => {
    expect((await handler(new Request('https://ottimo.test', { method: 'GET' })))).toHaveProperty('status', 405)

    vi.stubEnv('SUPABASE_URL', '')
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', '')
    vi.stubEnv('SUPABASE_SECRET_KEY', '')

    expect((await handler(signedRequest({ websiteId: 'website-1', name: 'Renamed' })))).toHaveProperty('status', 503)
  })

  it('rejects a missing website id or an invalid name without contacting the provider', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unused', { status: 400 }))

    for (const body of [
      { websiteId: 'website-1', name: '' },
      { websiteId: 'website-1', name: '   ' },
      { websiteId: 'website-1', name: 'x'.repeat(161) },
      { websiteId: 'website-1' },
      { name: 'Renamed' },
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

    const response = await handler(signedRequest({ websiteId: 'website-1', name: 'Renamed' }))
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: { code: 'AUTHENTICATION_REQUIRED' } })
  })

  it('refuses to rename a website outside the resolved workspace', async () => {
    stubEnv()
    mockSupabase([])

    const response = await handler(signedRequest({ websiteId: 'website-2', name: 'Renamed' }))
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'WEBSITE_NOT_FOUND' } })
  })

  it('renames the website in the resolved workspace and returns the updated record', async () => {
    stubEnv()
    const fetchMock = mockSupabase()

    const response = await handler(signedRequest({ websiteId: 'website-1', name: '  Renamed  ' }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      website: {
        id: 'website-1',
        name: 'Renamed',
        url: 'https://example.com',
        createdAt: '2026-09-20T00:00:00Z',
      },
    })

    // The update is scoped to both the website id and the workspace id, and
    // only the name changes — the URL is the canonical dedupe key.
    const patched = fetchMock.mock.calls.find(call => (call[1] as RequestInit | undefined)?.method === 'PATCH')
    expect(patched?.[0]).toBe('https://example.supabase.co/rest/v1/websites?id=eq.website-1&workspace_id=eq.workspace-1')
    expect(patched?.[1]).toMatchObject({
      body: JSON.stringify({ name: 'Renamed' }),
    })
  })

})
