import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import handler from '../../netlify/functions/audits-list.mts'
import { initialLifecycle, transitionLifecycle } from '../../src/services/account-lifecycle'
import { STORAGE_SCHEMA_VERSION, tenantKey, type ServerStorageAdapter } from '../../src/services/persistence'

const { storageValues } = vi.hoisted(() => ({ storageValues: new Map<string, unknown>() }))

/**
 * Same harness as audit-start.test.mts: the REAL DurableServerStorageAdapter
 * over the in-memory map the seeds write to, so every key shape the
 * repository builds passes the adapter's own validation, exactly as in
 * production.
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

function signedRequest(): Request {
  return new Request('https://ottimo.test/.netlify/functions/audits-list', {
    method: 'GET',
    headers: {
      cookie: 'ottimo_auth=' + encodeURIComponent(token({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 3600 })),
    },
  })
}

function seedLifecycle(auditState: 'ready' | 'running') {
  let lifecycle = initialLifecycle('2026-09-25T20:00:00Z')
  lifecycle = transitionLifecycle(lifecycle, 'start_onboarding')
  lifecycle = transitionLifecycle(lifecycle, 'request_verification')
  lifecycle = transitionLifecycle(lifecycle, 'complete_verification')
  if (auditState === 'ready') {
    lifecycle = transitionLifecycle(lifecycle, 'queue_audit')
    lifecycle = transitionLifecycle(lifecycle, 'start_audit')
    lifecycle = transitionLifecycle(lifecycle, 'complete_audit')
  } else {
    lifecycle = transitionLifecycle(lifecycle, 'queue_audit')
    lifecycle = transitionLifecycle(lifecycle, 'start_audit')
    lifecycle = transitionLifecycle(lifecycle, 'complete_audit')
    lifecycle = transitionLifecycle(lifecycle, 'queue_audit')
    lifecycle = transitionLifecycle(lifecycle, 'start_audit')
  }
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
    updatedAt: '2026-09-25T20:00:00Z',
    data: [{
      id: 'audit-1', websiteId: 'website-1', url: 'https://example.com', createdAt: '2026-09-20T00:00:00Z',
      durationMs: 40000, scores: [], issues: [], actions: [],
    }],
  })
}

function seedJob(job: { id: string; websiteId: string; state: 'audit_queued' | 'audit_running' | 'audit_ready' | 'audit_failed_retryable'; createdAt: string; updatedAt: string; auditId?: string; error?: { code: string; message: string; retryable: boolean }; progress?: { pagesMeasured: number; pagesTotal?: number; currentStep: 'discovering' | 'measuring' } }) {
  storageValues.set(tenantKey(principal, 'audit-jobs', job.id), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt: job.updatedAt,
    data: job,
  })
  storageValues.set(tenantKey(principal, 'audit-jobs', `latest/${job.websiteId}`), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt: job.updatedAt,
    data: job.id,
  })
}

function websiteRecord(id = 'website-1', url = 'https://example.com') {
  return {
    id,
    workspace_id: 'workspace-1',
    name: id === 'website-1' ? 'Example' : 'Second',
    url,
    created_by: 'user-1',
    created_at: '2026-09-20T00:00:00Z',
  }
}

/**
 * Routes fetch by URL: session verification, tenant resolution, then the
 * website list for the workspace.
 */
function mockSupabase(records: unknown[] = [websiteRecord()]) {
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
    if (url.includes('/rest/v1/websites') && url.includes('workspace_id=eq.')) {
      return new Response(JSON.stringify(records), { status: 200 })
    }
    return new Response('unexpected request: ' + url, { status: 500 })
  })
}

describe('audits-list function', () => {
  beforeEach(() => {
    storageValues.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('returns the running job alongside the completed audits and websites', async () => {
    stubEnv()
    mockSupabase()
    seedLifecycle('running')
    seedAudit()
    // Fresh timestamps: a running job with no progress for over an hour is
    // resolved to failed on read, so a fixed past date would not stay running.
    const now = new Date().toISOString()
    seedJob({
      id: 'job-1', websiteId: 'website-1', state: 'audit_running',
      createdAt: now, updatedAt: now,
      progress: { pagesMeasured: 3, pagesTotal: 10, currentStep: 'measuring' },
    })

    const response = await handler(signedRequest())
    expect(response.status).toBe(200)
    const payload = await response.json() as { audits: Array<{ id: string }>; websites: Array<{ id: string }>; activeJobs: Array<{ id: string; state: string; progress?: unknown }> }
    // The completed audit stays listed while the second audit runs.
    expect(payload.audits.map(audit => audit.id)).toEqual(['audit-1'])
    expect(payload.websites.map(website => website.id)).toEqual(['website-1'])
    expect(payload.activeJobs).toHaveLength(1)
    expect(payload.activeJobs[0]).toMatchObject({
      id: 'job-1',
      websiteId: 'website-1',
      state: 'audit_running',
      progress: { pagesMeasured: 3, pagesTotal: 10, currentStep: 'measuring' },
    })
  })

  it('keeps the latest failed job listed and excludes a completed job', async () => {
    stubEnv()
    mockSupabase([websiteRecord('website-1'), websiteRecord('website-2', 'https://second.test')])
    seedLifecycle('ready')
    seedAudit()
    seedJob({
      id: 'job-ready', websiteId: 'website-1', state: 'audit_ready',
      createdAt: '2026-09-25T19:00:00Z', updatedAt: '2026-09-25T19:00:00Z', auditId: 'audit-1',
    })
    seedJob({
      id: 'job-failed', websiteId: 'website-2', state: 'audit_failed_retryable',
      createdAt: '2026-09-25T20:00:00Z', updatedAt: '2026-09-25T20:00:00Z',
      error: { code: 'AUDIT_EXECUTION_FAILED', message: 'The audit could not be completed.', retryable: true },
    })

    const response = await handler(signedRequest())
    expect(response.status).toBe(200)
    const payload = await response.json() as { activeJobs: Array<{ id: string; state: string }> }
    expect(payload.activeJobs.map(job => job.id)).toEqual(['job-failed'])
    expect(payload.activeJobs[0].state).toBe('audit_failed_retryable')
  })

  it('returns an empty activeJobs list when nothing is running', async () => {
    stubEnv()
    mockSupabase()
    seedLifecycle('ready')
    seedAudit()

    const response = await handler(signedRequest())
    expect(response.status).toBe(200)
    const payload = await response.json() as { activeJobs: unknown[] }
    expect(payload.activeJobs).toEqual([])
  })

  it('returns 401 without a session', async () => {
    stubEnv()
    mockSupabase()
    const request = new Request('https://ottimo.test/.netlify/functions/audits-list', { method: 'GET' })

    const response = await handler(request)
    expect(response.status).toBe(401)
  })
})
