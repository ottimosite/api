import { afterEach, describe, expect, it, vi } from 'vitest'
import handler from '../../netlify/functions/auth-callback.mts'
import { completeVerifiedLifecycle } from '../../src/services/verification-lifecycle'

vi.mock('../../src/services/verification-lifecycle', () => ({
  completeVerifiedLifecycle: vi.fn().mockResolvedValue({ userId: 'user-1', tenantId: 'workspace-1' }),
}))

vi.mock('../../src/services/supabase-storage', () => ({
  createSupabaseStorageAdapter: vi.fn().mockReturnValue({}),
}))

function token(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return header + '.' + body + '.signature'
}

const futureExpiry = Math.floor(Date.now() / 1000) + 3600

function stubEnv() {
  vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
  vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'public-key')
  vi.stubEnv('SUPABASE_SECRET_KEY', 'secret-key')
}

describe('auth-callback function', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('rejects unsupported methods and missing configuration', async () => {
    expect((await handler(new Request('https://ottimo.test', { method: 'GET' }))).status).toBe(405)

    vi.stubEnv('SUPABASE_URL', '')
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', '')
    vi.stubEnv('SUPABASE_SECRET_KEY', '')
    expect((await handler(new Request('https://ottimo.test/auth-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accessToken: 'x.y.z' }),
    }))).status).toBe(503)
  })

  it('rejects requests without a usable access token', async () => {
    stubEnv()
    for (const body of ['{}', JSON.stringify({ accessToken: '' }), 'not-json']) {
      const response = await handler(new Request('https://ottimo.test/auth-callback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      }))
      expect(response.status).toBe(400)
      expect(response.headers.get('set-cookie')).toBeNull()
    }
  })

  it('validates the browser token and establishes an HttpOnly session cookie', async () => {
    stubEnv()
    const accessToken = token({ sub: 'user-1', exp: futureExpiry })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 'user-1', email_confirmed_at: '2026-09-24T22:00:00Z' }), { status: 200 }),
    )

    const response = await handler(new Request('https://ottimo.test/auth-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accessToken }),
    }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ authenticated: true })
    expect(fetchMock).toHaveBeenCalledWith('https://example.supabase.co/auth/v1/user', expect.objectContaining({
      headers: expect.objectContaining({ authorization: 'Bearer ' + accessToken }),
    }))
    expect(completeVerifiedLifecycle).toHaveBeenCalledWith('user-1', expect.anything(), expect.anything(), undefined, expect.any(Function))
    const cookie = response.headers.get('set-cookie') ?? ''
    expect(cookie).toContain('ottimo_auth=' + encodeURIComponent(accessToken))
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('Secure')
    const maxAge = Number((cookie.match(/Max-Age=(\d+)/) ?? [])[1])
    expect(maxAge).toBeGreaterThan(3500)
    expect(maxAge).toBeLessThanOrEqual(3600)
  })

  it('refuses an unconfirmed or revoked token without setting a cookie', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unauthorized', { status: 401 }))

    const response = await handler(new Request('https://ottimo.test/auth-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accessToken: token({ sub: 'user-1', exp: futureExpiry }) }),
    }))

    expect(response.status).toBe(401)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(completeVerifiedLifecycle).not.toHaveBeenCalled()
    fetchMock.mockRestore()
  })

  it('refuses a token when the workspace lifecycle cannot be completed', async () => {
    stubEnv()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 'user-1', email_confirmed_at: '2026-09-24T22:00:00Z' }), { status: 200 }),
    )
    vi.mocked(completeVerifiedLifecycle).mockRejectedValueOnce(new Error('WORKSPACE_NOT_FOUND'))

    const response = await handler(new Request('https://ottimo.test/auth-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accessToken: token({ sub: 'user-1', exp: futureExpiry }) }),
    }))

    expect(response.status).toBe(401)
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  it('reports a lifecycle storage failure with its own code instead of the token error', async () => {
    stubEnv()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 'user-1', email_confirmed_at: '2026-09-24T22:00:00Z' }), { status: 200 }),
    )
    vi.mocked(completeVerifiedLifecycle).mockImplementationOnce(async (_userId, _repository, _storage, _now, onStep) => {
      onStep?.('workspace')
      onStep?.('lifecycle-read')
      throw new Error('BlobsConsistencyError: strong consistency needs uncachedEdgeURL')
    })

    const response = await handler(new Request('https://ottimo.test/auth-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accessToken: token({ sub: 'user-1', exp: futureExpiry }) }),
    }))

    expect(response.status).toBe(401)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(await response.json()).toEqual({
      error: 'Your session is missing or has expired.',
      code: 'storage-failed',
    })
  })
})
