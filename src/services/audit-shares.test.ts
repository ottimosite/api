import { describe, expect, it } from 'vitest'
import { DurableServerStorageAdapter, type DurableObjectStore } from './durable-storage'
import { STORAGE_SCHEMA_VERSION, type ServerStorageAdapter } from './persistence'
import {
  SHARE_TTL_MS,
  auditSharePointerKey,
  createShare,
  getShareStatus,
  readSharedAudit,
  resolveShare,
  revokeShare,
  shareKey,
  tenantAuditsKey,
} from './audit-shares'
import type { Audit } from '@ottimo/contracts'

class MemoryStore implements DurableObjectStore {
  private readonly values = new Map<string, unknown>()

  async get<T>(key: string): Promise<T | null> {
    return (this.values.get(key) as T | undefined) ?? null
  }

  async set<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value)
  }
}

function testAdapter(): { adapter: ServerStorageAdapter; store: MemoryStore } {
  const store = new MemoryStore()
  return { adapter: new DurableServerStorageAdapter(store), store }
}

const NOW = new Date('2026-12-09T11:00:00.000Z')

function testAudit(id: string, websiteId: string): Audit {
  return {
    id,
    websiteId,
    url: 'https://example.com',
    createdAt: '2026-12-09T10:00:00.000Z',
    durationMs: 1000,
    scores: [],
    issues: [],
  }
}

async function seedAudits(adapter: ServerStorageAdapter, tenantId: string, audits: Audit[]) {
  await adapter.write(tenantAuditsKey(tenantId), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId,
    updatedAt: NOW.toISOString(),
    data: audits,
  })
}

describe('audit shares', () => {
  it('creates a share that resolves to the audit tenant and id', async () => {
    const { adapter } = testAdapter()
    const created = await createShare(adapter, 'tenant-a', 'audit-1', NOW)

    expect(created.token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(created.expiresAt).toBe(new Date(NOW.getTime() + SHARE_TTL_MS).toISOString())
    await expect(resolveShare(adapter, created.token, NOW)).resolves.toEqual({ tenantId: 'tenant-a', auditId: 'audit-1' })
  })

  it('writes both the share record and the owner pointer', async () => {
    const { adapter, store } = testAdapter()
    const created = await createShare(adapter, 'tenant-a', 'audit-1', NOW)

    const share = await store.get(shareKey(created.token)) as { data: { tenantId: string; auditId: string } } | null
    expect(share?.data).toMatchObject({ tenantId: 'tenant-a', auditId: 'audit-1' })
    const pointer = await store.get(auditSharePointerKey('tenant-a', 'audit-1')) as { data: { token: string } } | null
    expect(pointer?.data.token).toBe(created.token)
  })

  it('resolves nothing for an unknown token', async () => {
    const { adapter } = testAdapter()
    await expect(resolveShare(adapter, 'no-such-token', NOW)).resolves.toBeUndefined()
  })

  it('resolves nothing for a malformed token without touching the store', async () => {
    const { adapter } = testAdapter()
    await expect(resolveShare(adapter, '', NOW)).resolves.toBeUndefined()
    await expect(resolveShare(adapter, 'a/b', NOW)).resolves.toBeUndefined()
    await expect(resolveShare(adapter, 'shares/abc', NOW)).resolves.toBeUndefined()
  })

  it('resolves nothing for an expired token', async () => {
    const { adapter } = testAdapter()
    const created = await createShare(adapter, 'tenant-a', 'audit-1', NOW)
    const afterExpiry = new Date(NOW.getTime() + SHARE_TTL_MS + 1000)
    await expect(resolveShare(adapter, created.token, afterExpiry)).resolves.toBeUndefined()
  })

  it('resolves nothing for a revoked token, immediately', async () => {
    const { adapter } = testAdapter()
    const created = await createShare(adapter, 'tenant-a', 'audit-1', NOW)
    expect(await revokeShare(adapter, 'tenant-a', 'audit-1', NOW)).toBe(true)
    await expect(resolveShare(adapter, created.token, NOW)).resolves.toBeUndefined()
  })

  it('creating a second link revokes the first', async () => {
    const { adapter } = testAdapter()
    const first = await createShare(adapter, 'tenant-a', 'audit-1', NOW)
    const second = await createShare(adapter, 'tenant-a', 'audit-1', NOW)
    expect(second.token).not.toBe(first.token)
    await expect(resolveShare(adapter, first.token, NOW)).resolves.toBeUndefined()
    await expect(resolveShare(adapter, second.token, NOW)).resolves.toEqual({ tenantId: 'tenant-a', auditId: 'audit-1' })
    const status = await getShareStatus(adapter, 'tenant-a', 'audit-1', NOW)
    expect(status).toEqual({ active: true, token: second.token, expiresAt: second.expiresAt })
  })

  it('a token minted for tenant A never resolves tenant B data', async () => {
    const { adapter } = testAdapter()
    await seedAudits(adapter, 'tenant-a', [testAudit('audit-1', 'website-a')])
    await seedAudits(adapter, 'tenant-b', [testAudit('audit-2', 'website-b')])
    const created = await createShare(adapter, 'tenant-a', 'audit-1', NOW)

    const resolved = await resolveShare(adapter, created.token, NOW)
    expect(resolved).toEqual({ tenantId: 'tenant-a', auditId: 'audit-1' })
    // The share points at tenant A's envelope only: tenant B's audit is
    // unreachable through it, even when the caller guesses the id.
    expect(await readSharedAudit(adapter, { tenantId: 'tenant-a', auditId: 'audit-2' })).toBeUndefined()
    expect(await readSharedAudit(adapter, { tenantId: 'tenant-b', auditId: 'audit-1' })).toBeUndefined()
    expect(await readSharedAudit(adapter, resolved!)).toEqual(testAudit('audit-1', 'website-a'))
  })

  it('a share record whose envelope tenant disagrees with its data resolves to nothing', async () => {
    const { adapter, store } = testAdapter()
    const token = 'tampered-token'
    await store.set(shareKey(token), {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      tenantId: 'tenant-a',
      updatedAt: NOW.toISOString(),
      data: { tenantId: 'tenant-b', auditId: 'audit-1', createdAt: NOW.toISOString(), expiresAt: new Date(NOW.getTime() + SHARE_TTL_MS).toISOString() },
    })
    await expect(resolveShare(adapter, token, NOW)).resolves.toBeUndefined()
  })

  it('reports share status for the owner, and nothing for another tenant', async () => {
    const { adapter } = testAdapter()
    await expect(getShareStatus(adapter, 'tenant-a', 'audit-1', NOW)).resolves.toEqual({ active: false })
    const created = await createShare(adapter, 'tenant-a', 'audit-1', NOW)
    await expect(getShareStatus(adapter, 'tenant-a', 'audit-1', NOW)).resolves.toEqual({ active: true, token: created.token, expiresAt: created.expiresAt })
    await expect(getShareStatus(adapter, 'tenant-b', 'audit-1', NOW)).resolves.toEqual({ active: false })
    const afterExpiry = new Date(NOW.getTime() + SHARE_TTL_MS + 1000)
    await expect(getShareStatus(adapter, 'tenant-a', 'audit-1', afterExpiry)).resolves.toEqual({ active: false })
  })

  it('revoke returns false when there is nothing to revoke', async () => {
    const { adapter } = testAdapter()
    await expect(revokeShare(adapter, 'tenant-a', 'audit-1', NOW)).resolves.toBe(false)
    await createShare(adapter, 'tenant-a', 'audit-1', NOW)
    await expect(revokeShare(adapter, 'tenant-a', 'audit-1', NOW)).resolves.toBe(true)
    await expect(revokeShare(adapter, 'tenant-a', 'audit-1', NOW)).resolves.toBe(false)
  })

  it('expiry is 30 days from creation', () => {
    expect(SHARE_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000)
  })
})
