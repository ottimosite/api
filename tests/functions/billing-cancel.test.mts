import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import handler from '../../netlify/functions/billing-cancel.mts'
import { STORAGE_SCHEMA_VERSION, type ServerStorageAdapter } from '../../src/services/persistence'
import { billingKey } from '../../src/services/billing-plans'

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
}

function signedRequest(): Request {
  return new Request('https://ottimo.test/.netlify/functions/billing-cancel', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: `ottimo_auth=${token({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 3600 })}`,
    },
    body: JSON.stringify({}),
  })
}

function subscriptionResponse(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sub_test',
    customer: 'cus_test',
    status: 'active',
    current_period_end: 1790000000,
    cancel_at_period_end: false,
    items: { data: [{ price: { id: 'price_improve' } }] },
    metadata: { tenant_id: 'workspace-1', plan: 'improve' },
    ...overrides,
  }
}

function mockApis(subscriptionOverrides: Record<string, unknown> = {}) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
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
    if (url.includes('api.stripe.com/v1/subscriptions/sub_test') && method === 'GET') {
      return new Response(JSON.stringify(subscriptionResponse(subscriptionOverrides)), { status: 200 })
    }
    if (url.includes('api.stripe.com/v1/subscriptions/sub_test') && method === 'POST') {
      return new Response(JSON.stringify(subscriptionResponse({ ...subscriptionOverrides, cancel_at_period_end: true })), { status: 200 })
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

function readBilling() {
  const envelope = storageValues.get(billingKey('workspace-1')) as { data: Record<string, unknown> } | undefined
  return envelope?.data
}

describe('billing-cancel function', () => {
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

  it('answers 503 when Stripe is not configured', async () => {
    stubEnv(false)
    mockApis()
    seedBilling({
      plan: 'improve',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      status: 'active',
      updatedAt: '2026-12-09T14:00:00.000Z',
    })

    const response = await handler(signedRequest())
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: 'BILLING_NOT_CONFIGURED' } })
  })

  it('refuses a workspace with no subscription to cancel', async () => {
    stubEnv()
    const fetchMock = mockApis()

    const response = await handler(signedRequest())
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'NO_ACTIVE_SUBSCRIPTION' } })
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('api.stripe.com'),
      expect.any(Object),
    )
  })

  it('cancels at period end and records it, keeping the paid plan until then', async () => {
    stubEnv()
    const fetchMock = mockApis()
    seedBilling({
      plan: 'improve',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      status: 'active',
      updatedAt: '2026-12-09T14:00:00.000Z',
    })

    const response = await handler(signedRequest())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      cancelAtPeriodEnd: true,
      currentPeriodEnd: '2026-09-21T14:13:20.000Z',
      plan: 'improve',
    })
    expect(readBilling()).toMatchObject({
      plan: 'improve',
      status: 'active',
      cancelAtPeriodEnd: true,
      currentPeriodEnd: '2026-09-21T14:13:20.000Z',
    })

    const cancelCall = fetchMock.mock.calls.find(
      call => String(call[0]).includes('/subscriptions/sub_test') && (call[1] as RequestInit)?.method === 'POST',
    )
    expect(cancelCall).toBeDefined()
    expect(new URLSearchParams(String((cancelCall?.[1] as RequestInit).body)).get('cancel_at_period_end')).toBe('true')
  })

  it('is a no-op when the subscription is already set to cancel', async () => {
    stubEnv()
    const fetchMock = mockApis({ cancel_at_period_end: true })
    seedBilling({
      plan: 'improve',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      status: 'active',
      cancelAtPeriodEnd: true,
      updatedAt: '2026-12-09T14:00:00.000Z',
    })

    const response = await handler(signedRequest())
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ cancelAtPeriodEnd: true, plan: 'improve' })
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/subscriptions/sub_test'),
      expect.objectContaining({ method: 'POST' }),
    )
  })
})
