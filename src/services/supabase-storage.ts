import type { DurableObjectStore } from './durable-storage'
import { DurableServerStorageAdapter } from './durable-storage'
import type { PersistedEnvelope } from './persistence'
import { assertServiceRoleKey } from './supabase-tenant-repository'

export interface SupabaseStorageConfig {
  url: string
  secretKey: string
}

const TABLE = 'tenant_state'

// Durable tenant state (lifecycle, websites, audits, audit jobs) lives in
// Supabase, next to the users and workspaces it belongs to. It used to live
// in Netlify Blobs, but the Blobs context is not injected into the Netlify
// Functions runtime, so every lifecycle read/write failed before any network
// call and no record was ever persisted for the site — sign-in verified the
// token and then always failed at workspace setup. Supabase is reachable
// from Functions with the same service-role key the workspace repository
// already uses, so this needs no new environment variables.
//
// The table is service-role only: row level security is on and no policies
// grant anon or authenticated access. The functions call PostgREST with the
// secret key, which bypasses RLS. See
// supabase/migrations/20261207190000_tenant_state.sql.
export class SupabaseObjectStore implements DurableObjectStore {
  constructor(private readonly config: SupabaseStorageConfig) {
    assertServiceRoleKey(config.secretKey)
  }

  async get<T>(key: string): Promise<T | null> {
    const rows = await this.request<Array<{ value: T }>>(
      '/rest/v1/' + TABLE + '?select=value&storage_key=eq.' + encodeURIComponent(key),
    )
    return rows[0] ? rows[0].value : null
  }

  async set<T>(key: string, value: T): Promise<void> {
    // The only writer is DurableServerStorageAdapter, which always stores a
    // validated envelope carrying the workspace id and an updated timestamp.
    const envelope = value as Partial<PersistedEnvelope<unknown>>
    const tenantId = typeof envelope?.tenantId === 'string' && envelope.tenantId ? envelope.tenantId : ''
    if (!tenantId) throw new Error('INVALID_STORAGE_ENVELOPE')
    const updatedAt =
      typeof envelope.updatedAt === 'string' && Number.isFinite(new Date(envelope.updatedAt).getTime())
        ? envelope.updatedAt
        : new Date().toISOString()

    await this.request<Array<{ storage_key: string }>>('/rest/v1/' + TABLE + '?on_conflict=storage_key', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify({
        storage_key: key,
        tenant_id: tenantId,
        value,
        updated_at: updatedAt,
      }),
    })
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    // Include the request and the provider's answer in the error: a bare
    // SUPABASE_DATABASE_REQUEST_FAILED hid the failing workspace request for
    // a whole day (the 18:42 sign-in died on one of these calls and the log
    // could not say which request or why). The body is provider diagnostics
    // (PostgREST code/message), truncated; it never contains credentials.
    const method = init.method ?? 'GET'
    const response = await fetch(this.config.url.replace(/\/+$/, '') + path, {
      ...init,
      headers: {
        apikey: this.config.secretKey,
        authorization: 'Bearer ' + this.config.secretKey,
        accept: 'application/json',
        'content-type': 'application/json',
        ...init.headers,
      },
    })
    if (!response.ok) {
      throw new Error(
        `SUPABASE_DATABASE_REQUEST_FAILED: ${method} ${path.split('?')[0]} -> ${response.status} ${await response.text().then(text => text.slice(0, 200)).catch(() => '')}`,
      )
    }
    return await response.json() as T
  }
}

export function createSupabaseStorageAdapter(config: SupabaseStorageConfig): DurableServerStorageAdapter {
  return new DurableServerStorageAdapter(new SupabaseObjectStore(config))
}
