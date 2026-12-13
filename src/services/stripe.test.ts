import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  StripeError,
  createCheckoutSession,
  priceMatchesOffer,
  planFromSubscription,
  stripeRequest,
  subscriptionIsActive,
  verifyStripeWebhookSignature,
  type StripeSubscription,
} from './stripe'

const WEBHOOK_SECRET = 'whsec_test_secret'

function sign(payload: string, timestamp: number, secret = WEBHOOK_SECRET): string {
  const signature = createHmac('sha256', secret).update(`${timestamp}.${payload}`, 'utf8').digest('hex')
  return `t=${timestamp},v1=${signature}`
}

function subscription(overrides: Partial<StripeSubscription> = {}): StripeSubscription {
  return {
    id: 'sub_test',
    customer: 'cus_test',
    status: 'active',
    current_period_end: 1790000000,
    cancel_at_period_end: false,
    items: { data: [{ price: { id: 'price_improve' } }] },
    metadata: {},
    ...overrides,
  }
}

describe('Stripe client (M5)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('webhook signature verification', () => {
    it('accepts a correctly signed payload', () => {
      const payload = '{"id":"evt_test","type":"checkout.session.completed"}'
      const nowSeconds = 1790000000
      expect(verifyStripeWebhookSignature(payload, sign(payload, nowSeconds), WEBHOOK_SECRET, nowSeconds)).toBe(true)
    })

    it('accepts when one of several v1 signatures matches', () => {
      const payload = '{"id":"evt_test"}'
      const nowSeconds = 1790000000
      const header = `t=${nowSeconds},v1=deadbeef,${sign(payload, nowSeconds).split(',')[1]}`
      expect(verifyStripeWebhookSignature(payload, header, WEBHOOK_SECRET, nowSeconds)).toBe(true)
    })

    it('rejects a signature made with a different secret', () => {
      const payload = '{"id":"evt_test"}'
      const nowSeconds = 1790000000
      expect(
        verifyStripeWebhookSignature(payload, sign(payload, nowSeconds, 'whsec_wrong'), WEBHOOK_SECRET, nowSeconds),
      ).toBe(false)
    })

    it('rejects a tampered payload', () => {
      const payload = '{"id":"evt_test"}'
      const nowSeconds = 1790000000
      const header = sign(payload, nowSeconds)
      expect(verifyStripeWebhookSignature('{"id":"evt_other"}', header, WEBHOOK_SECRET, nowSeconds)).toBe(false)
    })

    it('rejects a stale timestamp', () => {
      const payload = '{"id":"evt_test"}'
      const nowSeconds = 1790000000
      // Ten minutes old: outside the 5-minute tolerance.
      expect(verifyStripeWebhookSignature(payload, sign(payload, nowSeconds - 600), WEBHOOK_SECRET, nowSeconds)).toBe(false)
    })

    it('rejects a missing or malformed header', () => {
      const payload = '{"id":"evt_test"}'
      expect(verifyStripeWebhookSignature(payload, null, WEBHOOK_SECRET)).toBe(false)
      expect(verifyStripeWebhookSignature(payload, 't=abc,v1=deadbeef', WEBHOOK_SECRET)).toBe(false)
      expect(verifyStripeWebhookSignature(payload, 't=1790000000', WEBHOOK_SECRET)).toBe(false)
    })
  })

  describe('Stripe API requests', () => {
    it('accepts only configured £200 one-time and £500 monthly GBP prices', () => {
      expect(priceMatchesOffer({ id: 'pilot', currency: 'gbp', unit_amount: 20_000, type: 'one_time' }, 'pilot')).toBe(true)
      expect(priceMatchesOffer({ id: 'wrong', currency: 'usd', unit_amount: 20_000, type: 'one_time' }, 'pilot')).toBe(false)
      expect(priceMatchesOffer({ id: 'ongoing', currency: 'gbp', unit_amount: 50_000, type: 'recurring', recurring: { interval: 'month', interval_count: 1 } }, 'ongoing')).toBe(true)
      expect(priceMatchesOffer({ id: 'wrong', currency: 'gbp', unit_amount: 50_000, type: 'recurring', recurring: { interval: 'year', interval_count: 1 } }, 'ongoing')).toBe(false)
    })

    it('creates a one-time pilot checkout with an opaque request reference', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ id: 'cs_test', url: 'https://checkout.stripe.com/pay/cs_test' }), { status: 200 }),
      )
      await createCheckoutSession('sk_test', {
        priceId: 'price_pilot', tenantId: 'workspace-1', offer: 'pilot', mode: 'payment', requestId: 'request-1',
        successUrl: 'https://ottimo.test/app/account?audit=success', cancelUrl: 'https://ottimo.test/pricing?billing=cancelled',
      })
      const params = new URLSearchParams(String((fetchMock.mock.calls[0][1] as RequestInit).body))
      expect(params.get('mode')).toBe('payment')
      expect(params.get('metadata[tenant_id]')).toBe('workspace-1')
      expect(params.get('metadata[offer]')).toBe('pilot')
      expect(params.get('metadata[request_id]')).toBe('request-1')
      expect(params.get('subscription_data[metadata][tenant_id]')).toBeNull()
    })

    it('sends a form-encoded POST with the secret key and API version', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ id: 'cs_test', url: 'https://checkout.stripe.com/pay/cs_test' }), { status: 200 }),
      )
      const session = await createCheckoutSession('sk_test', {
        priceId: 'price_improve',
        tenantId: 'workspace-1',
        plan: 'improve',
        successUrl: 'https://ottimo.test/app/account?billing=success',
        cancelUrl: 'https://ottimo.test/pricing?billing=cancelled',
      })
      expect(session.url).toBe('https://checkout.stripe.com/pay/cs_test')
      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.stripe.com/v1/checkout/sessions',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            authorization: 'Bearer sk_test',
            'stripe-version': '2024-06-20',
            'content-type': 'application/x-www-form-urlencoded',
          }),
        }),
      )
      const body = String((fetchMock.mock.calls[0][1] as RequestInit).body)
      const params = new URLSearchParams(body)
      expect(params.get('mode')).toBe('subscription')
      expect(params.get('line_items[0][price]')).toBe('price_improve')
      expect(params.get('line_items[0][quantity]')).toBe('1')
      expect(params.get('metadata[tenant_id]')).toBe('workspace-1')
      expect(params.get('metadata[plan]')).toBe('improve')
      expect(params.get('subscription_data[metadata][tenant_id]')).toBe('workspace-1')
      expect(params.get('subscription_data[metadata][plan]')).toBe('improve')
      expect(params.get('success_url')).toBe('https://ottimo.test/app/account?billing=success')
      expect(params.get('cancel_url')).toBe('https://ottimo.test/pricing?billing=cancelled')
    })

    it('reuses the stored customer on checkout when one exists', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ id: 'cs_test', url: 'https://checkout.stripe.com/pay/cs_test' }), { status: 200 }),
      )
      await createCheckoutSession('sk_test', {
        priceId: 'price_partner',
        tenantId: 'workspace-1',
        plan: 'partner',
        customerId: 'cus_test',
        successUrl: 'https://ottimo.test/app/account?billing=success',
        cancelUrl: 'https://ottimo.test/pricing?billing=cancelled',
      })
      const params = new URLSearchParams(String((fetchMock.mock.calls[0][1] as RequestInit).body))
      expect(params.get('customer')).toBe('cus_test')
      expect(params.get('line_items[0][price]')).toBe('price_partner')
    })

    it('throws a StripeError carrying Stripe’s message on a failed request', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(JSON.stringify({ error: { message: 'No such price: price_nope.' } }), { status: 400 }),
      )
      const error = await stripeRequest('sk_test', 'POST', '/checkout/sessions', {}).catch(cause => cause)
      expect(error).toBeInstanceOf(StripeError)
      expect((error as StripeError).status).toBe(400)
      expect((error as StripeError).message).toBe('No such price: price_nope.')
    })
  })

  describe('plan resolution', () => {
    it('derives the plan from the price id only, ignoring stale metadata (F8)', () => {
      // Portal downgrade: price changed to improve, metadata still says
      // partner. The paid price wins.
      const sub = subscription({ metadata: { tenant_id: 'workspace-1', plan: 'partner' } })
      expect(planFromSubscription(sub, { priceImprove: 'price_improve', pricePartner: 'price_partner' })).toBe('improve')
    })

    it('resolves both price ids', () => {
      expect(planFromSubscription(subscription(), { priceImprove: 'price_improve', pricePartner: 'price_partner' })).toBe(
        'improve',
      )
      const partner = subscription({ items: { data: [{ price: { id: 'price_partner' } }] } })
      expect(planFromSubscription(partner, { priceImprove: 'price_improve', pricePartner: 'price_partner' })).toBe(
        'partner',
      )
    })

    it('returns undefined when the price matches neither plan, whatever metadata says', () => {
      const sub = subscription({ items: { data: [{ price: { id: 'price_unknown' } }] } })
      expect(planFromSubscription(sub, { priceImprove: 'price_improve', pricePartner: 'price_partner' })).toBeUndefined()
    })

    it('treats active, trialing and past_due as keeping the paid plan', () => {
      expect(subscriptionIsActive('active')).toBe(true)
      expect(subscriptionIsActive('trialing')).toBe(true)
      expect(subscriptionIsActive('past_due')).toBe(true)
      expect(subscriptionIsActive('canceled')).toBe(false)
      expect(subscriptionIsActive('unpaid')).toBe(false)
      expect(subscriptionIsActive('incomplete_expired')).toBe(false)
    })
  })
})
