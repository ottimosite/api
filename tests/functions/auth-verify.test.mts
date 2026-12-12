import { afterEach, describe, expect, it, vi } from 'vitest'
import handler from '../../netlify/functions/auth-verify.mts'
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

function stubEnv() {
  vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
  vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'public-key')
  vi.stubEnv('SUPABASE_SECRET_KEY', 'secret-key')
}

function verifyResponse() {
  return new Response(JSON.stringify({
    access_token: token({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 3600 }),
    expires_in: 3600,
    user: { id: 'user-1', email_confirmed_at: '2026-09-24T22:00:00Z' },
  }), { status: 200 })
}

function formPost(tokenHash: string, type: string): Request {
  return new Request('https://ottimo.test/auth-verify', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token_hash: tokenHash, type }).toString(),
  })
}

describe('auth-verify function', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('rejects unsupported methods and missing configuration', async () => {
    expect((await handler(new Request('https://ottimo.test', { method: 'PUT' }))).status).toBe(405)
    expect((await handler(new Request('https://ottimo.test', { method: 'DELETE' }))).status).toBe(405)

    vi.stubEnv('SUPABASE_URL', '')
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', '')
    vi.stubEnv('SUPABASE_SECRET_KEY', '')
    expect((await handler(new Request('https://ottimo.test/auth-verify?token_hash=x&type=email'))).status).toBe(503)
    expect((await handler(formPost('secret-hash', 'email'))).status).toBe(503)
  })

  it('redirects a GET to the confirm page without verifying or consuming the token', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unused', { status: 400 }))

    const response = await handler(new Request('https://ottimo.test/auth-verify?token_hash=secret-hash&type=email'))

    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/auth/confirm?token_hash=secret-hash&type=email')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a GET with missing or invalid params without contacting the provider', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unused', { status: 400 }))

    for (const url of [
      'https://ottimo.test/auth-verify?type=email',
      'https://ottimo.test/auth-verify?token_hash=secret-hash',
      'https://ottimo.test/auth-verify?token_hash=secret-hash&type=password',
    ]) {
      const response = await handler(new Request(url))
      expect(response.status).toBe(303)
      expect(response.headers.get('location')).toBe('/auth/error?code=invalid-or-expired')
      expect(response.headers.get('set-cookie')).toBeNull()
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('verifies a signup token on POST and lands on the dashboard with an HttpOnly session cookie', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(verifyResponse())

    const response = await handler(formPost('secret-hash', 'signup'))

    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/app/dashboard')
    expect(response.headers.get('set-cookie')).toContain('ottimo_auth=')
    expect(response.headers.get('set-cookie')).toContain('HttpOnly')
    expect(response.headers.get('set-cookie')).toContain('Secure')
    expect(response.headers.get('set-cookie')).not.toContain('secret-hash')
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/auth/v1/verify',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ token_hash: 'secret-hash', type: 'signup' }),
      }),
    )
    expect(completeVerifiedLifecycle).toHaveBeenCalledWith(
      'user-1',
      expect.anything(),
      expect.anything(),
      undefined,
      expect.any(Function),
    )
  })

  it('verifies a magic-link token posted as JSON and lands on the dashboard', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(verifyResponse())

    const response = await handler(new Request('https://ottimo.test/auth-verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tokenHash: 'secret-hash', type: 'magiclink' }),
    }))

    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/app/dashboard')
    expect(response.headers.get('set-cookie')).toContain('ottimo_auth=')
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/auth/v1/verify',
      expect.objectContaining({
        body: JSON.stringify({ token_hash: 'secret-hash', type: 'magiclink' }),
      }),
    )
    expect(completeVerifiedLifecycle).toHaveBeenCalledWith(
      'user-1',
      expect.anything(),
      expect.anything(),
      undefined,
      expect.any(Function),
    )
  })

  it('rejects an invalid or replayed token on POST without establishing a session', async () => {
    stubEnv()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('invalid', { status: 400 }))

    const response = await handler(formPost('secret-hash', 'email'))

    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/auth/error?code=verify-failed')
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(completeVerifiedLifecycle).not.toHaveBeenCalled()
  })

  it('rejects a POST with missing params without establishing a session', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unused', { status: 400 }))

    const response = await handler(formPost('', 'email'))

    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/auth/error?code=invalid-or-expired')
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a workspace failure with its own code instead of the token error', async () => {
    stubEnv()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(verifyResponse())
    vi.mocked(completeVerifiedLifecycle).mockRejectedValueOnce(new Error('WORKSPACE_NOT_FOUND'))

    const response = await handler(formPost('secret-hash', 'signup'))

    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/auth/error?code=workspace-failed')
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  it('reports a lifecycle storage failure distinctly from an invalid token', async () => {
    // Regression test for the live failure where Supabase accepted the
    // token but completing verification threw (the blob store could not be
    // read or written), and the user only ever saw "invalid or expired".
    // The token step and the lifecycle step must not share an error code,
    // and the lifecycle step must say whether the workspace or the storage
    // is what broke.
    stubEnv()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(verifyResponse())
    const lifecycleError = new Error(
      "Netlify Blobs has failed to perform a read using strong consistency because the environment has not been configured with a 'uncachedEdgeURL' property",
    )
    lifecycleError.name = 'BlobsConsistencyError'
    vi.mocked(completeVerifiedLifecycle).mockImplementationOnce(async (_userId, _repository, _storage, _now, onStep) => {
      onStep?.('workspace')
      onStep?.('lifecycle-read')
      throw lifecycleError
    })
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const response = await handler(formPost('secret-hash', 'signup'))

    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/auth/error?code=storage-failed')
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(consoleSpy).toHaveBeenCalledWith(
      'auth-verify: completing verified lifecycle failed at step=lifecycle-read',
      expect.stringContaining('BlobsConsistencyError'),
    )
    expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('secret-hash'))
    consoleSpy.mockRestore()
  })
})
