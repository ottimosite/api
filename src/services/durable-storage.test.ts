import { describe, expect, it } from 'vitest'
import { DurableServerStorageAdapter, type DurableObjectStore } from './durable-storage'
import { tenantKey } from './persistence'
import { auditSharePointerKey, shareKey } from './audit-shares'
import { usageKey } from './audit-usage'
import { billingKey } from './billing-plans'

class MemoryStore implements DurableObjectStore {
	private readonly values = new Map<string, unknown>()

	async get<T>(key: string): Promise<T | null> {
		return (this.values.get(key) as T | undefined) ?? null
	}

	async set<T>(key: string, value: T): Promise<void> {
		this.values.set(key, value)
	}
}

describe('DurableServerStorageAdapter', () => {
	it('round-trips a tenant envelope through the durable store', async () => {
		const adapter = new DurableServerStorageAdapter(new MemoryStore())
		const envelope = {
			schemaVersion: 1 as const,
			tenantId: 'tenant-1',
			updatedAt: '2026-09-20T12:00:00.000Z',
			data: [{ id: 'website-1' }],
		}

		await adapter.write('tenant/tenant-1/websites', envelope)

		await expect(adapter.read('tenant/tenant-1/websites')).resolves.toEqual(envelope)
	})

	it('round-trips the verification lifecycle envelope', async () => {
		const adapter = new DurableServerStorageAdapter(new MemoryStore())
		const envelope = {
			schemaVersion: 1 as const,
			tenantId: 'tenant-1',
			updatedAt: '2026-09-20T12:00:00.000Z',
			data: { account: 'verified', updatedAt: '2026-09-20T12:00:00.000Z' },
		}

		await adapter.write('tenant/tenant-1/lifecycle', envelope)

		await expect(adapter.read('tenant/tenant-1/lifecycle')).resolves.toEqual(envelope)
	})

	it('round-trips an audit job envelope', async () => {
		const adapter = new DurableServerStorageAdapter(new MemoryStore())
		const envelope = {
			schemaVersion: 1 as const,
			tenantId: 'tenant-1',
			updatedAt: '2026-09-20T12:00:00.000Z',
			data: { id: 'job-1', state: 'audit_queued' },
		}

		await adapter.write('tenant/tenant-1/audit-jobs/job-1', envelope)

		await expect(adapter.read('tenant/tenant-1/audit-jobs/job-1')).resolves.toEqual(envelope)
	})

	/**
	 * Regression test for the retest #2 outage (2026-12-07): PR #334 added
	 * a latest-job pointer at `tenant/<id>/audit-jobs/latest/<websiteId>`,
	 * but the key pattern only allowed one segment after `audit-jobs/`, so
	 * every audit-start idempotency lookup threw INVALID_STORAGE_KEY and no
	 * audit could be queued. Every key shape the tenant repository builds
	 * must round-trip through the real adapter — the audit-start tests
	 * used an unvalidating fake store, which is why CI stayed green.
	 */
	it('accepts every key shape the tenant repository builds', async () => {
		const adapter = new DurableServerStorageAdapter(new MemoryStore())
		const principal = { userId: 'user-1', tenantId: 'tenant-1' }
		const keys = [
			tenantKey(principal, 'websites'),
			tenantKey(principal, 'audits'),
			tenantKey(principal, 'lifecycle'),
			tenantKey(principal, 'audit-jobs', 'job-1'),
			tenantKey(principal, 'audit-jobs', 'latest/website-1'),
			// S12 share records: the public token lookup and the owner
			// pointer. Both shapes must pass the adapter's own validation.
			shareKey('550e8400-e29b-41d4-a716-446655440000'),
			auditSharePointerKey('tenant-1', 'audit-1'),
			// M6 monthly usage record: one per tenant per calendar month.
			usageKey('tenant-1', '2026-12'),
			// M5 billing record: one per tenant, written by the webhook.
			billingKey('tenant-1'),
		]

		for (const key of keys) {
			const envelope = {
				schemaVersion: 1 as const,
				tenantId: 'tenant-1',
				updatedAt: '2026-09-20T12:00:00.000Z',
				data: { ok: true },
			}
			await adapter.write(key, envelope)
			await expect(adapter.read(key)).resolves.toEqual(envelope)
		}
	})

	it('rejects keys that do not belong to the tenant storage namespace', async () => {
		const adapter = new DurableServerStorageAdapter(new MemoryStore())

		await expect(adapter.read('tenant/tenant-1/../../other')).rejects.toThrow('INVALID_STORAGE_KEY: tenant/tenant-1/../../other')
		await expect(adapter.write('audits', {
			schemaVersion: 1,
			tenantId: 'tenant-1',
			updatedAt: '2026-09-20T12:00:00.000Z',
			data: [],
		})).rejects.toThrow('INVALID_STORAGE_KEY: audits')
	})

	it('rejects a second segment after audit-jobs unless it is the latest-job pointer', async () => {
		const adapter = new DurableServerStorageAdapter(new MemoryStore())
		const envelope = {
			schemaVersion: 1 as const,
			tenantId: 'tenant-1',
			updatedAt: '2026-09-20T12:00:00.000Z',
			data: { ok: true },
		}

		await expect(adapter.write('tenant/tenant-1/audit-jobs/other/website-1', envelope))
			.rejects.toThrow('INVALID_STORAGE_KEY: tenant/tenant-1/audit-jobs/other/website-1')
	})

	it('rejects malformed share key shapes', async () => {
		const adapter = new DurableServerStorageAdapter(new MemoryStore())
		const envelope = {
			schemaVersion: 1 as const,
			tenantId: 'tenant-1',
			updatedAt: '2026-09-20T12:00:00.000Z',
			data: { ok: true },
		}

		// A token is one segment: no nesting, no bare prefix, no traversal.
		await expect(adapter.write('shares', envelope)).rejects.toThrow('INVALID_STORAGE_KEY: shares')
		await expect(adapter.write('shares/a/b', envelope)).rejects.toThrow('INVALID_STORAGE_KEY: shares/a/b')
		await expect(adapter.write('shares/../other', envelope)).rejects.toThrow('INVALID_STORAGE_KEY: shares/../other')
		await expect(adapter.write('tenant/tenant-1/audit-shares', envelope)).rejects.toThrow('INVALID_STORAGE_KEY: tenant/tenant-1/audit-shares')
		await expect(adapter.write('tenant/tenant-1/audit-shares/audit-1/extra', envelope)).rejects.toThrow('INVALID_STORAGE_KEY: tenant/tenant-1/audit-shares/audit-1/extra')
		// The pointer belongs to a tenant: no unscoped audit-shares key.
		await expect(adapter.write('audit-shares/audit-1', envelope)).rejects.toThrow('INVALID_STORAGE_KEY: audit-shares/audit-1')
	})

	it('rejects malformed usage key shapes', async () => {
		const adapter = new DurableServerStorageAdapter(new MemoryStore())
		const envelope = {
			schemaVersion: 1 as const,
			tenantId: 'tenant-1',
			updatedAt: '2026-09-20T12:00:00.000Z',
			data: { ok: true },
		}

		// The month is one segment: no bare prefix, no nesting, no traversal.
		await expect(adapter.write('tenant/tenant-1/usage', envelope)).rejects.toThrow('INVALID_STORAGE_KEY: tenant/tenant-1/usage')
		await expect(adapter.write('tenant/tenant-1/usage/2026-12/extra', envelope)).rejects.toThrow('INVALID_STORAGE_KEY: tenant/tenant-1/usage/2026-12/extra')
		await expect(adapter.write('tenant/tenant-1/usage/../other', envelope)).rejects.toThrow('INVALID_STORAGE_KEY: tenant/tenant-1/usage/../other')
		await expect(adapter.write('tenant//usage/2026-12', envelope)).rejects.toThrow('INVALID_STORAGE_KEY: tenant//usage/2026-12')
		// The usage record belongs to a tenant: no unscoped usage key.
		await expect(adapter.write('usage/2026-12', envelope)).rejects.toThrow('INVALID_STORAGE_KEY: usage/2026-12')
	})

	it('rejects malformed billing key shapes', async () => {
		const adapter = new DurableServerStorageAdapter(new MemoryStore())
		const envelope = {
			schemaVersion: 1 as const,
			tenantId: 'tenant-1',
			updatedAt: '2026-09-20T12:00:00.000Z',
			data: { ok: true },
		}

		// The billing record is one segment: no nesting, no traversal, and
		// it belongs to a tenant — no unscoped billing key.
		await expect(adapter.write('tenant/tenant-1/billing/extra', envelope))
			.rejects.toThrow('INVALID_STORAGE_KEY: tenant/tenant-1/billing/extra')
		await expect(adapter.write('tenant/tenant-1/billing/../other', envelope))
			.rejects.toThrow('INVALID_STORAGE_KEY: tenant/tenant-1/billing/../other')
		await expect(adapter.write('billing', envelope))
			.rejects.toThrow('INVALID_STORAGE_KEY: billing')
	})

	it('rejects future schema versions and malformed envelopes', async () => {
		const store = new MemoryStore()
		await store.set('tenant/tenant-1/websites', {
			schemaVersion: 2,
			tenantId: 'tenant-1',
			updatedAt: '2026-09-20T12:00:00.000Z',
			data: [],
		})
		const adapter = new DurableServerStorageAdapter(store)

		await expect(adapter.read('tenant/tenant-1/websites')).rejects.toThrow('UNSUPPORTED_STORAGE_SCHEMA')
		await expect(adapter.write('tenant/tenant-1/websites', {
			schemaVersion: 1,
			tenantId: '',
			updatedAt: 'not-a-date',
			data: [],
		})).rejects.toThrow('INVALID_STORAGE_ENVELOPE')
	})

	it('propagates durable store failures without writing a partial envelope', async () => {
		const failingStore: DurableObjectStore = {
			async get() {
				throw new Error('STORAGE_UNAVAILABLE')
			},
			async set() {
				throw new Error('STORAGE_UNAVAILABLE')
			},
		}
		const adapter = new DurableServerStorageAdapter(failingStore)

		await expect(adapter.read('tenant/tenant-1/audits')).rejects.toThrow('STORAGE_UNAVAILABLE')
		await expect(adapter.write('tenant/tenant-1/audits', {
			schemaVersion: 1,
			tenantId: 'tenant-1',
			updatedAt: '2026-09-20T12:00:00.000Z',
			data: [],
		})).rejects.toThrow('STORAGE_UNAVAILABLE')
	})
})
