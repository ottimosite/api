import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import handler from '../../netlify/functions/billing-status.mts'
import { STORAGE_SCHEMA_VERSION, type ServerStorageAdapter } from '../../src/services/persistence'
import { billingKey } from '../../src/services/billing-plans'
import { monthKey } from '../../src/services/audit-usage'

const { storageValues } = vi.hoisted(() => ({ storageValues: new Map<string, unknown>() }))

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

function token(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return header + '.' + body + '.signature'
}

function stubEnv(withStripe = true) {
  vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
  vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'public-key')
  vi.stubEnv('SUPABASE_SECRET_KEY', 'secret-key')
  vi.stubEnv('STRIPE_SECRET_KEY', withStripe ? 'sk_test' : '')
  vi.stubEnv('STRIPE_PRICE_IMPROVE', withStripe ? 'price_improve' : '')
  vi.stubEnv('STRIPE_PRICE_PARTNER', withStripe ? 'price_partner' : '')
  vi.stubEnv('STRIPE_PRICE_ONGOING', withStripe ? 'price_ongoing' : '')
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', withStripe ? 'whsec_test' : '')
}

function signedRequest(): Request {
  return new Request('https://ottimo.test/.netlify/functions/billing-status', {
    method: 'GET',
    headers: {
      accept: 'application/json',
      cookie: `ottimo_auth=${token({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 3600 })}`,
    },
  })
}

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
    return new Response('unexpected request: ' + url, { status: 500 })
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

function seedMonthlyUsage(count: number) {
  const month = monthKey(new Date())
  storageValues.set(`tenant/workspace-1/usage/${month}`, {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt: new Date().toISOString(),
    data: { month, auditIds: Array.from({ length: count }, (_, i) => `audit-${i + 1}`) },
  })
}

describe('billing-status function', () => {
  beforeEach(() => {
    storageValues.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('rejects an unauthenticated request', async () => {
    stubEnv()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unauthorized', { status: 401 }))

    const response = await handler(signedRequest())
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: { code: 'AUTHENTICATION_REQUIRED' } })
  })

  it('reports the free plan with M6 limits when no billing record exists', async () => {
    stubEnv()
    mockSupabase()

    const response = await handler(signedRequest())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      plan: 'free',
      configured: true,
      pilotAvailable: false,
      limits: { auditsPerMonth: null, maxWebsitesPerWorkspace: 1, maxPagesPerAudit: 3 },
      subscription: null,
      auditsUsedThisMonth: 0,
    })
  })

  it('reports a paying workspace’s plan, limits and subscription state', async () => {
    stubEnv()
    mockSupabase()
    seedBilling({
      plan: 'partner',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      status: 'active',
      currentPeriodEnd: '2027-01-09T00:00:00.000Z',
      cancelAtPeriodEnd: false,
      updatedAt: '2026-12-09T14:00:00.000Z',
    })
    seedMonthlyUsage(3)

    const response = await handler(signedRequest())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      plan: 'partner',
      configured: true,
      pilotAvailable: false,
      limits: { auditsPerMonth: null, maxWebsitesPerWorkspace: 3, maxPagesPerAudit: 3 },
      subscription: { status: 'active', currentPeriodEnd: '2027-01-09T00:00:00.000Z', cancelAtPeriodEnd: false },
      auditsUsedThisMonth: 3,
    })
  })

  it('reports billing as not configured when the Stripe keys are missing', async () => {
    stubEnv(false)
    mockSupabase()

    const response = await handler(signedRequest())
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ plan: 'free', configured: false })
  })
})
