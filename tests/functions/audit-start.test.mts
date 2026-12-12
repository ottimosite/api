import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import handler from '../../netlify/functions/audit-start.mts'
import { initialLifecycle, transitionLifecycle } from '../../src/services/account-lifecycle'
import { STORAGE_SCHEMA_VERSION, tenantKey, type PersistedEnvelope, type ServerStorageAdapter } from '../../src/services/persistence'
import { monthKey } from '../../src/services/audit-usage'
import { billingKey } from '../../src/services/billing-plans'

const { storageValues } = vi.hoisted(() => ({ storageValues: new Map<string, unknown>() }))

/**
 * The storage adapter is the REAL DurableServerStorageAdapter over the same
 * in-memory map the seeds write to — not an unvalidating fake. PR #334's
 * idempotency lookup reads `tenant/<id>/audit-jobs/latest/<websiteId>`,
 * which the adapter's key pattern rejected, and the old Map fake never
 * validated keys, so CI stayed green while every live audit failed with
 * INVALID_STORAGE_KEY. Any key shape the repository builds must pass the
 * adapter's own validation here, exactly as in production.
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
  vi.stubEnv('OTTIMO_AUDIT_WORKER_SECRET', 'worker-secret')
}

function signedRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://ottimo.test/.netlify/functions/audit-start', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: 'ottimo_auth=' + encodeURIComponent(token({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 3600 })),
      ...headers,
    },
    body: JSON.stringify(body),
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

function seedJob(job: { id: string; websiteId: string; state: 'audit_queued' | 'audit_running'; createdAt: string; updatedAt: string }) {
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

/** Seed `count` completed audits for this month (M6 usage record). */
function seedMonthlyUsage(count: number) {
  const month = monthKey(new Date())
  storageValues.set(`tenant/workspace-1/usage/${month}`, {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt: new Date().toISOString(),
    data: { month, auditIds: Array.from({ length: count }, (_, i) => `audit-${i + 1}`) },
  })
}

function seedBilling(record: Record<string, unknown>) {
  storageValues.set(billingKey('workspace-1'), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt: '2026-12-09T14:00:00.000Z',
    data: record,
  })
}

function partnerBilling(): Record<string, unknown> {
  return {
    plan: 'partner',
    stripeCustomerId: 'cus_test',
    stripeSubscriptionId: 'sub_test',
    status: 'active',
    updatedAt: '2026-12-09T14:00:00.000Z',
  }
}

function readJob(jobId: string) {
  const envelope = storageValues.get(tenantKey(principal, 'audit-jobs', jobId)) as PersistedEnvelope<{ state: string; error?: { code: string } }> | undefined
  return envelope?.data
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
 * lookup/insert, then the background worker invocation.
 */
function mockSupabase(dedupe: unknown[] = [], byId: unknown[] = [websiteRecord()], list: unknown[] = []) {
  const rateCounts = new Map<string, number>()
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.includes('/rest/v1/rpc/consume_rate_limit')) {
      const body = JSON.parse(String((init as RequestInit)?.body)) as { p_bucket_key: string; p_max_requests: number }
      const next = (rateCounts.get(body.p_bucket_key) ?? 0) + 1
      rateCounts.set(body.p_bucket_key, next)
      return new Response(String(next <= body.p_max_requests), { status: 200 })
    }
    const method = (init as RequestInit | undefined)?.method ?? 'GET'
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
    if (url.includes('/rest/v1/websites') && method === 'GET' && url.includes('url=eq.')) {
      return new Response(JSON.stringify(dedupe), { status: 200 })
    }
    // `&id=eq.` (not `id=eq.`): the workspace list query carries
    // `workspace_id=eq.`, which contains `id=eq.` as a substring, so a
    // bare `id=eq.` match hijacks the list and returns the by-id fixture
    // instead of the list — that is what broke the bare-URL test (the
    // handler "found" a website that was never listed and never created
    // one). The by-id lookup is the only query with `&id=eq.`.
    if (url.includes('/rest/v1/websites') && method === 'GET' && url.includes('&id=eq.')) {
      return new Response(JSON.stringify(byId), { status: 200 })
    }
    // The workspace website list (M6 site cap): the dedupe and by-id
    // lookups above also carry workspace_id=eq., so they match first.
    if (url.includes('/rest/v1/websites') && method === 'GET' && url.includes('workspace_id=eq.')) {
      return new Response(JSON.stringify(list), { status: 200 })
    }
    if (url.includes('/rest/v1/websites') && method === 'POST') {
      return new Response(JSON.stringify([websiteRecord()]), { status: 201 })
    }
    if (url.includes('/.netlify/functions/audit-site-background')) {
      return new Response(null, { status: 202 })
    }
    return new Response('unexpected request: ' + url, { status: 500 })
  })
}

describe('audit-start function', () => {
  beforeEach(() => {
    storageValues.clear()
    seedVerifiedLifecycle()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('returns 503 when the audit worker secret is not configured', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'public-key')
    vi.stubEnv('SUPABASE_SECRET_KEY', 'secret-key')
    vi.stubEnv('OTTIMO_AUDIT_WORKER_SECRET', '')

    const response = await handler(signedRequest({ websiteId: 'website-1' }))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: 'AUDIT_SERVICE_NOT_CONFIGURED' } })
  })

  it('queues an audit for a website id in the workspace', async () => {
    stubEnv()
    mockSupabase()

    const response = await handler(signedRequest({ websiteId: 'website-1' }))
    expect(response.status).toBe(202)
    const payload = await response.json() as { jobId: string; state: string; websiteId: string }
    expect(payload.state).toBe('audit_queued')
    expect(payload.websiteId).toBe('website-1')
    expect(payload.jobId).toBeTruthy()
  })

  it('returns 404 for a website id outside the workspace', async () => {
    stubEnv()
    mockSupabase([], [])

    const response = await handler(signedRequest({ websiteId: 'website-2' }))
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'WEBSITE_NOT_FOUND' } })
  })

  it('creates the website record for a bare URL and queues the audit', async () => {
    stubEnv()
    const fetchMock = mockSupabase()

    const response = await handler(signedRequest({ url: 'HTTPS://Example.COM:443/' }))
    expect(response.status).toBe(202)
    const payload = await response.json() as { jobId: string; state: string; websiteId: string }
    expect(payload.state).toBe('audit_queued')
    expect(payload.websiteId).toBe('website-1')

    // The insert stores the canonical URL.
    const posted = fetchMock.mock.calls.find(call => String(call[0]).endsWith('/rest/v1/websites'))
    expect(posted?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({
        workspace_id: 'workspace-1',
        name: 'example.com',
        url: 'https://example.com',
        created_by: 'user-1',
      }),
    })
  })

  it('reuses the existing website for a URL that is already in the workspace', async () => {
    stubEnv()
    const fetchMock = mockSupabase([websiteRecord()])

    const response = await handler(signedRequest({ url: 'https://example.com/' }))
    expect(response.status).toBe(202)
    expect(await response.json()).toMatchObject({ websiteId: 'website-1' })
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/rest/v1/websites'),
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('rejects an invalid URL without queueing', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/rpc/consume_rate_limit')) return new Response('true', { status: 200 })
      if (String(input).includes('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: 'user-1', email_confirmed_at: '2026-09-24T22:00:00Z' }), { status: 200 })
      }
      if (String(input).includes('/rest/v1/workspace_members?select=workspace_id')) {
        return new Response(JSON.stringify([{ workspace_id: 'workspace-1' }]), { status: 200 })
      }
      if (String(input).includes('/rest/v1/workspaces?select=')) {
        return new Response(JSON.stringify([{
          id: 'workspace-1', name: 'My Ottimo workspace', created_by: 'user-1', created_at: '2026-09-20T00:00:00Z',
        }]), { status: 200 })
      }
      return new Response('unexpected request', { status: 500 })
    })

    const response = await handler(signedRequest({ url: 'not a url' }))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_WEBSITE' } })
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/rest/v1/websites'),
      expect.any(Object),
    )
  })

  it('returns the existing job when the same audit is submitted again', async () => {
    stubEnv()
    const fetchMock = mockSupabase()
    const now = new Date().toISOString()
    seedQueuedLifecycle(now)
    seedJob({ id: 'job-existing', websiteId: 'website-1', state: 'audit_queued', createdAt: now, updatedAt: now })

    const response = await handler(signedRequest({ websiteId: 'website-1' }))
    expect(response.status).toBe(202)
    expect(await response.json()).toMatchObject({ jobId: 'job-existing', state: 'audit_queued', websiteId: 'website-1' })
    // No duplicate queue and no second worker invocation.
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/.netlify/functions/audit-site-background'),
      expect.any(Object),
    )
    expect(readJob('job-existing')).toMatchObject({ state: 'audit_queued' })
  })

  it('recovers a stale queued job and queues a fresh audit', async () => {
    stubEnv()
    const fetchMock = mockSupabase()
    seedQueuedLifecycle('2026-09-25T20:01:00Z')
    seedJob({ id: 'job-stale', websiteId: 'website-1', state: 'audit_queued', createdAt: '2026-09-25T20:01:00Z', updatedAt: '2026-09-25T20:01:00Z' })

    const response = await handler(signedRequest({ websiteId: 'website-1' }))
    expect(response.status).toBe(202)
    const payload = await response.json() as { jobId: string; state: string }
    expect(payload.state).toBe('audit_queued')
    expect(payload.jobId).not.toBe('job-stale')
    expect(readJob('job-stale')).toMatchObject({ state: 'audit_failed_retryable', error: { code: 'AUDIT_STALE_JOB' } })
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/.netlify/functions/audit-site-background'),
      expect.any(Object),
    )
  })

  it('refuses a different website while a recent audit is still in flight', async () => {
    stubEnv()
    const fetchMock = mockSupabase()
    // Lifecycle queued recently, but no latest-job pointer for website-1:
    // the active audit belongs to another website (or predates the pointer).
    seedQueuedLifecycle(new Date().toISOString())

    const response = await handler(signedRequest({ websiteId: 'website-1' }))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'AUDIT_ALREADY_RUNNING' } })
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/.netlify/functions/audit-site-background'),
      expect.any(Object),
    )
  })

  it('refuses a bare URL when the workspace already has its 1 website (M6 site cap)', async () => {
    stubEnv()
    const fetchMock = mockSupabase([], [websiteRecord()], [websiteRecord()])

    const response = await handler(signedRequest({ url: 'https://other.example' }))
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({
      error: {
        code: 'WEBSITE_LIMIT_REACHED',
        message: 'You can add up to 1 website per workspace. This workspace already has 1 website.',
      },
    })
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/rest/v1/websites'),
      expect.objectContaining({ method: 'POST' }),
    )
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/.netlify/functions/audit-site-background'),
      expect.any(Object),
    )
  })

  it('refuses to queue when the workspace has used all 10 audits this month (M6 monthly cap)', async () => {
    stubEnv()
    const fetchMock = mockSupabase()
    seedMonthlyUsage(10)

    const response = await handler(signedRequest({ websiteId: 'website-1' }))
    expect(response.status).toBe(429)
    expect(await response.json()).toMatchObject({
      error: {
        code: 'AUDIT_MONTHLY_LIMIT_REACHED',
        message: expect.stringMatching(/^You've used all 10 audits for this month\. Your allowance renews on 1 /),
      },
    })
    expect(response.headers.get('retry-after')).toMatch(/^\d+$/)
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/.netlify/functions/audit-site-background'),
      expect.any(Object),
    )
  })

  it('queues an audit when the workspace is under the 10-audit monthly cap', async () => {
    stubEnv()
    mockSupabase()
    seedMonthlyUsage(9)

    const response = await handler(signedRequest({ websiteId: 'website-1' }))
    expect(response.status).toBe(202)
    const payload = await response.json() as { jobId: string; state: string }
    expect(payload.state).toBe('audit_queued')
    expect(payload.jobId).toBeTruthy()
  })

  it('returns the existing running audit even when the monthly cap is used up (M6: reuse is not a new audit)', async () => {
    stubEnv()
    mockSupabase()
    seedMonthlyUsage(10)
    const now = new Date().toISOString()
    seedQueuedLifecycle(now)
    seedJob({ id: 'job-existing', websiteId: 'website-1', state: 'audit_queued', createdAt: now, updatedAt: now })

    const response = await handler(signedRequest({ websiteId: 'website-1' }))
    expect(response.status).toBe(202)
    expect(await response.json()).toMatchObject({ jobId: 'job-existing', state: 'audit_queued', websiteId: 'website-1' })
  })

  it('refuses to queue for a Partner workspace that used all 10 audits (M5: paid tiers share the 10/month cap)', async () => {
    stubEnv()
    mockSupabase()
    seedMonthlyUsage(10)
    seedBilling(partnerBilling())

    // Partner's audit cap is the free number (10/month) by design — the
    // tier difference is the expert work, not the quota — so 10 used is
    // still the cap. This test pins the shared cap; raise PLAN_LIMITS
    // to move it.
    const response = await handler(signedRequest({ websiteId: 'website-1' }))
    expect(response.status).toBe(429)
    expect(await response.json()).toMatchObject({
      error: { code: 'AUDIT_MONTHLY_LIMIT_REACHED' },
    })
  })

  it('creates the website for a bare URL on a Partner workspace with one site already (M5: 3 sites)', async () => {
    stubEnv()
    mockSupabase([], [websiteRecord()], [websiteRecord()])
    seedBilling(partnerBilling())

    const response = await handler(signedRequest({ url: 'https://other.example' }))
    expect(response.status).toBe(202)
    const payload = await response.json() as { jobId: string; state: string; websiteId: string }
    expect(payload.state).toBe('audit_queued')
    expect(payload.websiteId).toBe('website-1')
  })

  it('rate-limits audit starts from one IP (M6 burst guard)', async () => {
    stubEnv()
    mockSupabase()

    const statuses: number[] = []
    let rateLimitedBody: unknown
    let rateLimitedHeaders: Headers | undefined
    for (let i = 0; i < 31; i++) {
      const response = await handler(signedRequest({ websiteId: 'website-1' }, { 'x-nf-client-connection-ip': '203.0.113.99' }))
      statuses.push(response.status)
      if (i === 30) {
        rateLimitedBody = await response.json()
        rateLimitedHeaders = response.headers
      }
    }

    // The first call queues the audit; the rest reuse the active job.
    expect(statuses.slice(0, 30)).toEqual(Array(30).fill(202))
    expect(statuses[30]).toBe(429)
    expect(rateLimitedBody).toMatchObject({ error: { code: 'RATE_LIMITED' } })
    expect(rateLimitedHeaders?.get('retry-after')).toMatch(/^\d+$/)
  })
})
