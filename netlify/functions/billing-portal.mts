import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'
import { SupabaseWorkspaceRepository } from '../../src/services/supabase-tenant-repository'
import { getWorkspacePlan } from '../../src/services/billing-plans'
import { StripeError, createPortalSession, stripeSecretKey } from '../../src/services/stripe'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

function originOf(request: Request): string {
  return (process.env.URL ?? new URL(request.url).origin).replace(/\/+$/, '')
}

/**
 * Opens Stripe's customer billing portal (M5): the workspace's owner
 * manages payment method, invoices and plan changes there, and can cancel
 * there too. The portal is Stripe-hosted, so no card data ever touches
 * Ottimo. A workspace with no Stripe customer yet — it has never paid —
 * has nothing to manage, and answers 409 NO_BILLING_ACCOUNT.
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
    if (!billing.stripeCustomerId) {
      return json(409, {
        error: {
          code: 'NO_BILLING_ACCOUNT',
          message: 'This workspace has no billing account yet. Choose a plan first.',
        },
      })
    }

    const portalSession = await createPortalSession(stripeKey, billing.stripeCustomerId, `${originOf(request)}/app/account`)
    return json(200, { url: portalSession.url })
  } catch (error) {
    if (error instanceof StripeError) {
      console.error(`[billing-portal] Stripe request failed (${error.status}): ${error.message}`)
      return json(502, { error: { code: 'BILLING_ERROR', message: 'Billing could not be opened. Please try again.' } })
    }
    const message = error instanceof Error ? error.message : 'Billing could not be opened.'
    return json(500, { error: { code: message, message: 'Billing could not be opened. Please try again.' } })
  }
}
