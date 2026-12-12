import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import createHandler from '../../netlify/functions/audit-share-create.mts'
import getHandler from '../../netlify/functions/audit-share-get.mts'
import revokeHandler from '../../netlify/functions/audit-share-revoke.mts'
import auditGetHandler from '../../netlify/functions/audit-get.mts'
import { initialLifecycle, transitionLifecycle } from '../../src/services/account-lifecycle'
import { STORAGE_SCHEMA_VERSION, tenantKey, type ServerStorageAdapter } from '../../src/services/persistence'
import { auditSharePointerKey, shareKey } from '../../src/services/audit-shares'

const { storageValues } = vi.hoisted(() => ({ storageValues: new Map<string, unknown>() }))

/**
 * Same real-adapter harness as the audit-start tests: the storage adapter
 * is the REAL DurableServerStorageAdapter over the same in-memory map the
 * seeds write to — not an unvalidating fake — so a new key shape the
 * share service builds must pass the adapter's own validation here,
 * exactly as in production (the PR #335 lesson).
 */
vi.mock('../../src/services/supabase-storage', async () => {
  const { DurableServerStorageAdapter } = await import('../../src/services/durable-storage')
  return {
    createSupabaseStorageAdapter: (): ServerStorageAdapter =>
      new DurableServerStorageAdapter({
        async get<T>(key: string): Promise<T | null> {
          return (storageValues.get(key) as T | undefined) ?? null
        },
        async set<T>(key: string, value: T): Promise<void> {
          storageValues.set(key, value)
        },
      }),
  }
})

const principal = { userId: 'user-1', tenantId: 'workspace-1' }

const audit = {
  id: 'audit-1',
  websiteId: 'website-1',
  url: 'https://example.com',
  createdAt: '2026-12-09T10:00:00.000Z',
  durationMs: 1000,
  scores: [],
  issues: [],
}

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

function signedRequest(url: string, body?: unknown): Request {
  return new Request(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: 'ottimo_auth=' + encodeURIComponent(token({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 3600 })),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

function unsignedRequest(url: string, body?: unknown): Request {
  return new Request(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

function seedVerifiedLifecycle() {
  let lifecycle = initialLifecycle('2026-09-25T20:00:00Z')
  lifecycle = transitionLifecycle(lifecycle, 'start_onboarding')
  lifecycle = transitionLifecycle(lifecycle, 'request_verification')
  lifecycle = transitionLifecycle(lifecycle, 'complete_verification')
  storageValues.set(tenantKey(principal, 'lifecycle'), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt: '2026-09-25T20:00:00Z',
    data: lifecycle,
  })
}

function seedAudit() {
  storageValues.set(tenantKey(principal, 'audits'), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt: '2026-12-09T10:00:00.000Z',
    data: [audit],
  })
}

function seedShare(tokenValue: string, overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString()
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
  storageValues.set(shareKey(tokenValue), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt: now,
    data: { tenantId: 'workspace-1', auditId: 'audit-1', createdAt: now, expiresAt, ...overrides },
  })
  storageValues.set(auditSharePointerKey('workspace-1', 'audit-1'), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt: now,
    data: { token: tokenValue, createdAt: now, expiresAt },
  })
}

function websiteRecord() {
  return {
    id: 'website-1',
    workspace_id: 'workspace-1',
    name: 'Example',
    url: 'https://example.com',
    created_by: 'user-1',
    created_at: '2026-09-20T00:00:00Z',
  }
}

/**
 * Routes fetch by URL: session verification, tenant resolution, website
 * lookup for the shared report's website name.
 */
function mockSupabase() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'user-1', email_confirmed_at: '2026-09-24T22:00:00Z' }), { status: 200 })
    }
    if (url.includes('/rest/v1/workspace_members?select=workspace_id')) {
      return new Response(JSON.stringify([{ workspace_id: 'workspace-1' }]), { status: 200 })
    }
    if (url.includes('/rest/v1/workspaces?select=')) {
      return new Response(JSON.stringify([{
        id: 'workspace-1', name: 'My Ottimo workspace', created_by: 'user-1', created_at: '2026-09-20T00:00:00Z',
      }]), { status: 200 })
    }
    if (url.includes('/rest/v1/websites') && url.includes('id=eq.')) {
      return new Response(JSON.stringify([websiteRecord()]), { status: 200 })
    }
    return new Response('unexpected request: ' + url, { status: 500 })
  })
}

const CREATE_URL = 'https://ottimo.test/.netlify/functions/audit-share-create'
const GET_URL = 'https://ottimo.test/.netlify/functions/audit-share-get'
const REVOKE_URL = 'https://ottimo.test/.netlify/functions/audit-share-revoke'

describe('audit-share functions', () => {
  beforeEach(() => {
    storageValues.clear()
    seedVerifiedLifecycle()
    seedAudit()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  describe('audit-share-create', () => {
    it('returns 401 without a session', async () => {
      stubEnv()
      const response = await createHandler(unsignedRequest(CREATE_URL, { auditId: 'audit-1' }))
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ error: { code: 'AUTHENTICATION_REQUIRED' } })
    })

    it('returns 404 for an audit that is not in this workspace', async () => {
      stubEnv()
      mockSupabase()
      const response = await createHandler(signedRequest(CREATE_URL, { auditId: 'audit-other-workspace' }))
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ error: { code: 'AUDIT_NOT_FOUND' } })
    })

    it('creates a share link with a 30-day expiry and writes both records', async () => {
      stubEnv()
      mockSupabase()
      const before = Date.now()
      const response = await createHandler(signedRequest(CREATE_URL, { auditId: 'audit-1' }))
      expect(response.status).toBe(200)
      const payload = await response.json() as { url: string; expiresAt: string }
      expect(payload.url).toMatch(/^https:\/\/ottimo\.test\/s\/[0-9a-f-]{36}$/)
      const expiresAt = Date.parse(payload.expiresAt)
      expect(expiresAt - before).toBeGreaterThanOrEqual(30 * 24 * 60 * 60 * 1000 - 1000)
      expect(expiresAt - before).toBeLessThanOrEqual(30 * 24 * 60 * 60 * 1000 + 1000)

      // Both records exist: the public lookup and the owner pointer.
      const token = new URL(payload.url).pathname.split('/').pop() as string
      expect(storageValues.has(shareKey(token))).toBe(true)
      expect(storageValues.has(auditSharePointerKey('workspace-1', 'audit-1'))).toBe(true)
    })

    it('creating a second link revokes the first', async () => {
      stubEnv()
      mockSupabase()
      const first = await createHandler(signedRequest(CREATE_URL, { auditId: 'audit-1' }))
      const firstUrl = (await first.json() as { url: string }).url
      const second = await createHandler(signedRequest(CREATE_URL, { auditId: 'audit-1' }))
      const secondUrl = (await second.json() as { url: string }).url
      expect(secondUrl).not.toBe(firstUrl)

      const firstToken = new URL(firstUrl).pathname.split('/').pop() as string
      const getResponse = await getHandler(new Request(GET_URL + '?token=' + firstToken))
      expect(getResponse.status).toBe(404)
    })

    it('reports share status for the owner', async () => {
      stubEnv()
      mockSupabase()
      const before = await createHandler(signedRequest(CREATE_URL + '?auditId=audit-1'))
      expect(before.status).toBe(200)
      expect(await before.json()).toEqual({ active: false })

      const created = await createHandler(signedRequest(CREATE_URL, { auditId: 'audit-1' }))
      const createdPayload = await created.json() as { url: string; expiresAt: string }
      const after = await createHandler(signedRequest(CREATE_URL + '?auditId=audit-1'))
      expect(await after.json()).toEqual({ active: true, url: createdPayload.url, expiresAt: createdPayload.expiresAt })
    })

    it('returns 401 for the status read without a session', async () => {
      stubEnv()
      const response = await createHandler(unsignedRequest(CREATE_URL + '?auditId=audit-1'))
      expect(response.status).toBe(401)
    })
  })

  describe('audit-share-get', () => {
    it('returns only the audit and website name for a valid token', async () => {
      stubEnv()
      mockSupabase()
      seedShare('token-valid')
      const response = await getHandler(new Request(GET_URL + '?token=token-valid'))
      expect(response.status).toBe(200)
      const payload = await response.json() as Record<string, unknown>
      expect(Object.keys(payload).sort()).toEqual(['audit', 'websiteName'])
      expect(payload.websiteName).toBe('Example')
      expect((payload.audit as { id: string }).id).toBe('audit-1')
    })

    it('returns the same 404 for unknown, expired and revoked tokens', async () => {
      stubEnv()
      mockSupabase()
      seedShare('token-expired', { expiresAt: new Date(Date.now() - 1000).toISOString() })
      seedShare('token-revoked', { revokedAt: new Date().toISOString() })

      const expected = { error: { code: 'SHARE_NOT_FOUND', message: 'This shared report link is not available. It may have expired or been revoked.' } }
      for (const token of ['token-unknown', 'token-expired', 'token-revoked']) {
        const response = await getHandler(new Request(GET_URL + '?token=' + token))
        expect(response.status).toBe(404)
        expect(await response.json()).toEqual(expected)
      }
      const missing = await getHandler(new Request(GET_URL))
      expect(missing.status).toBe(404)
      expect(await missing.json()).toEqual(expected)
    })

    it('returns 404 when the share points at an audit the tenant no longer holds', async () => {
      stubEnv()
      mockSupabase()
      seedShare('token-stale')
      storageValues.set(tenantKey(principal, 'audits'), {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        tenantId: 'workspace-1',
        updatedAt: '2026-12-09T10:00:00.000Z',
        data: [],
      })
      const response = await getHandler(new Request(GET_URL + '?token=token-stale'))
      expect(response.status).toBe(404)
    })

    it('never logs the token', async () => {
      stubEnv()
      mockSupabase()
      seedShare('token-valid')
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const response = await getHandler(new Request(GET_URL + '?token=token-valid'))
      expect(response.status).toBe(200)
      for (const spy of [logSpy, errorSpy]) {
        for (const call of spy.mock.calls) {
          expect(JSON.stringify(call)).not.toContain('token-valid')
        }
      }
    })
  })

  describe('audit-share-revoke', () => {
    it('returns 401 without a session', async () => {
      stubEnv()
      const response = await revokeHandler(unsignedRequest(REVOKE_URL, { auditId: 'audit-1' }))
      expect(response.status).toBe(401)
    })

    it('makes the link 404 immediately after revoking', async () => {
      stubEnv()
      mockSupabase()
      const created = await createHandler(signedRequest(CREATE_URL, { auditId: 'audit-1' }))
      const url = (await created.json() as { url: string }).url
      const token = new URL(url).pathname.split('/').pop() as string

      const revoked = await revokeHandler(signedRequest(REVOKE_URL, { auditId: 'audit-1' }))
      expect(revoked.status).toBe(200)
      expect(await revoked.json()).toEqual({ revoked: true })

      const getResponse = await getHandler(new Request(GET_URL + '?token=' + token))
      expect(getResponse.status).toBe(404)
    })

    it('reports nothing revoked when there is no active link', async () => {
      stubEnv()
      mockSupabase()
      const response = await revokeHandler(signedRequest(REVOKE_URL, { auditId: 'audit-1' }))
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ revoked: false })
    })
  })

  describe('audit-get auth boundary (regression guard)', () => {
    it('still returns 401 without a session', async () => {
      stubEnv()
      const response = await auditGetHandler(new Request('https://ottimo.test/.netlify/functions/audit-get?id=audit-1'))
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ error: { code: 'AUTHENTICATION_REQUIRED' } })
    })
  })
})
