import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'
import { SupabaseWorkspaceRepository } from '../../src/services/supabase-tenant-repository'
import { getWorkspacePlan, setWorkspacePlan } from '../../src/services/billing-plans'
import {
  StripeError,
  cancelSubscriptionAtPeriodEnd,
  getSubscription,
  stripeSecretKey,
  subscriptionIsActive,
} from '../../src/services/stripe'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

/**
 * Cancels the workspace's subscription at the end of the current billing
 * period (M5). The paid plan stays in place until then — the workspace
 * keeps what it paid for — and the Stripe webhook drops it back to free
 * when the period ends. Cancelling twice is a no-op that returns the
 * current state. Immediate cancellation is available in the billing
 * portal; this endpoint deliberately only ever cancels at period end.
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
    if (!stripeKey) {
      return json(503, {
        error: { code: 'BILLING_NOT_CONFIGURED', message: 'Billing is not set up yet. Please try again later.' },
      })
    }

    const adapter = createSupabaseStorageAdapter({ url: supabaseUrl, secretKey })
    const billing = await getWorkspacePlan(adapter, session.tenantId)
    if (!billing.stripeSubscriptionId || billing.plan === 'free') {
      return json(409, {
        error: {
          code: 'NO_ACTIVE_SUBSCRIPTION',
          message: 'This workspace has no active subscription to cancel.',
        },
      })
    }

    const subscription = await getSubscription(stripeKey, billing.stripeSubscriptionId)
    if (!subscriptionIsActive(subscription.status) || subscription.cancel_at_period_end) {
      // Already over, or already set to end: report the current state
      // rather than failing a repeat cancel.
      return json(200, {
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
        currentPeriodEnd: Number.isFinite(subscription.current_period_end)
          ? new Date(subscription.current_period_end * 1000).toISOString()
          : billing.currentPeriodEnd ?? null,
        plan: billing.plan,
      })
    }

    const cancelled = await cancelSubscriptionAtPeriodEnd(stripeKey, billing.stripeSubscriptionId)
    const currentPeriodEnd = Number.isFinite(cancelled.current_period_end)
      ? new Date(cancelled.current_period_end * 1000).toISOString()
      : billing.currentPeriodEnd
    await setWorkspacePlan(adapter, session.tenantId, {
      ...billing,
      status: cancelled.status as typeof billing.status,
      currentPeriodEnd,
      cancelAtPeriodEnd: true,
      updatedAt: new Date().toISOString(),
    })
    return json(200, { cancelAtPeriodEnd: true, currentPeriodEnd: currentPeriodEnd ?? null, plan: billing.plan })
  } catch (error) {
    if (error instanceof StripeError) {
      console.error(`[billing-cancel] Stripe request failed (${error.status}): ${error.message}`)
      return json(502, { error: { code: 'BILLING_ERROR', message: 'The subscription could not be cancelled. Please try again.' } })
    }
    const message = error instanceof Error ? error.message : 'The subscription could not be cancelled.'
    return json(500, { error: { code: message, message: 'The subscription could not be cancelled. Please try again.' } })
  }
}
