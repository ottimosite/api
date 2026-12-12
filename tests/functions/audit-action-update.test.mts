import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import handler from '../../netlify/functions/audit-action-update.mts'
import { initialLifecycle, transitionLifecycle } from '../../src/services/account-lifecycle'
import { STORAGE_SCHEMA_VERSION, tenantKey, type PersistedEnvelope, type ServerStorageAdapter } from '../../src/services/persistence'

const { storageValues } = vi.hoisted(() => ({ storageValues: new Map<string, unknown>() }))

/**
 * The storage adapter is the REAL DurableServerStorageAdapter over the same
 * in-memory map the seeds write to — not an unvalidating fake. Any key
 * shape the repository builds must pass the adapter's own validation here,
 * exactly as in production.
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

function signedRequest(body: unknown): Request {
  return new Request('https://ottimo.test/.netlify/functions/audit-action-update', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: 'ottimo_auth=' + encodeURIComponent(token({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 3600 })),
    },
    body: JSON.stringify(body),
  })
}

function seedReleasedLifecycle() {
  let lifecycle = initialLifecycle('2026-09-25T20:00:00Z')
  lifecycle = transitionLifecycle(lifecycle, 'start_onboarding')
  lifecycle = transitionLifecycle(lifecycle, 'request_verification')
  lifecycle = transitionLifecycle(lifecycle, 'complete_verification')
  lifecycle = transitionLifecycle(lifecycle, 'queue_audit')
  lifecycle = transitionLifecycle(lifecycle, 'start_audit')
  lifecycle = transitionLifecycle(lifecycle, 'complete_audit')
  storageValues.set(tenantKey(principal, 'lifecycle'), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt: '2026-09-25T20:00:00Z',
    data: lifecycle,
  })
}

function action(overrides: Record<string, unknown> = {}) {
  return {
    id: 'action-1',
    issueId: 'issue-1',
    fingerprint: 'performance|test|fix',
    title: 'Improve test performance',
    category: 'performance',
    severity: 'high',
    impact: 'high',
    confidence: 'high',
    effort: 'low',
    priorityScore: 90,
    status: 'open',
    lifecycleStatus: 'planned',
    affectedPages: ['https://example.com'],
    affectedResources: [],
    evidenceCount: 1,
    dependencies: [],
    implementationSteps: ['Review evidence', 'Apply the performance fix'],
    verification: [{ description: 'The finding is no longer reported.', affectedPages: ['https://example.com'] }],
    expectedOutcome: 'Faster page experience.',
    priority: { impact: 80, severity: 80, confidence: 1, effort: 1, evidence: 2, score: 90 },
    ...overrides,
  }
}

function seedAudit(actions: unknown[]) {
  storageValues.set(tenantKey(principal, 'audits'), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt: '2026-09-25T20:00:00Z',
    data: [{
      id: 'audit-1',
      websiteId: 'website-1',
      url: 'https://example.com',
      createdAt: '2026-09-25T20:00:00Z',
      score: 82,
      durationMs: 100,
      scores: [],
      issues: [],
      actions,
    }],
  })
}

function readAudits() {
  const envelope = storageValues.get(tenantKey(principal, 'audits')) as PersistedEnvelope<Array<{ actions: Array<Record<string, unknown>> }>> | undefined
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
 * Routes fetch by URL: session verification, tenant resolution, then the
 * website lookup saveAudit uses to enforce workspace ownership.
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
    if (url.includes('/rest/v1/websites') && url.includes('workspace_id=eq.')) {
      return new Response(JSON.stringify([websiteRecord()]), { status: 200 })
    }
    return new Response('unexpected request: ' + url, { status: 500 })
  })
}

describe('audit-action-update function', () => {
  beforeEach(() => {
    storageValues.clear()
    seedReleasedLifecycle()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('rejects unsupported methods and missing configuration', async () => {
    expect((await handler(new Request('https://ottimo.test', { method: 'GET' })))).toHaveProperty('status', 405)

    vi.stubEnv('SUPABASE_URL', '')
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', '')
    vi.stubEnv('SUPABASE_SECRET_KEY', '')
    expect((await handler(signedRequest({ auditId: 'audit-1', actionId: 'action-1', lifecycleStatus: 'in_progress' })))).toHaveProperty('status', 503)
  })

  it('rejects invalid input without contacting the provider', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unused', { status: 400 }))

    for (const body of [
      { actionId: 'action-1', lifecycleStatus: 'in_progress' },
      { auditId: 'audit-1', lifecycleStatus: 'in_progress' },
      { auditId: 'audit-1', actionId: 'action-1' },
      { auditId: 'audit-1', actionId: 'action-1', lifecycleStatus: 'done' },
      { auditId: 'audit-1', actionId: 'action-1', owner: 'x'.repeat(161) },
    ]) {
      const response = await handler(signedRequest(body))
      expect(response.status).toBe(400)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects an unauthenticated request', async () => {
    stubEnv()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unauthorized', { status: 401 }))

    const response = await handler(signedRequest({ auditId: 'audit-1', actionId: 'action-1', lifecycleStatus: 'in_progress' }))
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: { code: 'AUTHENTICATION_REQUIRED' } })
  })

  it('returns 404 for an audit or action outside the workspace', async () => {
    stubEnv()
    mockSupabase()
    seedAudit([action()])

    const missingAudit = await handler(signedRequest({ auditId: 'audit-2', actionId: 'action-1', lifecycleStatus: 'in_progress' }))
    expect(missingAudit.status).toBe(404)
    expect(await missingAudit.json()).toMatchObject({ error: { code: 'AUDIT_NOT_FOUND' } })

    const missingAction = await handler(signedRequest({ auditId: 'audit-1', actionId: 'action-2', lifecycleStatus: 'in_progress' }))
    expect(missingAction.status).toBe(404)
    expect(await missingAction.json()).toMatchObject({ error: { code: 'ACTION_NOT_FOUND' } })
  })

  it('persists a lifecycle transition on the server audit', async () => {
    stubEnv()
    mockSupabase()
    seedAudit([action()])

    const response = await handler(signedRequest({ auditId: 'audit-1', actionId: 'action-1', lifecycleStatus: 'in_progress' }))
    expect(response.status).toBe(200)
    const payload = await response.json() as { audit: { actions: Array<{ lifecycleStatus: string; status: string }> } }
    expect(payload.audit.actions[0].lifecycleStatus).toBe('in_progress')
    expect(payload.audit.actions[0].status).toBe('in_progress')

    // The stored envelope carries the new state: a later read (any
    // browser, any device) sees the transition.
    const stored = readAudits()?.[0].actions[0]
    expect(stored?.lifecycleStatus).toBe('in_progress')
    expect(stored?.status).toBe('in_progress')
  })

  it('rejects a lifecycle change that is not allowed from the current state', async () => {
    stubEnv()
    mockSupabase()
    seedAudit([action()])

    const response = await handler(signedRequest({ auditId: 'audit-1', actionId: 'action-1', lifecycleStatus: 'resolved' }))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_ACTION_TRANSITION' } })
    expect(readAudits()?.[0].actions[0].lifecycleStatus).toBe('planned')
  })

  it('blocks verification while a prerequisite action is unresolved', async () => {
    stubEnv()
    mockSupabase()
    seedAudit([
      action({ id: 'action-1', lifecycleStatus: 'planned' }),
      action({
        id: 'action-2',
        lifecycleStatus: 'in_progress',
        dependencies: [{ id: 'action-1', description: 'Do the first fix first.', blocking: true }],
      }),
    ])

    const response = await handler(signedRequest({ auditId: 'audit-1', actionId: 'action-2', lifecycleStatus: 'verification' }))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'ACTION_TRANSITION_BLOCKED' } })
  })

  it('persists work context on the server audit', async () => {
    stubEnv()
    mockSupabase()
    seedAudit([action()])

    const response = await handler(signedRequest({ auditId: 'audit-1', actionId: 'action-1', owner: 'Adrian', implementationNotes: 'Fix the render-blocking script.' }))
    expect(response.status).toBe(200)
    const stored = readAudits()?.[0].actions[0]
    expect(stored?.work).toMatchObject({
      owner: 'Adrian',
      implementationNotes: 'Fix the render-blocking script.',
      originatingFindingId: 'issue-1',
      originatingAuditId: 'audit-1',
    })
  })
})
