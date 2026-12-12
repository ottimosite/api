import type { PersistedEnvelope, ServerStorageAdapter } from './persistence'

export interface DurableObjectStore {
	get<T>(key: string): Promise<T | null>
	set<T>(key: string, value: T): Promise<void>
}

const KEY_PATTERN = /^tenant\/[^/]+\/(websites|audits|lifecycle|billing|usage\/[^/]+|audit-jobs\/(latest\/[^/]+|[^/]+)|audit-shares\/[^/]+)$|^shares\/[^/]+$/

// Share records (S12): `shares/<token>` is the public lookup — the token is
// the only key, so a share resolves without a tenant id — and
// `tenant/<id>/audit-shares/<auditId>` is the owner-side pointer from an
// audit to its current token, needed because the store has no key listing.
// Both shapes must round-trip through the real adapter in tests (see
// durable-storage.test.ts); the PR #335 lesson applies here too.
//
// Monthly usage records (M6): `tenant/<id>/usage/<YYYY-MM>` holds the ids
// of the completed, non-partial audits counted in that calendar month.
// Same rule: the shape must round-trip through the real adapter in tests.
//
// Billing record (M5): `tenant/<id>/billing` holds the workspace's plan
// and Stripe ids. Written only by the Stripe webhook; same rule.

export class DurableServerStorageAdapter implements ServerStorageAdapter {
	constructor(private readonly store: DurableObjectStore) {}

	async read<T>(key: string): Promise<PersistedEnvelope<T> | undefined> {
		assertStorageKey(key)
		const value = await this.store.get<PersistedEnvelope<T>>(key)
		if (value === null) return undefined
		return validateEnvelope(value)
	}

	async write<T>(key: string, value: PersistedEnvelope<T>): Promise<void> {
		assertStorageKey(key)
		const envelope = validateEnvelope(value)
		await this.store.set(key, envelope)
	}
}

function assertStorageKey(key: string): void {
	// Name the offending key: the log line is the only trace when a new key
	// shape is rejected, and without it the failure cannot be diagnosed
	// from the function logs alone.
	if (!KEY_PATTERN.test(key)) throw new Error(`INVALID_STORAGE_KEY: ${key}`)
}

function validateEnvelope<T>(value: PersistedEnvelope<T>): PersistedEnvelope<T> {
	if (!value || typeof value !== 'object') throw new Error('INVALID_STORAGE_ENVELOPE')
	if (value.schemaVersion !== 1) throw new Error('UNSUPPORTED_STORAGE_SCHEMA')
	if (!value.tenantId || !value.updatedAt || !('data' in value)) {
		throw new Error('INVALID_STORAGE_ENVELOPE')
	}
	if (!Number.isFinite(new Date(value.updatedAt).getTime())) {
		throw new Error('INVALID_STORAGE_ENVELOPE')
	}
	return value
}
