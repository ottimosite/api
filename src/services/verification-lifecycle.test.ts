import { describe, expect, it, vi } from 'vitest'
import type { ServerStorageAdapter } from './persistence'
import { tenantKey, STORAGE_SCHEMA_VERSION } from './persistence'
import { completeVerifiedLifecycle } from './verification-lifecycle'
import type { WorkspaceRepository } from './supabase-tenant-repository'

function storage(): ServerStorageAdapter & { values: Map<string, unknown> } {
	const values = new Map<string, unknown>()
	return {
		values,
		async read<T>(key: string) {
			return values.get(key) as { schemaVersion: 1; tenantId: string; updatedAt: string; data: T } | undefined
		},
		async write<T>(key: string, value: { schemaVersion: 1; tenantId: string; updatedAt: string; data: T }) {
			values.set(key, value)
		},
	}
}

function lifecycleEnvelope(account: string, updatedAt = '2026-09-25T20:00:00Z') {
	return {
		schemaVersion: STORAGE_SCHEMA_VERSION,
		tenantId: 'workspace-1',
		updatedAt,
		data: { account, updatedAt },
	}
}

function workspaceRepository(overrides: Partial<WorkspaceRepository> = {}): WorkspaceRepository {
	return {
		async findWorkspaceForUser() {
			return { id: 'workspace-1', name: 'Ottimo', createdBy: 'user-1', createdAt: '2026-09-25T20:00:00Z' }
		},
		async findWebsite() { return undefined },
		async listWebsites() { return [] },
		async createWorkspace(userId: string, name: string) {
			return { id: 'workspace-1', name, createdBy: userId, createdAt: '2026-09-25T20:00:00Z' }
		},
		async createWebsite() { throw new Error('not used') },
		async deleteWebsite() { throw new Error('not used') },
		async renameWebsite() { throw new Error('not used') },
		...overrides,
	}
}

describe('completeVerifiedLifecycle', () => {
	it('moves a pending account into the verified state', async () => {
		const adapter = storage()
		adapter.values.set(tenantKey({ userId: 'user-1', tenantId: 'workspace-1' }, 'lifecycle'), lifecycleEnvelope('account_pending_verification'))

		await expect(completeVerifiedLifecycle('user-1', workspaceRepository(), adapter, '2026-09-25T20:01:00Z'))
			.resolves.toEqual({ userId: 'user-1', tenantId: 'workspace-1' })

		const stored = adapter.values.get(tenantKey({ userId: 'user-1', tenantId: 'workspace-1' }, 'lifecycle')) as { data: { account: string; updatedAt: string } }
		expect(stored.data).toEqual({
			account: 'verified',
			updatedAt: '2026-09-25T20:01:00Z',
		})
	})

	it('is idempotent for an already verified account', async () => {
		const adapter = storage()
		adapter.values.set(tenantKey({ userId: 'user-1', tenantId: 'workspace-1' }, 'lifecycle'), lifecycleEnvelope('verified'))

		await expect(completeVerifiedLifecycle('user-1', workspaceRepository(), adapter)).resolves.toEqual({
			userId: 'user-1',
			tenantId: 'workspace-1',
		})
	})

	it('provisions the lifecycle for a verified account whose onboarding never recorded one', async () => {
		const adapter = storage()

		await expect(completeVerifiedLifecycle('user-1', workspaceRepository(), adapter, '2026-09-25T20:01:00Z'))
			.resolves.toEqual({ userId: 'user-1', tenantId: 'workspace-1' })

		const stored = adapter.values.get(tenantKey({ userId: 'user-1', tenantId: 'workspace-1' }, 'lifecycle')) as { data: { account: string; updatedAt: string } }
		expect(stored.data).toEqual({
			account: 'verified',
			updatedAt: '2026-09-25T20:01:00Z',
		})
	})

	it('provisions a workspace for a verified account that has none', async () => {
		const adapter = storage()
		const createWorkspace = vi.fn(async (userId: string, name: string) => ({
			id: 'workspace-9',
			name,
			createdBy: userId,
			createdAt: '2026-09-25T20:00:00Z',
		}))
		const repository = workspaceRepository({
			async findWorkspaceForUser() { return undefined },
			createWorkspace,
		})

		await expect(completeVerifiedLifecycle('user-1', repository, adapter, '2026-09-25T20:01:00Z'))
			.resolves.toEqual({ userId: 'user-1', tenantId: 'workspace-9' })

		expect(createWorkspace).toHaveBeenCalledWith('user-1', 'My Ottimo workspace')
		const stored = adapter.values.get(tenantKey({ userId: 'user-1', tenantId: 'workspace-9' }, 'lifecycle')) as { data: { account: string } }
		expect(stored.data.account).toBe('verified')
	})

	it('fails closed when the workspace cannot be provisioned', async () => {
		const repository = workspaceRepository({
			async findWorkspaceForUser() { return undefined },
			async createWorkspace() { throw new Error('WORKSPACE_CREATE_FAILED') },
		})

		await expect(completeVerifiedLifecycle('user-1', repository, storage()))
			.rejects.toThrow('WORKSPACE_CREATE_FAILED')
	})

	it('reports each step in order while provisioning a missing lifecycle', async () => {
		const adapter = storage()
		const steps: string[] = []

		await completeVerifiedLifecycle('user-1', workspaceRepository(), adapter, '2026-09-25T20:01:00Z', (step) => {
			steps.push(step)
		})

		expect(steps).toEqual(['workspace', 'lifecycle-read', 'lifecycle-saved'])
	})

	it('reports the steps reached for an already verified account', async () => {
		const adapter = storage()
		adapter.values.set(tenantKey({ userId: 'user-1', tenantId: 'workspace-1' }, 'lifecycle'), lifecycleEnvelope('verified'))
		const steps: string[] = []

		await completeVerifiedLifecycle('user-1', workspaceRepository(), adapter, undefined, (step) => {
			steps.push(step)
		})

		expect(steps).toEqual(['workspace', 'lifecycle-read'])
	})
})
