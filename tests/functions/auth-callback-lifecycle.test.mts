import { afterEach, describe, expect, it, vi } from 'vitest'
import { DurableServerStorageAdapter, type DurableObjectStore } from '../../src/services/durable-storage'
import handler from '../../netlify/functions/auth-callback.mts'

// Regression test for the live failure where a fresh, valid magic-link token
// was rejected as invalid-or-expired: the verification lifecycle could never
// be read or written through the durable store, so completing verification
// always failed even though the token itself was valid. This test drives the
// real `completeVerifiedLifecycle` through the real durable adapter, with
// only the Supabase workspace tables and the token-validation HTTP call
// stubbed.
const { memoryStore } = vi.hoisted(() => {
	const values = new Map<string, unknown>()
	const memoryStore: DurableObjectStore & { values: Map<string, unknown> } = {
		values,
		async get<T>(key: string): Promise<T | null> {
			return (values.get(key) as T | undefined) ?? null
		},
		async set<T>(key: string, value: T): Promise<void> {
			values.set(key, value)
		},
	}
	return { memoryStore }
})

const { workspaceStore } = vi.hoisted(() => {
	return {
		workspaceStore: {
			workspace: undefined as { id: string; name: string; createdBy: string; createdAt: string } | undefined,
		},
	}
})

vi.mock('../../src/services/supabase-storage', () => ({
	createSupabaseStorageAdapter: () => new DurableServerStorageAdapter(memoryStore),
}))

vi.mock('../../src/services/supabase-tenant-repository', () => ({
	SupabaseWorkspaceRepository: class {
		async findWorkspaceForUser() {
			return workspaceStore.workspace
		}

		async createWorkspace(userId: string, name: string) {
			workspaceStore.workspace = {
				id: 'workspace-1',
				name,
				createdBy: userId,
				createdAt: '2026-12-07T00:00:00.000Z',
			}
			return workspaceStore.workspace
		}

		async listWebsites() {
			return []
		}
	},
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

describe('auth-callback with the real verification lifecycle', () => {
	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
		memoryStore.values.clear()
		workspaceStore.workspace = undefined
	})

	it('completes verification for a half-provisioned account: no workspace, no lifecycle', async () => {
		stubEnv()
		const accessToken = token({ sub: 'user-1', exp: futureExpiry })
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify({ id: 'user-1', email_confirmed_at: '2026-09-24T22:00:00Z' }), { status: 200 }),
		)

		const response = await handler(new Request('https://ottimo.test/auth-callback', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ accessToken }),
		}))

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ authenticated: true })
		const cookie = response.headers.get('set-cookie') ?? ''
		expect(cookie).toContain('ottimo_auth=' + encodeURIComponent(accessToken))
		expect(cookie).toContain('HttpOnly')

		const stored = memoryStore.values.get('tenant/workspace-1/lifecycle') as { data: { account: string } }
		expect(stored.data.account).toBe('verified')
	})

	it('completes verification when the workspace exists but the lifecycle was never recorded', async () => {
		stubEnv()
		workspaceStore.workspace = {
			id: 'workspace-1',
			name: 'My Ottimo workspace',
			createdBy: 'user-1',
			createdAt: '2026-09-24T22:00:00Z',
		}
		const accessToken = token({ sub: 'user-1', exp: futureExpiry })
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify({ id: 'user-1', email_confirmed_at: '2026-09-24T22:00:00Z' }), { status: 200 }),
		)

		const response = await handler(new Request('https://ottimo.test/auth-callback', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ accessToken }),
		}))

		expect(response.status).toBe(200)
		const stored = memoryStore.values.get('tenant/workspace-1/lifecycle') as { data: { account: string } }
		expect(stored.data.account).toBe('verified')
	})
})
