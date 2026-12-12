import { afterEach, describe, expect, it, vi } from 'vitest'
import { DurableServerStorageAdapter } from './durable-storage'
import { createSupabaseStorageAdapter, SupabaseObjectStore } from './supabase-storage'
import { completeVerifiedLifecycle } from './verification-lifecycle'
import { initialLifecycle } from './account-lifecycle'

const config = { url: 'https://example.supabase.co', secretKey: 'server-secret' }

function fakeKey(role: string): string {
  return 'header.' + Buffer.from(JSON.stringify({ role })).toString('base64url') + '.signature'
}

const lifecycleEnvelope = {
  schemaVersion: 1,
  tenantId: 'workspace-1',
  updatedAt: '2026-12-07T18:00:00.000Z',
  data: initialLifecycle('2026-12-07T18:00:00.000Z'),
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

describe('Supabase tenant state store', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('rejects an anon key used as the secret key', () => {
    expect(() => new SupabaseObjectStore({
      url: config.url,
      secretKey: fakeKey('anon'),
    })).toThrow('SUPABASE_SECRET_KEY_NOT_SERVICE_ROLE')
    expect(() => new SupabaseObjectStore({
      url: config.url,
      secretKey: fakeKey('service_role'),
    })).not.toThrow()
  })

  it('returns null when no row exists for the key', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse([]))
    const store = new SupabaseObjectStore(config)

    await expect(store.get('tenant/workspace-1/lifecycle')).resolves.toBeNull()
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/rest/v1/tenant_state?select=value&storage_key=eq.tenant%2Fworkspace-1%2Flifecycle',
      expect.objectContaining({
        headers: expect.objectContaining({
          apikey: 'server-secret',
          authorization: 'Bearer server-secret',
        }),
      }),
    )
  })

  it('returns the stored envelope value when a row exists', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse([{ value: lifecycleEnvelope }]))
    const store = new SupabaseObjectStore(config)

    await expect(store.get('tenant/workspace-1/lifecycle')).resolves.toEqual(lifecycleEnvelope)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('upserts the envelope on the storage key', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse([{ storage_key: 'tenant/workspace-1/lifecycle' }], 201))
    const store = new SupabaseObjectStore(config)

    await store.set('tenant/workspace-1/lifecycle', lifecycleEnvelope)
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.supabase.co/rest/v1/tenant_state?on_conflict=storage_key',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Prefer: 'resolution=merge-duplicates,return=representation',
        }),
        body: JSON.stringify({
          storage_key: 'tenant/workspace-1/lifecycle',
          tenant_id: 'workspace-1',
          value: lifecycleEnvelope,
          updated_at: '2026-12-07T18:00:00.000Z',
        }),
      }),
    )
  })

  it('rejects a write with no workspace id instead of sending it', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const store = new SupabaseObjectStore(config)

    await expect(store.set('tenant/workspace-1/lifecycle', { data: {} })).rejects
      .toThrow('INVALID_STORAGE_ENVELOPE')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('throws a Supabase database error naming the request when a read fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('{"code":"PGRST205","message":"table not found"}', { status: 404 }),
    )
    const store = new SupabaseObjectStore(config)

    await expect(store.get('tenant/workspace-1/lifecycle')).rejects.toThrow(
      'SUPABASE_DATABASE_REQUEST_FAILED: GET /rest/v1/tenant_state -> 404 {"code":"PGRST205","message":"table not found"}',
    )
  })

  it('throws a Supabase database error naming the request when a write fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('failed', { status: 500 }))
    const store = new SupabaseObjectStore(config)

    await expect(store.set('tenant/workspace-1/lifecycle', lifecycleEnvelope)).rejects
      .toThrow('SUPABASE_DATABASE_REQUEST_FAILED: POST /rest/v1/tenant_state -> 500 failed')
  })
})

describe('verified lifecycle through the Supabase-backed adapter', () => {
  it('saves and re-reads the verified lifecycle without Netlify Blobs', async () => {
    // In-memory stand-in for the tenant_state table, answering the same
    // PostgREST requests the store sends. The adapter, the store, the
    // request shapes and the lifecycle code are all real here; only the
    // database itself is faked. A live check against the hosted project is
    // still needed once the migration has been applied.
    const rows = new Map<string, unknown>()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/rest/v1/tenant_state' && (!init || !init.method || init.method === 'GET')) {
        const key = url.searchParams.get('storage_key')?.replace(/^eq\./, '') ?? ''
        const value = rows.get(key)
        return jsonResponse(value === undefined ? [] : [{ value }])
      }
      if (url.pathname === '/rest/v1/tenant_state' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { storage_key: string; value: unknown }
        rows.set(body.storage_key, body.value)
        return jsonResponse([{ storage_key: body.storage_key }], 201)
      }
      throw new Error('unexpected request: ' + String(input))
    })

    const adapter = createSupabaseStorageAdapter(config)
    const workspace = {
      id: 'workspace-1',
      name: 'My Ottimo workspace',
      createdBy: 'user-1',
      createdAt: '2026-12-07T18:00:00Z',
    }
    const workspaceRepository = {
      findWorkspaceForUser: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue(workspace),
      createWorkspace: vi.fn().mockResolvedValue(workspace),
      findWebsite: vi.fn(),
      listWebsites: vi.fn(),
      createWebsite: vi.fn(),
      deleteWebsite: vi.fn(),
      renameWebsite: vi.fn(),
    }

    const principal = await completeVerifiedLifecycle('user-1', workspaceRepository, adapter)
    expect(principal).toEqual({ userId: 'user-1', tenantId: 'workspace-1' })

    // The lifecycle was written to Supabase and reads back as verified, so a
    // second completion for the same user returns the same principal without
    // provisioning another workspace.
    const again = await completeVerifiedLifecycle('user-1', workspaceRepository, adapter)
    expect(again).toEqual({ userId: 'user-1', tenantId: 'workspace-1' })
    expect(workspaceRepository.createWorkspace).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalled()
  })
})
