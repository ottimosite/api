import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'
import { SupabaseWorkspaceRepository } from '../../src/services/supabase-tenant-repository'
import { getWorkspacePlan, isPlanId, setWorkspacePlan } from '../../src/services/billing-plans'
import { canonicaliseUrl } from '../../src/lib/validation'
import {
  StripeError,
  createCheckoutSession,
  getPrice,
  getSubscription,
  stripeCheckoutConfig,
  stripePriceIdForOffer,
  priceMatchesOffer,
  stripeSecretKey,
  stripeWebhookSecret,
  type PaidOffer,
  subscriptionIsActive,
} from '../../src/services/stripe'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

// Keep one-time audit orders closed until a production worker and delivery
// path have been implemented and verified. Do not enable this via an env var.
const PAID_AUDIT_WORKER_READY = false

function originOf(request: Request): string {
  return (process.env.URL ?? new URL(request.url).origin).replace(/\/+$/, '')
}

/**
 * Starts Stripe checkout for the one-time audit pilot or monthly ongoing service.
 *
 * Paid offers are selected by `offer`; the free tier needs no checkout.
 * A workspace that already has an active subscription cannot start a second
 * one — plan changes go through the billing portal, where Stripe handles
 * proration — so checkout answers 409 PLAN_ALREADY_ACTIVE instead of
 * creating a duplicate subscription. If the stored subscription is gone in
 * Stripe (a stale record, for example after a missed webhook), the record
 * is repaired to free and checkout proceeds.
 *
 * No Stripe account exists yet (Adrian, 2026-12-09): until STRIPE_SECRET_KEY
 * and the two price ids are set in Netlify, this answers 503
 * BILLING_NOT_CONFIGURED. The price ids are dashboard configuration, not
 * secrets — but they live in env vars with the key, so a price change never
 * needs a code change.
 */
export default async (request: Request) => {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' })

  const supabaseUrl = process.env.SUPABASE_URL
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY
  const secretKey = process.env.SUPABASE_SECRET_KEY
  if (!supabaseUrl || !publishableKey || !secretKey) return json(503, { error: 'Authentication is not configured.' })

  try {
    const workspaceRepository = new SupabaseWorkspaceRepository({ url: supabaseUrl, secretKey })
    const authenticator = new SupabaseRequestAuthenticator(
      { url: supabaseUrl, publishableKey },
      userId => workspaceRepository.resolveTenant(userId),
    )
    const session = await authenticator.verify(request)
    if (!session) return json(401, { error: { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required.' } })

    const stripeKey = stripeSecretKey()
    if (!stripeKey || !stripeWebhookSecret()) {
      return json(503, {
        error: { code: 'BILLING_NOT_CONFIGURED', message: 'Billing is not set up yet. Please try again later.' },
      })
    }

    const input = await request.json() as { offer?: unknown; websiteId?: unknown; websiteUrl?: unknown }
    const offer = input.offer
    if (offer !== 'pilot' && offer !== 'ongoing') {
      return json(400, { error: { code: 'INVALID_OFFER', message: 'Choose the audit pilot or ongoing service.' } })
    }
    const priceId = stripePriceIdForOffer(offer as PaidOffer)
    if (!priceId) return json(503, { error: { code: 'BILLING_NOT_CONFIGURED', message: 'Billing is not set up yet. Please try again later.' } })
    const price = await getPrice(stripeKey, priceId)
    if (!priceMatchesOffer(price, offer)) {
      console.error(`[billing-checkout] configured ${offer} price ${priceId} must be ${offer === 'pilot' ? '£200 once' : '£500/month'}`)
      return json(503, { error: { code: 'PRICE_CONFIGURATION_INVALID', message: 'Billing is being configured. Please try again later.' } })
    }

    if (offer === 'pilot') {
      if (!PAID_AUDIT_WORKER_READY) {
        return json(503, { error: { code: 'AUDIT_WORKER_NOT_CONFIGURED', message: 'The paid audit service is not accepting orders yet.' } })
      }
      const targetUrl = typeof input.websiteUrl === 'string' ? canonicaliseUrl(input.websiteUrl) : null
      if (!targetUrl) return json(400, { error: { code: 'INVALID_WEBSITE', message: 'Enter a valid public http(s) website URL.' } })
      const created = await fetch(`${supabaseUrl}/rest/v1/paid_audit_requests`, {
        method: 'POST',
        headers: { apikey: secretKey, authorization: `Bearer ${secretKey}`, 'content-type': 'application/json', prefer: 'return=representation' },
        body: JSON.stringify({ workspace_id: session.tenantId, target_url: targetUrl, max_pages: 9 }),
      })
      const rows = await created.json().catch(() => []) as Array<{ id?: string }>
      if (!created.ok || !rows[0]?.id) throw new Error('PAID_AUDIT_REQUEST_CREATE_FAILED')
      const origin = originOf(request)
      const checkoutSession = await createCheckoutSession(stripeKey, {
        priceId, tenantId: session.tenantId, offer, mode: 'payment', requestId: rows[0].id,
        successUrl: `${origin}/app/account?audit=success`, cancelUrl: `${origin}/pricing?billing=cancelled`,
      })
      if (!checkoutSession.url) return json(502, { error: { code: 'BILLING_ERROR', message: 'Checkout could not be started.' } })
      return json(200, { url: checkoutSession.url })
    }

    const stripe = stripeCheckoutConfig()
    if (!stripe) return json(503, { error: { code: 'BILLING_NOT_CONFIGURED', message: 'Billing is not set up yet. Please try again later.' } })

    const adapter = createSupabaseStorageAdapter({ url: supabaseUrl, secretKey })
    const billing = await getWorkspacePlan(adapter, session.tenantId)
    const plan = 'partner' as const

    // An active subscription blocks a second checkout. Verify against
    // Stripe rather than trusting the stored record alone: a stale record
    // (missed webhook, subscription deleted in the dashboard) must not
    // block a legitimate purchase, and a live one must never duplicate.
    if (billing.stripeSubscriptionId && isPlanId(billing.plan) && billing.plan !== 'free') {
      try {
        const subscription = await getSubscription(stripe.secretKey, billing.stripeSubscriptionId)
        if (subscriptionIsActive(subscription.status)) {
          return json(409, {
            error: {
              code: 'PLAN_ALREADY_ACTIVE',
              message: 'This workspace already has an active subscription. Use Manage billing to change plans.',
            },
          })
        }
      } catch (error) {
        if (!(error instanceof StripeError && error.status === 404)) throw error
        console.log(`[billing-checkout] stored subscription ${billing.stripeSubscriptionId} is gone in Stripe; repairing record to free`)
      }
      await setWorkspacePlan(adapter, session.tenantId, {
        plan: 'free',
        stripeCustomerId: billing.stripeCustomerId,
        status: 'canceled',
        updatedAt: new Date().toISOString(),
      })
    }

    const origin = originOf(request)
    const checkoutSession = await createCheckoutSession(stripe.secretKey, {
      priceId: stripe.pricePartner,
      tenantId: session.tenantId,
      plan,
      offer,
      customerId: billing.stripeCustomerId,
      successUrl: `${origin}/app/account?billing=success`,
      cancelUrl: `${origin}/pricing?billing=cancelled`,
    })
    if (!checkoutSession.url) {
      console.error('[billing-checkout] Stripe returned a Checkout session without a URL')
      return json(502, { error: { code: 'BILLING_ERROR', message: 'Checkout could not be started. Please try again.' } })
    }
    return json(200, { url: checkoutSession.url })
  } catch (error) {
    if (error instanceof StripeError) {
      console.error(`[billing-checkout] Stripe request failed (${error.status}): ${error.message}`)
      return json(502, { error: { code: 'BILLING_ERROR', message: 'Checkout could not be started. Please try again.' } })
    }
    const message = error instanceof Error ? error.message : 'Checkout could not be started.'
    return json(500, { error: { code: message, message: 'Checkout could not be started. Please try again.' } })
  }
}
