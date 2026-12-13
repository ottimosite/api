import { createHmac } from 'node:crypto'
import type { PlanId } from './billing-plans'

/**
 * Minimal Stripe client over the REST API (M5).
 *
 * No `stripe` SDK dependency, deliberately: the surface used here is small
 * (Checkout Sessions, Billing Portal sessions, subscription read/cancel,
 * webhook signature verification) and a raw REST client keeps this PR free
 * of a package.json/lockfile change — under the CI-only rule there is no
 * local `npm install` to regenerate the lockfile, and a hand-written
 * lockfile entry cannot carry a real integrity hash. If the Stripe surface
 * grows past this, switching to the official SDK is the right move.
 *
 * No Stripe account exists yet (Adrian, 2026-12-09): every credential comes
 * from env vars, never from code. Until the account exists and the keys are
 * set in Netlify, checkout and the portal answer 503 BILLING_NOT_CONFIGURED
 * and the webhook cannot verify signatures. Tests mock `fetch`, so CI never
 * calls Stripe.
 */

export const STRIPE_API_VERSION = '2024-06-20'

const STRIPE_API_BASE = 'https://api.stripe.com/v1'

/** Stripe's webhook signature tolerance: 5 minutes, per Stripe's docs. */
export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 300

export class StripeError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'StripeError'
  }
}

export function stripeSecretKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.STRIPE_SECRET_KEY || undefined
}

export function stripeWebhookSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.STRIPE_WEBHOOK_SECRET || undefined
}

export function stripePriceIdForPlan(
  plan: 'improve' | 'partner',
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return (plan === 'improve' ? env.STRIPE_PRICE_IMPROVE : env.STRIPE_PRICE_PARTNER) || undefined
}

export type PaidOffer = 'pilot' | 'ongoing'

export interface StripePrice {
  id: string
  currency: string
  unit_amount: number | null
  type: 'one_time' | 'recurring'
  recurring?: { interval: string; interval_count: number }
}

export function stripePriceIdForOffer(offer: PaidOffer, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return (offer === 'pilot' ? env.STRIPE_PRICE_PILOT : env.STRIPE_PRICE_ONGOING) || undefined
}

export async function getPrice(secretKey: string, priceId: string): Promise<StripePrice> {
  return stripeRequest<StripePrice>(secretKey, 'GET', `/prices/${encodeURIComponent(priceId)}`)
}

export function priceMatchesOffer(price: StripePrice, offer: PaidOffer): boolean {
  if (price.currency !== 'gbp') return false
  if (offer === 'pilot') return price.unit_amount === 20_000 && price.type === 'one_time' && !price.recurring
  return price.unit_amount === 50_000 && price.type === 'recurring' &&
    price.recurring?.interval === 'month' && price.recurring.interval_count === 1
}

/** Everything checkout and the portal need, or undefined when incomplete. */
export function stripeCheckoutConfig(env: NodeJS.ProcessEnv = process.env): {
  secretKey: string
  priceImprove: string
  pricePartner: string
} | undefined {
  const secretKey = stripeSecretKey(env)
  const webhookSecret = stripeWebhookSecret(env)
  const priceImprove = stripePriceIdForPlan('improve', env) ?? ''
  const pricePartner = stripePriceIdForOffer('ongoing', env) ?? ''
  if (!secretKey || !webhookSecret || !pricePartner) return undefined
  return { secretKey, priceImprove, pricePartner }
}

export async function stripeRequest<T>(
  secretKey: string,
  method: 'GET' | 'POST',
  path: string,
  params: Record<string, string | undefined> = {},
): Promise<T> {
  const body = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) body.append(key, value)
  }
  const response = await fetch(`${STRIPE_API_BASE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${secretKey}`,
      'stripe-version': STRIPE_API_VERSION,
      ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
    },
    body: method === 'POST' ? body : undefined,
  })
  const payload = (await response.json().catch(() => ({}))) as {
    error?: { message?: string }
  }
  if (!response.ok) {
    throw new StripeError(
      response.status,
      payload.error?.message ?? `Stripe request failed (${response.status}).`,
    )
  }
  return payload as T
}

export interface CheckoutSession {
  id: string
  url: string | null
  customer: string | null
  subscription: string | null
}

export async function createCheckoutSession(
  secretKey: string,
  input: {
    priceId: string
    tenantId: string
    plan?: 'improve' | 'partner'
    offer?: PaidOffer
    mode?: 'subscription' | 'payment'
    requestId?: string
    customerId?: string
    successUrl: string
    cancelUrl: string
  },
): Promise<CheckoutSession> {
  return stripeRequest<CheckoutSession>(secretKey, 'POST', '/checkout/sessions', {
    mode: input.mode ?? 'subscription',
    'line_items[0][price]': input.priceId,
    'line_items[0][quantity]': '1',
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    'metadata[tenant_id]': input.tenantId,
    ...(input.plan ? { 'metadata[plan]': input.plan } : {}),
    ...(input.offer ? { 'metadata[offer]': input.offer } : {}),
    ...(input.requestId ? { 'metadata[request_id]': input.requestId } : {}),
    ...(input.mode === 'payment' ? {} : {
      'subscription_data[metadata][tenant_id]': input.tenantId,
      ...(input.plan ? { 'subscription_data[metadata][plan]': input.plan } : {}),
      ...(input.offer ? { 'subscription_data[metadata][offer]': input.offer } : {}),
    }),
    ...(input.customerId ? { customer: input.customerId } : {}),
  })
}

export async function createPortalSession(
  secretKey: string,
  customerId: string,
  returnUrl: string,
): Promise<{ url: string }> {
  return stripeRequest<{ url: string }>(secretKey, 'POST', '/billing_portal/sessions', {
    customer: customerId,
    return_url: returnUrl,
  })
}

export interface StripeSubscription {
  id: string
  customer: string
  status: string
  current_period_end: number
  cancel_at_period_end: boolean
  items: { data: Array<{ price: { id: string } }> }
  metadata: Record<string, string>
}

export async function getSubscription(
  secretKey: string,
  subscriptionId: string,
): Promise<StripeSubscription> {
  return stripeRequest<StripeSubscription>(
    secretKey,
    'GET',
    `/subscriptions/${encodeURIComponent(subscriptionId)}`,
  )
}

export async function cancelSubscriptionAtPeriodEnd(
  secretKey: string,
  subscriptionId: string,
): Promise<StripeSubscription> {
  return stripeRequest<StripeSubscription>(
    secretKey,
    'POST',
    `/subscriptions/${encodeURIComponent(subscriptionId)}`,
    { cancel_at_period_end: 'true' },
  )
}

/** Statuses in which the workspace keeps its paid plan. */
export function subscriptionIsActive(status: string): boolean {
  return status === 'active' || status === 'trialing' || status === 'past_due'
}

/**
 * Which plan a Stripe subscription is for — from the PRICE ID ONLY
 * (Paladin F8). Metadata is stale by design: a portal downgrade changes
 * the price but not the checkout metadata, so trusting metadata kept
 * the higher plan after downgrading. The price is what is actually
 * being paid for.
 */
export function planFromSubscription(
  subscription: StripeSubscription,
  prices: { priceImprove: string; pricePartner: string },
): PlanId | undefined {
  const priceId = subscription.items?.data?.[0]?.price?.id
  if (priceId && priceId === prices.priceImprove) return 'improve'
  if (priceId && priceId === prices.pricePartner) return 'partner'
  return undefined
}

function sameString(left: string, right: string): boolean {
  if (left.length !== right.length) return false
  let difference = 0
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index)
  }
  return difference === 0
}

/**
 * Verifies a Stripe webhook signature (Stripe-Signature header) against the
 * raw request body, exactly as Stripe documents it: HMAC-SHA256 of
 * `<timestamp>.<payload>` with the webhook secret, compared in constant time
 * against the `v1` signatures, with a 5-minute tolerance. Returns false on
 * any malformed input — a bad signature is never an exception, it is a 400.
 */
export function verifyStripeWebhookSignature(
  payload: string,
  signatureHeader: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!signatureHeader || !secret) return false
  const parts = signatureHeader.split(',').map(part => part.trim())
  const timestampPart = parts.find(part => part.startsWith('t='))
  const signatures = parts
    .filter(part => part.startsWith('v1='))
    .map(part => part.slice('v1='.length))
  if (!timestampPart || signatures.length === 0) return false
  const timestamp = Number(timestampPart.slice('t='.length))
  if (!Number.isFinite(timestamp)) return false
  if (Math.abs(nowSeconds - timestamp) > WEBHOOK_SIGNATURE_TOLERANCE_SECONDS) return false
  const expected = createHmac('sha256', secret)
    .update(`${timestamp}.${payload}`, 'utf8')
    .digest('hex')
  return signatures.some(candidate => sameString(candidate, expected))
}
