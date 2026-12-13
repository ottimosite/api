import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import handler from '../../netlify/functions/billing-webhook.mts'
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

const WEBHOOK_SECRET = 'whsec_test_secret'

function stubEnv(withWebhookSecret = true) {
  vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co')
  vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'public-key')
  vi.stubEnv('SUPABASE_SECRET_KEY', 'secret-key')
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test')
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', withWebhookSecret ? WEBHOOK_SECRET : '')
  vi.stubEnv('STRIPE_PRICE_IMPROVE', 'price_improve')
  vi.stubEnv('STRIPE_PRICE_PARTNER', 'price_partner')
  vi.stubEnv('STRIPE_PRICE_ONGOING', 'price_partner')
}

function sign(payload: string, timestamp: number): string {
  const signature = createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${payload}`, 'utf8').digest('hex')
  return `t=${timestamp},v1=${signature}`
}

function webhookRequest(payload: string, signature: string | null): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (signature) headers['stripe-signature'] = signature
  return new Request('https://ottimo.test/.netlify/functions/billing-webhook', {
    method: 'POST',
    headers,
    body: payload,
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

/** The webhook only calls Stripe to fetch a subscription after checkout. */
function mockStripeFetch(subscriptionStatus: number | null = 200, overrides: Record<string, unknown> = {}) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes('api.stripe.com/v1/subscriptions/')) {
      if (subscriptionStatus === null) return new Response('not found', { status: 404 })
      return new Response(JSON.stringify(subscriptionResponse(overrides)), { status: subscriptionStatus })
    }
    return new Response('unexpected request: ' + url, { status: 500 })
  })
}

function readBilling() {
  const envelope = storageValues.get(billingKey('workspace-1')) as { data: Record<string, unknown> } | undefined
  return envelope?.data
}

function seedBilling(record: Record<string, unknown>) {
  storageValues.set(billingKey('workspace-1'), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: 'workspace-1',
    updatedAt: '2026-12-09T14:00:00.000Z',
    data: record,
  })
}

describe('billing-webhook function', () => {
  beforeEach(() => {
    storageValues.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('answers 503 when the webhook secret is not set', async () => {
    stubEnv(false)
    const response = await handler(webhookRequest('{}', null))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: 'BILLING_NOT_CONFIGURED' } })
  })

  it('rejects an event with a bad signature before doing anything', async () => {
    stubEnv()
    const fetchMock = mockStripeFetch()
    const payload = JSON.stringify({ id: 'evt_test', type: 'checkout.session.completed', data: { object: {} } })
    const response = await handler(webhookRequest(payload, 't=1790000000,v1=deadbeef'))
    expect(response.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readBilling()).toBeUndefined()
  })

  it('rejects a payload that is not JSON', async () => {
    stubEnv()
    const payload = 'not json'
    const response = await handler(webhookRequest(payload, sign(payload, Math.floor(Date.now() / 1000))))
    expect(response.status).toBe(400)
  })

  it('sets the plan on checkout.session.completed', async () => {
    stubEnv()
    mockStripeFetch()
    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = JSON.stringify({
      id: 'evt_checkout',
      type: 'checkout.session.completed',
      created: 1790000000,
      data: {
        object: {
          id: 'cs_test',
          customer: 'cus_test',
          subscription: 'sub_test',
          mode: 'subscription',
          payment_status: 'paid',
          metadata: { tenant_id: 'workspace-1', plan: 'improve' },
        },
      },
    })
    const response = await handler(webhookRequest(payload, sign(payload, nowSeconds)))
    expect(response.status).toBe(200)
    expect(readBilling()).toMatchObject({
      plan: 'improve',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      status: 'active',
      currentPeriodEnd: '2026-09-21T14:13:20.000Z',
      cancelAtPeriodEnd: false,
    })
  })

  it('queues a paid £200 pilot request only after verified payment', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = JSON.stringify({
      id: 'evt_pilot_paid', type: 'checkout.session.completed', created: nowSeconds,
      data: { object: {
        id: 'cs_pilot', mode: 'payment', payment_status: 'paid', amount_total: 20_000,
        currency: 'gbp', payment_intent: 'pi_pilot',
        metadata: { tenant_id: 'workspace-1', offer: 'pilot', request_id: 'request-1' },
      } },
    })
    const response = await handler(webhookRequest(payload, sign(payload, nowSeconds)))
    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/rest/v1/paid_audit_requests?id=eq.request-1&workspace_id=eq.workspace-1&status=eq.checkout_pending'),
      expect.objectContaining({ method: 'PATCH' }),
    )
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
      status: 'paid', stripe_checkout_session_id: 'cs_pilot', stripe_payment_intent_id: 'pi_pilot',
      amount_total: 20_000, currency: 'gbp', stripe_event_id: 'evt_pilot_paid',
    })
  })

  it('does not queue or acknowledge a pilot with the wrong amount', async () => {
    stubEnv()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = JSON.stringify({
      id: 'evt_pilot_bad_amount', type: 'checkout.session.completed',
      data: { object: {
        id: 'cs_pilot', mode: 'payment', payment_status: 'paid', amount_total: 100,
        currency: 'gbp', metadata: { tenant_id: 'workspace-1', offer: 'pilot', request_id: 'request-1' },
      } },
    })
    const response = await handler(webhookRequest(payload, sign(payload, nowSeconds)))
    expect(response.status).toBe(500)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not grant a plan when the subscription fetch fails after checkout (F8)', async () => {
    stubEnv()
    mockStripeFetch(null)
    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = JSON.stringify({
      id: 'evt_checkout',
      type: 'checkout.session.completed',
      created: 1790000000,
      data: {
        object: {
          id: 'cs_test',
          customer: 'cus_test',
          subscription: 'sub_test',
          mode: 'subscription',
          payment_status: 'paid',
          metadata: { tenant_id: 'workspace-1', plan: 'partner' },
        },
      },
    })
    const response = await handler(webhookRequest(payload, sign(payload, nowSeconds)))
    // 500 so Stripe retries; nothing granted on metadata trust.
    expect(response.status).toBe(500)
    expect(readBilling()).toBeUndefined()
  })

  it('ignores an unpaid checkout session (F8)', async () => {
    stubEnv()
    const fetchMock = mockStripeFetch()
    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = JSON.stringify({
      id: 'evt_checkout',
      type: 'checkout.session.completed',
      created: 1790000000,
      data: {
        object: {
          id: 'cs_test',
          customer: 'cus_test',
          subscription: 'sub_test',
          mode: 'subscription',
          payment_status: 'unpaid',
          metadata: { tenant_id: 'workspace-1', plan: 'partner' },
        },
      },
    })
    const response = await handler(webhookRequest(payload, sign(payload, nowSeconds)))
    expect(response.status).toBe(200)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readBilling()).toBeUndefined()
  })

  it('ignores a stale event that would overwrite a newer record (F8)', async () => {
    stubEnv()
    mockStripeFetch()
    seedBilling({
      plan: 'partner',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      status: 'active',
      lastStripeEventId: 'evt_newer',
      lastStripeEventCreated: 1790001000,
      updatedAt: '2026-12-09T14:00:00.000Z',
    })
    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = JSON.stringify({
      id: 'evt_older',
      type: 'customer.subscription.deleted',
      created: 1790000000,
      data: { object: subscriptionResponse() },
    })
    const response = await handler(webhookRequest(payload, sign(payload, nowSeconds)))
    expect(response.status).toBe(200)
    expect(readBilling()).toMatchObject({ plan: 'partner', status: 'active' })
  })

  it('ignores a checkout event with no tenant metadata', async () => {
    stubEnv()
    const fetchMock = mockStripeFetch()
    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = JSON.stringify({
      id: 'evt_checkout',
      type: 'checkout.session.completed',
      created: 1790000000,
      data: { object: { id: 'cs_test', customer: 'cus_test', subscription: 'sub_test', mode: 'subscription', payment_status: 'paid', metadata: {} } },
    })
    const response = await handler(webhookRequest(payload, sign(payload, nowSeconds)))
    expect(response.status).toBe(200)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readBilling()).toBeUndefined()
  })

  it('syncs status on customer.subscription.updated and keeps the plan while past due', async () => {
    stubEnv()
    mockStripeFetch()
    seedBilling({
      plan: 'improve',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      status: 'active',
      updatedAt: '2026-12-09T14:00:00.000Z',
    })
    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = JSON.stringify({
      id: 'evt_updated',
      type: 'customer.subscription.updated',
      data: { object: subscriptionResponse({ status: 'past_due' }) },
    })
    const response = await handler(webhookRequest(payload, sign(payload, nowSeconds)))
    expect(response.status).toBe(200)
    expect(readBilling()).toMatchObject({ plan: 'improve', status: 'past_due' })
  })

  it('drops the workspace to free when the subscription is canceled', async () => {
    stubEnv()
    mockStripeFetch()
    seedBilling({
      plan: 'improve',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      status: 'active',
      updatedAt: '2026-12-09T14:00:00.000Z',
    })
    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = JSON.stringify({
      id: 'evt_updated',
      type: 'customer.subscription.updated',
      data: { object: subscriptionResponse({ status: 'canceled' }) },
    })
    const response = await handler(webhookRequest(payload, sign(payload, nowSeconds)))
    expect(response.status).toBe(200)
    expect(readBilling()).toMatchObject({ plan: 'free', status: 'canceled', stripeSubscriptionId: 'sub_test' })
  })

  it('drops the workspace to free on customer.subscription.deleted', async () => {
    stubEnv()
    mockStripeFetch()
    seedBilling({
      plan: 'partner',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      status: 'active',
      updatedAt: '2026-12-09T14:00:00.000Z',
    })
    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = JSON.stringify({
      id: 'evt_deleted',
      type: 'customer.subscription.deleted',
      data: { object: subscriptionResponse() },
    })
    const response = await handler(webhookRequest(payload, sign(payload, nowSeconds)))
    expect(response.status).toBe(200)
    expect(readBilling()).toMatchObject({ plan: 'free', status: 'canceled' })
  })

  it('racing checkouts: deleting the older subscription does not wipe the adopted newer plan', async () => {
    stubEnv()
    mockStripeFetch(200, { id: 'sub_newer', status: 'active' })
    const nowSeconds = Math.floor(Date.now() / 1000)
    // The newer paid checkout is adopted first.
    const checkoutPayload = JSON.stringify({
      id: 'evt_checkout_newer',
      type: 'checkout.session.completed',
      created: 1790000000,
      data: {
        object: {
          id: 'cs_newer',
          customer: 'cus_test',
          subscription: 'sub_newer',
          mode: 'subscription',
          payment_status: 'paid',
          metadata: { tenant_id: 'workspace-1', plan: 'improve' },
        },
      },
    })
    expect((await handler(webhookRequest(checkoutPayload, sign(checkoutPayload, nowSeconds)))).status).toBe(200)
    expect(readBilling()).toMatchObject({ plan: 'improve', stripeSubscriptionId: 'sub_newer' })

    // The older racing subscription is then deleted: plan stays paid.
    const deletedPayload = JSON.stringify({
      id: 'evt_deleted_older',
      type: 'customer.subscription.deleted',
      created: 1790001000,
      data: { object: subscriptionResponse({ id: 'sub_older', status: 'canceled' }) },
    })
    expect((await handler(webhookRequest(deletedPayload, sign(deletedPayload, nowSeconds)))).status).toBe(200)
    expect(readBilling()).toMatchObject({ plan: 'improve', stripeSubscriptionId: 'sub_newer', status: 'active' })
  })

  it('ignores an active update for a subscription the workspace never adopted', async () => {
    stubEnv()
    mockStripeFetch()
    seedBilling({
      plan: 'partner',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_adopted',
      status: 'active',
      updatedAt: '2026-12-09T14:00:00.000Z',
    })
    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = JSON.stringify({
      id: 'evt_updated_older',
      type: 'customer.subscription.updated',
      created: 1790001000,
      data: { object: subscriptionResponse({ id: 'sub_older', status: 'active' }) },
    })
    const response = await handler(webhookRequest(payload, sign(payload, nowSeconds)))
    expect(response.status).toBe(200)
    expect(readBilling()).toMatchObject({ plan: 'partner', stripeSubscriptionId: 'sub_adopted', status: 'active' })
  })

  it('ignores deleted/inactive events when no subscription id is stored', async () => {
    stubEnv()
    mockStripeFetch()
    seedBilling({
      plan: 'free',
      status: 'canceled',
      updatedAt: '2026-12-09T14:00:00.000Z',
    })
    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = JSON.stringify({
      id: 'evt_deleted_unadopted',
      type: 'customer.subscription.deleted',
      created: 1790001000,
      data: { object: subscriptionResponse({ id: 'sub_unadopted', status: 'canceled' }) },
    })
    const response = await handler(webhookRequest(payload, sign(payload, nowSeconds)))
    expect(response.status).toBe(200)
    expect(readBilling()).toMatchObject({ plan: 'free', status: 'canceled' })
    expect(readBilling()).not.toHaveProperty('stripeSubscriptionId')
  })

  it('acknowledges unhandled event types without touching the record', async () => {
    stubEnv()
    const fetchMock = mockStripeFetch()
    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = JSON.stringify({ id: 'evt_invoice', type: 'invoice.paid', data: { object: {} } })
    const response = await handler(webhookRequest(payload, sign(payload, nowSeconds)))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ received: true })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readBilling()).toBeUndefined()
  })

  it('is idempotent: a duplicate delivery writes the same record', async () => {
    stubEnv()
    mockStripeFetch()
    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = JSON.stringify({
      id: 'evt_checkout',
      type: 'checkout.session.completed',
      created: 1790000000,
      data: {
        object: {
          id: 'cs_test',
          customer: 'cus_test',
          subscription: 'sub_test',
          mode: 'subscription',
          payment_status: 'paid',
          metadata: { tenant_id: 'workspace-1', plan: 'improve' },
        },
      },
    })
    const signature = sign(payload, nowSeconds)
    expect((await handler(webhookRequest(payload, signature))).status).toBe(200)
    // The second delivery writes the same plan, customer and subscription —
    // only the record's updatedAt moves, so compare the meaningful fields.
    const expected = {
      plan: 'improve',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      status: 'active',
    }
    expect(readBilling()).toMatchObject(expected)
    expect((await handler(webhookRequest(payload, signature))).status).toBe(200)
    expect(readBilling()).toMatchObject(expected)
  })
})
