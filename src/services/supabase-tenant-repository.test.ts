import { describe, expect, it, vi } from 'vitest'
import { SupabaseWorkspaceRepository, assertServiceRoleKey, sqlWebsiteSource } from './supabase-tenant-repository'

function fakeKey(role: string): string {
  return 'header.' + Buffer.from(JSON.stringify({ role })).toString('base64url') + '.signature'
}

describe('Supabase service-role key check', () => {
  it('rejects an anon key used as the secret key', () => {
    expect(() => assertServiceRoleKey(fakeKey('anon'))).toThrow('SUPABASE_SECRET_KEY_NOT_SERVICE_ROLE')
    expect(() => new SupabaseWorkspaceRepository({
      url: 'https://example.supabase.co',
      secretKey: fakeKey('anon'),
    })).toThrow('SUPABASE_SECRET_KEY_NOT_SERVICE_ROLE')
  })

  it('accepts a service-role key', () => {
    expect(() => assertServiceRoleKey(fakeKey('service_role'))).not.toThrow()
    expect(() => new SupabaseWorkspaceRepository({
      url: 'https://example.supabase.co',
      secretKey: fakeKey('service_role'),
    })).not.toThrow()
  })

  it('passes non-JWT values through untouched (test fakes)', () => {
    expect(() => assertServiceRoleKey('server-secret')).not.toThrow()
  })
})

describe('Supabase workspace repository', () => {
  it('resolves a tenant only when the user has exactly one workspace', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify([{ workspace_id: 'workspace-1' }]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{
        id: 'workspace-1',
        name: 'Ottimo',
        created_by: 'user-1',
        created_at: '2026-09-23T20:00:00Z',
      }]), { status: 200 }))

    const repository = new SupabaseWorkspaceRepository({
      url: 'https://example.supabase.co',
      secretKey: 'server-secret',
    })

    await expect(repository.resolveTenant('user-1')).resolves.toBe('workspace-1')
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://example.supabase.co/rest/v1/workspace_members?select=workspace_id&user_id=eq.user-1',
      expect.objectContaining({
        headers: expect.objectContaining({
          apikey: 'server-secret',
          authorization: 'Bearer server-secret',
        }),
      }),
    )

    fetchMock.mockRestore()
  })


  it('creates the owner membership when provisioning a new workspace', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{
        id: 'workspace-1',
        name: 'Ottimo',
        created_by: 'user-1',
        created_at: '2026-09-25T20:00:00Z',
      }]), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{
        workspace_id: 'workspace-1', user_id: 'user-1', role: 'owner',
      }]), { status: 201 }))

    const repository = new SupabaseWorkspaceRepository({
      url: 'https://example.supabase.co',
      secretKey: 'server-secret',
    })

    await expect(repository.createWorkspace('user-1', 'Ottimo')).resolves.toMatchObject({ id: 'workspace-1' })
    expect(fetchMock).toHaveBeenNthCalledWith(
      4,
      'https://example.supabase.co/rest/v1/workspace_members',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ workspace_id: 'workspace-1', user_id: 'user-1', role: 'owner' }),
      }),
    )

    fetchMock.mockRestore()
  })

  it('rolls back a newly created workspace when owner membership cannot be created', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{
        id: 'workspace-1', name: 'Ottimo', created_by: 'user-1', created_at: '2026-09-25T20:00:00Z',
      }]), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }))
      .mockResolvedValueOnce(new Response('failed', { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))

    const repository = new SupabaseWorkspaceRepository({
      url: 'https://example.supabase.co',
      secretKey: 'server-secret',
    })

    await expect(repository.createWorkspace('user-1', 'Ottimo')).rejects.toThrow('WORKSPACE_MEMBERSHIP_CREATE_FAILED')
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://example.supabase.co/rest/v1/workspaces?id=eq.workspace-1',
      expect.objectContaining({ method: 'DELETE' }),
    )

    fetchMock.mockRestore()
  })

  it('lists every website for a workspace', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify([
        {
          id: 'website-1',
          workspace_id: 'workspace-1',
          name: 'Example',
          url: 'https://example.com',
          created_by: 'user-1',
          created_at: '2026-09-20T00:00:00Z',
        },
        {
          id: 'website-2',
          workspace_id: 'workspace-1',
          name: 'Second',
          url: 'https://second.test',
          created_by: 'user-1',
          created_at: '2026-09-21T00:00:00Z',
        },
      ]), { status: 200 }))

    const repository = new SupabaseWorkspaceRepository({
      url: 'https://example.supabase.co',
      secretKey: 'server-secret',
    })

    await expect(repository.listWebsites('workspace-1')).resolves.toHaveLength(2)
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/rest/v1/websites?select=id,workspace_id,name,url,created_by,created_at&workspace_id=eq.workspace-1&order=created_at.asc',
      expect.any(Object),
    )

    fetchMock.mockRestore()
  })

  it('denies a website lookup outside the resolved workspace', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify([]), { status: 200 }))

    const repository = new SupabaseWorkspaceRepository({
      url: 'https://example.supabase.co',
      secretKey: 'server-secret',
    })

    await expect(repository.findWebsite('workspace-1', 'website-2')).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/rest/v1/websites?select=id,workspace_id,name,url,created_by,created_at&id=eq.website-2&workspace_id=eq.workspace-1&limit=1',
      expect.any(Object),
    )

    fetchMock.mockRestore()
  })

  it('resolves a user with several workspaces to the earliest-created one', async () => {
    // A user can end up with more than one workspace when an earlier
    // onboarding attempt created one and a later verification ran before the
    // first lifecycle was recorded. Resolving to undefined in that case made
    // verification provision yet another workspace, so the lifecycle was
    // saved under a fresh empty tenant instead of the workspace that already
    // holds the user's website.
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { workspace_id: 'workspace-new' },
        { workspace_id: 'workspace-old' },
      ]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([
        {
          id: 'workspace-old',
          name: 'Ottimo',
          created_by: 'user-1',
          created_at: '2026-09-23T20:00:00Z',
        },
        {
          id: 'workspace-new',
          name: 'Ottimo',
          created_by: 'user-1',
          created_at: '2026-09-25T20:00:00Z',
        },
      ]), { status: 200 }))

    const repository = new SupabaseWorkspaceRepository({
      url: 'https://example.supabase.co',
      secretKey: 'server-secret',
    })

    await expect(repository.findWorkspaceForUser('user-1')).resolves.toMatchObject({ id: 'workspace-old' })
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('order=created_at.asc'),
      expect.any(Object),
    )

    fetchMock.mockRestore()
  })

  it('reuses the earliest workspace instead of provisioning another one', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { workspace_id: 'workspace-new' },
        { workspace_id: 'workspace-old' },
      ]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([
        {
          id: 'workspace-old',
          name: 'Ottimo',
          created_by: 'user-1',
          created_at: '2026-09-23T20:00:00Z',
        },
        {
          id: 'workspace-new',
          name: 'Ottimo',
          created_by: 'user-1',
          created_at: '2026-09-25T20:00:00Z',
        },
      ]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ role: 'owner' }]), { status: 200 }))

    const repository = new SupabaseWorkspaceRepository({
      url: 'https://example.supabase.co',
      secretKey: 'server-secret',
    })

    await expect(repository.createWorkspace('user-1', 'My Ottimo workspace')).resolves.toMatchObject({ id: 'workspace-old' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/rest/v1/workspaces'),
      expect.objectContaining({ method: 'POST' }),
    )

    fetchMock.mockRestore()
  })

  it('fails closed when Supabase rejects a request', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('forbidden', { status: 403 }))

    const repository = new SupabaseWorkspaceRepository({
      url: 'https://example.supabase.co',
      secretKey: 'server-secret',
    })

    await expect(repository.findWorkspaceForUser('user-1')).rejects.toThrow('SUPABASE_DATABASE_REQUEST_FAILED')

    fetchMock.mockRestore()
  })

  it('names the failing request and the provider answer in the error', async () => {
    // The 18:42 sign-in died on one of these requests and the log could not
    // say which one or why, because the error carried neither the request
    // nor the status. The next failure must name both.
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{"code":"PGRST205","message":"table not found"}', { status: 404 }))

    const repository = new SupabaseWorkspaceRepository({
      url: 'https://example.supabase.co',
      secretKey: 'server-secret',
    })

    await expect(repository.findWorkspaceForUser('user-1')).rejects.toThrow(
      'SUPABASE_DATABASE_REQUEST_FAILED: GET /rest/v1/workspace_members -> 404 {"code":"PGRST205","message":"table not found"}',
    )

    fetchMock.mockRestore()
  })

  it('stores one canonical URL spelling per website and dedupes on it', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{
        id: 'website-1',
        workspace_id: 'workspace-1',
        name: 'Example',
        url: 'https://example.com',
        created_by: 'user-1',
        created_at: '2026-09-20T00:00:00Z',
      }]), { status: 201 }))

    const repository = new SupabaseWorkspaceRepository({
      url: 'https://example.supabase.co',
      secretKey: 'server-secret',
    })

    await expect(repository.createWebsite('workspace-1', 'user-1', 'Example', 'HTTPS://Example.COM:443/'))
      .resolves.toMatchObject({ id: 'website-1', url: 'https://example.com' })
    // The dedupe lookup and the insert both use the canonical URL.
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('url=eq.https%3A%2F%2Fexample.com'),
      expect.any(Object),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://example.supabase.co/rest/v1/websites',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          workspace_id: 'workspace-1',
          name: 'Example',
          url: 'https://example.com',
          created_by: 'user-1',
        }),
      }),
    )

    fetchMock.mockRestore()
  })

  it('rejects an unparseable website URL without contacting the provider', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('unused', { status: 400 }))

    const repository = new SupabaseWorkspaceRepository({
      url: 'https://example.supabase.co',
      secretKey: 'server-secret',
    })

    await expect(repository.createWebsite('workspace-1', 'user-1', 'Example', 'not a url'))
      .rejects.toThrow('WEBSITE_URL_INVALID')
    expect(fetchMock).not.toHaveBeenCalled()

    fetchMock.mockRestore()
  })

  it('exposes SQL websites as the durable repository website source', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify([{
        id: 'website-1',
        workspace_id: 'workspace-1',
        name: 'Example',
        url: 'https://example.com',
        created_by: 'user-1',
        created_at: '2026-09-20T00:00:00Z',
      }]), { status: 200 }))

    const repository = new SupabaseWorkspaceRepository({
      url: 'https://example.supabase.co',
      secretKey: 'server-secret',
    })

    await expect(sqlWebsiteSource(repository).listWebsites({ userId: 'user-1', tenantId: 'workspace-1' }))
      .resolves.toEqual([{
        id: 'website-1',
        name: 'Example',
        url: 'https://example.com',
        createdAt: '2026-09-20T00:00:00Z',
      }])

    fetchMock.mockRestore()
  })
})
