import { clientIp } from '../../src/services/supabase-email-auth'
import { cleanupExpiredUnconfirmedUsers, startOnboarding } from '../../src/services/supabase-onboarding'
import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'

// Opportunistic unconfirmed-user TTL cleanup (F3): no scheduler exists
// in this stack, so /start runs it at most once an hour per instance,
// best-effort, never blocking or failing the onboarding request.
let lastCleanupAt = 0
async function maybeCleanup(config: { url: string; publishableKey: string; secretKey: string }): Promise<void> {
  const now = Date.now()
  if (now - lastCleanupAt < 60 * 60 * 1000) return
  lastCleanupAt = now
  try {
    const deleted = await cleanupExpiredUnconfirmedUsers(config)
    if (deleted > 0) console.log(`[onboarding-start] deleted ${deleted} expired unconfirmed user(s)`)
  } catch (error) {
    console.error('[onboarding-start] unconfirmed-user cleanup failed',
      error instanceof Error ? error.message : 'unknown error')
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })

export default async (request: Request) => {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' })

  const supabaseUrl = process.env.SUPABASE_URL
  const supabasePublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY
  if (!supabaseUrl || !supabasePublishableKey || !supabaseSecretKey) {
    return json(503, { error: 'Onboarding is not configured.' })
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return json(400, { error: 'Invalid request.' })
  }

  const input = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {}
  const email = typeof input.email === 'string' ? input.email : ''
  const websiteUrl = typeof input.websiteUrl === 'string' ? input.websiteUrl : ''
  const websiteName = typeof input.websiteName === 'string' ? input.websiteName : undefined

  void maybeCleanup({ url: supabaseUrl, publishableKey: supabasePublishableKey, secretKey: supabaseSecretKey })

  try {
    await startOnboarding(
      { url: supabaseUrl, publishableKey: supabasePublishableKey, secretKey: supabaseSecretKey },
      { email, websiteUrl, websiteName, rateLimitKey: clientIp(request) },
      createSupabaseStorageAdapter({ url: supabaseUrl, secretKey: supabaseSecretKey }),
    )
    return json(202, {
      accepted: true,
      message: 'If the address can receive Ottimo email, a verification message is on its way.',
    })
  } catch (error) {
    if (error instanceof Error && error.message === 'ONBOARDING_RATE_LIMITED') {
      return json(429, { error: 'Too many requests. Please try again later.' })
    }
    if (error instanceof Error && error.message === 'ONBOARDING_PROVIDER_UNAVAILABLE') {
      return json(503, { error: 'Authentication provider is temporarily unavailable.' })
    }
    if (error instanceof Error && error.message === 'ONBOARDING_EMAIL_INVALID') {
      return json(400, { error: 'Enter a valid email address.' })
    }
    if (error instanceof Error && error.message === 'ONBOARDING_WEBSITE_INVALID') {
      return json(400, { error: 'Enter a valid public website address.' })
    }
    // Log the unexpected failure (for example a Supabase storage error while
    // recording the lifecycle) instead of swallowing it: the generic 503
    // above says nothing about which step broke.
    console.error(
      'onboarding-start: start failed',
      error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error',
    )
    return json(503, { error: 'We could not start onboarding. Please try again.' })
  }
}
