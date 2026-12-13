import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import handler from '../../netlify/functions/billing-checkout.mts'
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
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', withStripe ? 'whsec_test' : '')
  vi.stubEnv('STRIPE_PRICE_PILOT', withStripe ? 'price_pilot' : '')
  vi.stubEnv('STRIPE_PRICE_ONGOING', withStripe ? 'price_ongoing' : '')
}

function signedRequest(body: unknown): Request {
  return new Request('https://ottimo.test/.netlify/functions/billing-checkout', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: `ottimo_auth=${token({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 3600 })}`,
    },
    body: JSON.stringify(body),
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

/** Routes fetch by URL: Supabase auth/tenant calls, then Stripe API calls. */
function mockApis(subscriptionStatus: number | null = null, subscriptionOverrides: Record<string, unknown> = {}) {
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
    if (url.includes('/rest/v1/paid_audit_requests') && method === 'POST') {
      return new Response(JSON.stringify([{ id: 'request-1' }]), { status: 201 })
    }
    if (url.includes('api.stripe.com/v1/prices/price_pilot')) {
      return new Response(JSON.stringify({ id: 'price_pilot', currency: 'gbp', unit_amount: 20_000, type: 'one_time' }), { status: 200 })
    }
    if (url.includes('api.stripe.com/v1/prices/price_ongoing')) {
      return new Response(JSON.stringify({ id: 'price_ongoing', currency: 'gbp', unit_amount: 50_000, type: 'recurring', recurring: { interval: 'month', interval_count: 1 } }), { status: 200 })
    }
    if (url.includes('api.stripe.com/v1/checkout/sessions') && method === 'POST') {
      return new Response(JSON.stringify({
        id: 'cs_test', url: 'https://checkout.stripe.com/pay/cs_test', customer: 'cus_test', subscription: null,
      }), { status: 200 })
    }
    if (url.includes('api.stripe.com/v1/subscriptions/') && method === 'GET') {
      if (subscriptionStatus === null) return new Response('not found', { status: 404 })
      return new Response(JSON.stringify(subscriptionResponse(subscriptionOverrides)), { status: subscriptionStatus })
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

describe('billing-checkout function', () => {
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

    const response = await handler(signedRequest({ plan: 'improve' }))
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: { code: 'AUTHENTICATION_REQUIRED' } })
  })

  it('answers 503 when Stripe is not configured', async () => {
    stubEnv(false)
    mockApis()

    const response = await handler(signedRequest({ plan: 'improve' }))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: 'BILLING_NOT_CONFIGURED' } })
  })

  it('rejects a plan that is not sold', async () => {
    stubEnv()
    mockApis()

    for (const offer of ['free', 'enterprise', undefined]) {
      const response = await handler(signedRequest({ offer }))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: 'INVALID_OFFER' } })
    }
  })

  it('creates a one-time Checkout session for the £200 pilot', async () => {
    stubEnv()
    vi.stubEnv('OTTIMO_PAID_AUDIT_WORKER_READY', 'true')
    const fetchMock = mockApis()

    const response = await handler(signedRequest({ offer: 'pilot', websiteUrl: 'https://example.com' }))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: 'AUDIT_WORKER_NOT_CONFIGURED' } })
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/checkout/sessions'), expect.any(Object))
  })

  it('keeps pilot checkout closed even if a stale worker-ready flag is set', async () => {
    stubEnv()
    mockApis()
    vi.stubEnv('OTTIMO_PAID_AUDIT_WORKER_READY', '')

    const response = await handler(signedRequest({ offer: 'pilot', websiteUrl: 'https://example.com' }))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: 'AUDIT_WORKER_NOT_CONFIGURED' } })
  })

  it('reuses the stored Stripe customer when one exists', async () => {
    stubEnv()
    const fetchMock = mockApis()
    seedBilling({
      plan: 'free',
      stripeCustomerId: 'cus_previous',
      status: 'canceled',
      updatedAt: '2026-12-09T14:00:00.000Z',
    })

    const response = await handler(signedRequest({ offer: 'ongoing' }))
    expect(response.status).toBe(200)
    const checkoutCall = fetchMock.mock.calls.find(call => String(call[0]).includes('/checkout/sessions'))
    const params = new URLSearchParams(String((checkoutCall?.[1] as RequestInit).body))
    expect(params.get('customer')).toBe('cus_previous')
    expect(params.get('line_items[0][price]')).toBe('price_ongoing')
  })

  it('refuses a second checkout while a subscription is active', async () => {
    stubEnv()
    const fetchMock = mockApis(200)
    seedBilling({
      plan: 'improve',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      status: 'active',
      updatedAt: '2026-12-09T14:00:00.000Z',
    })

    const response = await handler(signedRequest({ offer: 'ongoing' }))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'PLAN_ALREADY_ACTIVE' } })
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/checkout/sessions'),
      expect.any(Object),
    )
  })

  it('repairs a stale record and proceeds when the stored subscription is gone in Stripe', async () => {
    stubEnv()
    mockApis(null)
    seedBilling({
      plan: 'improve',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_gone',
      status: 'active',
      updatedAt: '2026-12-09T14:00:00.000Z',
    })

    const response = await handler(signedRequest({ offer: 'ongoing' }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ url: 'https://checkout.stripe.com/pay/cs_test' })
    expect(readBilling()).toMatchObject({ plan: 'free', stripeCustomerId: 'cus_test' })
    expect(readBilling()?.stripeSubscriptionId).toBeUndefined()
  })
})
