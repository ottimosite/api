import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { getWorkspacePlan, setWorkspacePlan, type BillingRecord, type PlanId } from '../../src/services/billing-plans'
import {
  StripeError,
  getSubscription,
  planFromSubscription,
  stripeSecretKey,
  stripeWebhookSecret,
  subscriptionIsActive,
  verifyStripeWebhookSignature,
  type StripeSubscription,
} from '../../src/services/stripe'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

interface StripeEvent {
  id: string
  type: string
  created?: number
  data: { object: Record<string, unknown> }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

function periodEndIso(subscription: StripeSubscription): string | undefined {
  if (!Number.isFinite(subscription.current_period_end)) return undefined
  return new Date(subscription.current_period_end * 1000).toISOString()
}

function subscriptionRecord(
  subscription: StripeSubscription,
  plan: PlanId,
  now: Date,
  event: StripeEvent,
): BillingRecord {
  return {
    plan,
    stripeCustomerId: subscription.customer,
    stripeSubscriptionId: subscription.id,
    status: subscription.status as BillingRecord['status'],
    currentPeriodEnd: periodEndIso(subscription),
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    lastStripeEventId: event.id,
    lastStripeEventCreated: event.created,
    updatedAt: now.toISOString(),
  }
}

/**
 * Event ordering guard (Paladin F8): Stripe does not guarantee delivery
 * order, so an older event must never overwrite a newer record, and a
 * duplicate delivery is acknowledged without re-applying.
 */
function isStaleEvent(previous: BillingRecord, event: StripeEvent): boolean {
  if (previous.lastStripeEventId && previous.lastStripeEventId === event.id) return true
  return typeof event.created === 'number' &&
    typeof previous.lastStripeEventCreated === 'number' &&
    event.created < previous.lastStripeEventCreated
}

/**
 * Stripe webhook (M5): the only writer of the workspace billing record.
 *
 * Signature verification comes first and needs no Supabase — a request
 * with a bad signature is a 400 before anything else happens. Events we
 * do not act on (including events for subscriptions created outside
 * Ottimo, which carry no tenant metadata) are acknowledged with 200 so
 * Stripe stops retrying them; only a bad signature or a missing secret
 * answers otherwise. Every write is a full replace of the billing record,
 * so a duplicate delivery is a no-op in effect.
 *
 * Handled events:
 * - checkout.session.completed — only when mode is subscription and
 *   payment_status is paid; the plan derives from the subscription's
 *   price id only, never metadata (Paladin F8). If the subscription
 *   cannot be fetched or its price is unknown, answer 500 so Stripe
 *   retries instead of granting a plan on trust.
 * - customer.subscription.updated — plan/status sync: active, trialing
 *   and past_due keep the paid plan; anything else (canceled, unpaid,
 *   incomplete_expired) drops the workspace back to free.
 * - customer.subscription.deleted — the workspace goes back to free.
 *
 * Subscription identity guard (Paladin, external review 2026-12-11):
 * updated/deleted events act only on the subscription stored on the
 * workspace. Two checkout sessions can race; adopting the newer paid
 * subscription must not let the older one's later deletion (or active
 * update) overwrite it. checkout.session.completed is the only adoption
 * path — an event for a subscription the workspace never adopted, or
 * with no stored subscription id, is logged and acknowledged, never
 * applied. Duplicate billing from a racing checkout is a product call
 * (cancel/refund is not implemented here).
 *
 * No Stripe account exists yet (Adrian, 2026-12-09): until
 * STRIPE_WEBHOOK_SECRET is set in Netlify this answers 503, and Stripe
 * retries the delivery. The endpoint URL to register in the Stripe
 * dashboard is /.netlify/functions/billing-webhook.
 */
export default async (request: Request) => {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' })

  const webhookSecret = stripeWebhookSecret()
  if (!webhookSecret) {
    console.error('[billing-webhook] STRIPE_WEBHOOK_SECRET is not set; cannot verify signatures')
    return json(503, { error: { code: 'BILLING_NOT_CONFIGURED', message: 'Billing is not set up yet.' } })
  }

  const rawBody = await request.text()
  if (!verifyStripeWebhookSignature(rawBody, request.headers.get('stripe-signature'), webhookSecret)) {
    console.warn('[billing-webhook] rejected event: signature verification failed')
    return json(400, { error: 'Invalid webhook signature.' })
  }

  let event: StripeEvent
  try {
    event = JSON.parse(rawBody) as StripeEvent
  } catch {
    return json(400, { error: 'Invalid webhook payload.' })
  }
  if (!event || typeof event.type !== 'string' || !event.data || typeof event.data.object !== 'object') {
    return json(400, { error: 'Invalid webhook payload.' })
  }

  const supabaseUrl = process.env.SUPABASE_URL
  const secretKey = process.env.SUPABASE_SECRET_KEY
  if (!supabaseUrl || !secretKey) return json(503, { error: 'Authentication is not configured.' })

  const prices = {
    priceImprove: process.env.STRIPE_PRICE_IMPROVE ?? '',
    pricePartner: process.env.STRIPE_PRICE_ONGOING ?? process.env.STRIPE_PRICE_PARTNER ?? '',
  }
  const adapter = createSupabaseStorageAdapter({ url: supabaseUrl, secretKey })
  const now = new Date()

  try {
    if (event.type === 'checkout.session.expired') {
      const expiredSession = asRecord(event.data.object)
      const metadata = asRecord(expiredSession.metadata)
      const tenantId = stringField(metadata, 'tenant_id')
      const requestId = metadata.offer === 'pilot' ? stringField(metadata, 'request_id') : undefined
      const sessionId = stringField(expiredSession, 'id')
      if (tenantId && requestId && sessionId) {
        const expired = await fetch(
          `${supabaseUrl}/rest/v1/paid_audit_requests?id=eq.${encodeURIComponent(requestId)}&workspace_id=eq.${encodeURIComponent(tenantId)}&status=eq.checkout_pending`,
          {
            method: 'PATCH',
            headers: { apikey: secretKey, authorization: `Bearer ${secretKey}`, 'content-type': 'application/json', prefer: 'return=minimal' },
            body: JSON.stringify({ status: 'failed', stripe_checkout_session_id: sessionId, stripe_event_id: event.id, failure_reason: 'checkout_expired' }),
          },
        )
        if (!expired.ok) return json(500, { error: { code: 'BILLING_WEBHOOK_FAILED', message: 'The billing event could not be recorded.' } })
      }
      return json(200, { received: true })
    }

    if (event.type === 'checkout.session.completed') {
      const sessionObject = asRecord(event.data.object)
      const tenantId = stringField(asRecord(sessionObject.metadata), 'tenant_id')
      const metadata = asRecord(sessionObject.metadata)
      if (sessionObject.mode === 'payment' && metadata.offer === 'pilot') {
        const requestId = stringField(metadata, 'request_id')
        const sessionId = stringField(sessionObject, 'id')
        const paymentIntentId = stringField(sessionObject, 'payment_intent')
        const amount = sessionObject.amount_total
        const currency = stringField(sessionObject, 'currency')
        if (!tenantId || !requestId || !sessionId || sessionObject.payment_status !== 'paid' || amount !== 20000 || currency !== 'gbp') {
          console.error('[billing-webhook] pilot checkout did not match the configured £200 GBP order')
          return json(500, { error: { code: 'BILLING_WEBHOOK_FAILED', message: 'The billing event could not be recorded.' } })
        }
        const updated = await fetch(
          `${supabaseUrl}/rest/v1/paid_audit_requests?id=eq.${encodeURIComponent(requestId)}&workspace_id=eq.${encodeURIComponent(tenantId)}&status=eq.checkout_pending`,
          {
            method: 'PATCH',
            headers: { apikey: secretKey, authorization: `Bearer ${secretKey}`, 'content-type': 'application/json', prefer: 'return=minimal' },
            // Payment is recorded, but paid audits wait for an explicit
            // administrator decision before any worker can claim them.
            body: JSON.stringify({
              status: 'paid', stripe_checkout_session_id: sessionId,
              stripe_payment_intent_id: paymentIntentId ?? null, stripe_event_id: event.id,
              amount_total: amount, currency, paid_at: new Date().toISOString(),
            }),
          },
        )
        if (!updated.ok) {
          console.error(`[billing-webhook] could not queue paid audit request ${requestId}: HTTP ${updated.status}`)
          return json(500, { error: { code: 'BILLING_WEBHOOK_FAILED', message: 'The billing event could not be recorded.' } })
        }
        return json(200, { received: true })
      }
      const subscriptionId = stringField(sessionObject, 'subscription')
      const customerId = stringField(sessionObject, 'customer')
      if (!tenantId || !subscriptionId || !customerId) {
        console.log(`[billing-webhook] ignoring ${event.type}: missing tenant, subscription or customer`)
        return json(200, { received: true })
      }
      if (sessionObject.mode !== 'subscription' || sessionObject.payment_status !== 'paid') {
        console.log(`[billing-webhook] ignoring ${event.type}: not a paid subscription checkout`)
        return json(200, { received: true })
      }
      const previous = await getWorkspacePlan(adapter, tenantId)
      if (isStaleEvent(previous, event)) return json(200, { received: true })
      const secret = stripeSecretKey()
      if (!secret) return json(503, { error: { code: 'BILLING_NOT_CONFIGURED', message: 'Billing is not set up yet.' } })
      // Fetch the subscription: plan comes from its price, status must
      // be active/trialing/past_due. Any failure answers 500 so Stripe
      // retries — never grant on metadata trust.
      const subscription = await getSubscription(secret, subscriptionId)
      const plan = planFromSubscription(subscription, prices)
      if (!plan || !subscriptionIsActive(subscription.status)) {
        console.error(`[billing-webhook] checkout subscription ${subscriptionId} has no recognised paid plan`)
        return json(500, { error: { code: 'BILLING_WEBHOOK_FAILED', message: 'The billing event could not be recorded.' } })
      }
      await setWorkspacePlan(adapter, tenantId, subscriptionRecord(subscription, plan, now, event))
      return json(200, { received: true })
    }

    if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      const subscription = event.data.object as unknown as StripeSubscription
      const tenantId = subscription.metadata?.tenant_id
      if (!tenantId) {
        console.log(`[billing-webhook] ignoring ${event.type}: no tenant in subscription metadata`)
        return json(200, { received: true })
      }
      const previous = await getWorkspacePlan(adapter, tenantId)
      if (isStaleEvent(previous, event)) return json(200, { received: true })
      if (!previous.stripeSubscriptionId || previous.stripeSubscriptionId !== subscription.id) {
        console.log(
          `[billing-webhook] ignoring ${event.type} for ${subscription.id}: ` +
          `not the workspace's adopted subscription (${previous.stripeSubscriptionId ?? 'none stored'})`,
        )
        return json(200, { received: true })
      }
      const plan = planFromSubscription(subscription, prices)
      if (event.type === 'customer.subscription.deleted' || !subscriptionIsActive(subscription.status)) {
        // The subscription is over: back to free, keeping the Stripe ids
        // and the canceled status so the account page can say what ended.
        await setWorkspacePlan(adapter, tenantId, {
          plan: 'free',
          stripeCustomerId: subscription.customer ?? previous.stripeCustomerId,
          stripeSubscriptionId: subscription.id,
          status: 'canceled',
          currentPeriodEnd: periodEndIso(subscription),
          cancelAtPeriodEnd: false,
          lastStripeEventId: event.id,
          lastStripeEventCreated: event.created,
          updatedAt: now.toISOString(),
        })
        return json(200, { received: true })
      }
      if (!plan) {
        console.log(`[billing-webhook] ignoring ${event.type} for ${subscription.id}: plan cannot be determined`)
        return json(200, { received: true })
      }
      await setWorkspacePlan(adapter, tenantId, subscriptionRecord(subscription, plan, now, event))
      return json(200, { received: true })
    }

    console.log(`[billing-webhook] ignoring unhandled event type ${event.type}`)
    return json(200, { received: true })
  } catch (error) {
    if (error instanceof StripeError) {
      console.error(`[billing-webhook] Stripe request failed (${error.status}): ${error.message}`)
    } else {
      console.error('[billing-webhook] failed to handle event', error)
    }
    return json(500, { error: { code: 'BILLING_WEBHOOK_FAILED', message: 'The billing event could not be recorded.' } })
  }
}
