import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import handler from '../../netlify/functions/audit-site-background.mts'
import { initialLifecycle, transitionLifecycle } from '../../src/services/account-lifecycle'
import { STORAGE_SCHEMA_VERSION, tenantKey, type PersistedEnvelope, type ServerStorageAdapter } from '../../src/services/persistence'

const { storageValues, mockRunSiteAudit, mockToResult } = vi.hoisted(() => ({
  storageValues: new Map<string, unknown>(),
  mockRunSiteAudit: vi.fn(),
  mockToResult: vi.fn(),
}))

/**
 * The storage adapter is the REAL DurableServerStorageAdapter over the same
 * in-memory map the seeds write to — not an unvalidating fake (see the
 * audit-start tests for why that matters: every key shape must pass the
 * adapter's own validation, exactly as in production).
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

vi.mock('../../src/services/site-audit-runner', () => ({ runSiteAudit: mockRunSiteAudit }))
vi.mock('../../src/services/server-audit', () => ({
  toResult: mockToResult,
  // No previous audit in these seeds, so comparison wiring is a pass-through.
  applyAuditComparison: (audit: unknown) => audit,
}))

const principal = { userId: 'user-1', tenantId: 'workspace-1' }

function stubEnv() {
  vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
  vi.stubEnv('SUPABASE_SECRET_KEY', 'secret-key')
  vi.stubEnv('OTTIMO_AUDIT_WORKER_SECRET', 'worker-secret')
}

function workerRequest(): Request {
  return new Request('https://ottimo.test/.netlify/functions/audit-site-background', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-ottimo-worker-secret': 'worker-secret',
    },
    body: JSON.stringify({
      jobId: 'job-1',
      userId: 'user-1',
      tenantId: 'workspace-1',
      websiteId: 'website-1',
    }),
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

function seedQueuedLifecycle(updatedAt: string) {
  let lifecycle = initialLifecycle('2026-09-25T20:00:00Z')
  lifecycle = transitionLifecycle(lifecycle, 'start_onboarding')
  lifecycle = transitionLifecycle(lifecycle, 'request_verification')
  lifecycle = transitionLifecycle(lifecycle, 'complete_verification')
  lifecycle = transitionLifecycle(lifecycle, 'queue_audit', updatedAt)
  storageValues.set(tenantKey(principal, 'lifecycle'), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt,
    data: lifecycle,
  })
}

function seedJob() {
  storageValues.set(tenantKey(principal, 'audit-jobs', 'job-1'), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt: '2026-12-09T10:00:00.000Z',
    data: {
      id: 'job-1',
      websiteId: 'website-1',
      state: 'audit_queued',
      createdAt: '2026-12-09T10:00:00.000Z',
      updatedAt: '2026-12-09T10:00:00.000Z',
    },
  })
}

function readUsage() {
  const envelope = storageValues.get('tenant/workspace-1/usage/2026-12') as
    | PersistedEnvelope<{ month: string; auditIds: string[] }>
    | undefined
  return envelope?.data
}

function mockSupabase() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    const method = (init as RequestInit | undefined)?.method ?? 'GET'
    if (url.includes('/rest/v1/websites') && method === 'GET') {
      return new Response(JSON.stringify([websiteRecord()]), { status: 200 })
    }
    return new Response('unexpected request: ' + url, { status: 500 })
  })
}

describe('audit-site-background function (M6 usage recording)', () => {
  beforeEach(() => {
    storageValues.clear()
    mockRunSiteAudit.mockReset()
    mockToResult.mockReset()
    seedQueuedLifecycle('2026-12-09T10:00:00.000Z')
    seedJob()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('rejects an invocation with the wrong worker secret', async () => {
    stubEnv()
    mockSupabase()

    const request = new Request('https://ottimo.test/.netlify/functions/audit-site-background', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ottimo-worker-secret': 'wrong-secret' },
      body: JSON.stringify({ jobId: 'job-1', userId: 'user-1', tenantId: 'workspace-1', websiteId: 'website-1' }),
    })
    const response = await handler(request)

    expect(response.status).toBe(404)
    expect(mockRunSiteAudit).not.toHaveBeenCalled()
  })

  it('counts the attempt against the month the job started in', async () => {
    stubEnv()
    mockSupabase()
    mockRunSiteAudit.mockResolvedValue({ run: { status: 'completed', durationMs: 1000 } })
    mockToResult.mockReturnValue({ partial: false })

    const response = await handler(workerRequest())

    expect(response.status).toBe(202)
    expect(readUsage()).toEqual({ month: '2026-12', auditIds: ['job-1'] })
  })

  it('counts a completed partial audit too (Paladin F6 supersedes the M4 rule)', async () => {
    stubEnv()
    mockSupabase()
    mockRunSiteAudit.mockResolvedValue({ run: { status: 'completed', durationMs: 1000 } })
    mockToResult.mockReturnValue({ partial: true })

    const response = await handler(workerRequest())

    expect(response.status).toBe(202)
    expect(readUsage()).toEqual({ month: '2026-12', auditIds: ['job-1'] })
  })

  it('a failed run was already counted at queue time by audit-start (F6)', async () => {
    stubEnv()
    mockSupabase()
    mockRunSiteAudit.mockResolvedValue({
      run: { status: 'failed', durationMs: 1000 },
      error: { message: 'ENGINE_BOOM' },
    })

    await expect(handler(workerRequest())).rejects.toThrow('ENGINE_BOOM')
    expect(readUsage()).toBeUndefined()
  })
})
