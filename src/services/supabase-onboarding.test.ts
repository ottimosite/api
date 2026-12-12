import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanupExpiredUnconfirmedUsers, startOnboarding } from './supabase-onboarding'
import { SupabaseWorkspaceRepository } from './supabase-tenant-repository'
import type { ServerStorageAdapter } from './persistence'

function storage(): ServerStorageAdapter {
  const values = new Map<string, unknown>()
  return {
    async read<T>(key: string) {
      return values.get(key) as never as { schemaVersion: 1; tenantId: string; updatedAt: string; data: T } | undefined
    },
    async write<T>(key: string, value: { schemaVersion: 1; tenantId: string; updatedAt: string; data: T }) {
      values.set(key, value)
    },
  }
}

describe('startOnboarding', () => {
  afterEach(() => vi.restoreAllMocks())

  it('creates the user, workspace, website and pending lifecycle before sending verification', async () => {
    vi.spyOn(SupabaseWorkspaceRepository.prototype, 'createWorkspace').mockResolvedValue({
      id: 'workspace-1', name: 'My Ottimo workspace', createdBy: 'user-1', createdAt: '2026-09-25T20:00:00Z',
    })
    vi.spyOn(SupabaseWorkspaceRepository.prototype, 'createWebsite').mockResolvedValue({
      id: 'website-1', workspaceId: 'workspace-1', name: 'example.com', url: 'https://example.com',
      createdBy: 'user-1', createdAt: '2026-09-25T20:00:00Z',
    })

    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'user-1' }), { status: 201 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))

    const result = await startOnboarding(
      { url: 'https://example.supabase.co', publishableKey: 'publishable', secretKey: 'secret' },
      { email: 'Person@example.com', websiteUrl: 'example.com', rateLimitKey: 'ip-1' },
      storage(),
      { allowAll: async () => true },
    )

    expect(result).toMatchObject({ accepted: true, created: true, tenantId: 'workspace-1', websiteId: 'website-1' })
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://example.supabase.co/auth/v1/admin/users',
      expect.objectContaining({ headers: expect.objectContaining({ apikey: 'secret', authorization: 'Bearer secret' }) }),
    )
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://example.supabase.co/auth/v1/otp',
      expect.objectContaining({
        body: JSON.stringify({ email: 'person@example.com', create_user: true }),
      }),
    )
  })

  it('keeps existing-account responses opaque while using the passwordless email path', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('already exists', { status: 422 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))

    const result = await startOnboarding(
      { url: 'https://example.supabase.co', publishableKey: 'publishable', secretKey: 'secret' },
      { email: 'person@example.com', websiteUrl: 'https://example.com', rateLimitKey: 'ip-2' },
      storage(),
      { allowAll: async () => true },
    )

    expect(result).toEqual({ accepted: true, created: false })
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://example.supabase.co/auth/v1/otp',
      expect.any(Object),
    )
  })

  it('rate-limits by IP and email before privileged provider requests', async () => {
    const limiter = { allowAll: vi.fn().mockResolvedValue(false) }
    const fetchMock = vi.spyOn(globalThis, 'fetch')

    await expect(startOnboarding(
      { url: 'https://example.supabase.co', publishableKey: 'publishable', secretKey: 'secret' },
      { email: 'person@example.com', websiteUrl: 'https://example.com', rateLimitKey: 'ip-default-limit' },
      storage(),
      limiter,
    )).rejects.toThrow('ONBOARDING_RATE_LIMITED')

    expect(limiter.allowAll).toHaveBeenCalledWith([
      { bucket: 'auth-ip', key: 'ip-default-limit', maxRequests: 5, windowSeconds: 600 },
      { bucket: 'auth-email', key: 'person@example.com', maxRequests: 5, windowSeconds: 600 },
    ])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('deletes only expired unconfirmed users in the TTL cleanup', async () => {
    const calls: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.includes('/auth/v1/admin/users?')) {
        return new Response(JSON.stringify({ users: [
          { id: 'stale-1', created_at: '2026-11-01T00:00:00Z', email_confirmed_at: null, last_sign_in_at: null },
          { id: 'fresh-1', created_at: '2026-12-10T00:00:00Z', email_confirmed_at: null, last_sign_in_at: null },
          { id: 'confirmed-1', created_at: '2026-11-01T00:00:00Z', email_confirmed_at: '2026-11-02T00:00:00Z', last_sign_in_at: null },
        ] }), { status: 200 })
      }
      if (url.includes('/rest/v1/workspace_members?select=workspace_id')) {
        return new Response(JSON.stringify([{ workspace_id: 'ws-1' }]), { status: 200 })
      }
      if (url.includes('/rest/v1/workspace_members?select=user_id')) {
        return new Response(JSON.stringify([{ user_id: 'stale-1' }]), { status: 200 })
      }
      return new Response(null, { status: 204 })
    })

    const deleted = await cleanupExpiredUnconfirmedUsers(
      { url: 'https://example.supabase.co', publishableKey: 'publishable', secretKey: 'secret' },
      new Date('2026-12-11T00:00:00Z'),
    )

    expect(deleted).toBe(1)
    expect(calls.some(call => call.includes('DELETE') && call.includes('/admin/users/stale-1'))).toBe(true)
    expect(calls.some(call => call.includes('fresh-1') || call.includes('confirmed-1'))).toBe(false)
  })

  it('fails closed when the authentication provider is unavailable', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('unavailable', { status: 503 }))

    await expect(startOnboarding(
      { url: 'https://example.supabase.co', publishableKey: 'publishable', secretKey: 'secret' },
      { email: 'person@example.com', websiteUrl: 'https://example.com', rateLimitKey: 'ip-3' },
      storage(),
      { allowAll: async () => true },
    )).rejects.toThrow('ONBOARDING_PROVIDER_UNAVAILABLE')
  })
})
