import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'
import { SupabaseWorkspaceRepository } from '../../src/services/supabase-tenant-repository'
import { getMonthlyAuditCount } from '../../src/services/audit-usage'
import { getWorkspacePlan, planLimitsFor } from '../../src/services/billing-plans'
import { stripeCheckoutConfig, stripePriceIdForOffer, stripeSecretKey, stripeWebhookSecret } from '../../src/services/stripe'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

// Keep the paid audit offer unavailable until its production worker and
// fulfillment path are implemented and verified.
const PAID_AUDIT_WORKER_READY = false

/**
 * The workspace's current plan, its limits, this month's audit usage, and
 * — for a paying workspace — the subscription state Stripe last reported.
 * `configured` says whether checkout is available at all: until the Stripe
 * keys exist (no Stripe account yet, Adrian 2026-12-09) the Plans page
 * shows that billing is being set up instead of a checkout button.
 */
export default async (request: Request) => {
  if (request.method !== 'GET') return json(405, { error: 'Method not allowed.' })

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

    const adapter = createSupabaseStorageAdapter({ url: supabaseUrl, secretKey })
    const billing = await getWorkspacePlan(adapter, session.tenantId)
    const limits = planLimitsFor(billing.plan)
    const auditsUsedThisMonth = await getMonthlyAuditCount(adapter, session.tenantId)

    return json(200, {
      plan: billing.plan,
      configured: stripeCheckoutConfig() !== undefined,
      pilotAvailable: Boolean(PAID_AUDIT_WORKER_READY && stripeSecretKey() && stripeWebhookSecret() && stripePriceIdForOffer('pilot')),
      limits,
      subscription: billing.stripeSubscriptionId
        ? {
          status: billing.status ?? 'active',
          currentPeriodEnd: billing.currentPeriodEnd ?? null,
          cancelAtPeriodEnd: billing.cancelAtPeriodEnd ?? false,
        }
        : null,
      auditsUsedThisMonth,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The billing status could not be loaded.'
    return json(500, { error: { code: message, message: 'The billing status could not be loaded.' } })
  }
}
