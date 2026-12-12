import { readAuthCookie, SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'
import { SupabaseWorkspaceRepository } from '../../src/services/supabase-tenant-repository'
import { AccountSelfError, SupabaseSelfAccountService } from '../../src/services/supabase-account-self'

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  })

export default async (request: Request) => {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' })

  const supabaseUrl = process.env.SUPABASE_URL
  const supabasePublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY
  if (!supabaseUrl || !supabasePublishableKey || !supabaseSecretKey) {
    return json(503, { error: 'Authentication is not configured.' })
  }

  const tenantRepository = new SupabaseWorkspaceRepository({ url: supabaseUrl, secretKey: supabaseSecretKey })
  const authenticator = new SupabaseRequestAuthenticator(
    { url: supabaseUrl, publishableKey: supabasePublishableKey },
    userId => tenantRepository.resolveTenant(userId),
  )
  const session = await authenticator.verify(request)
  if (!session) return json(401, { error: 'Authentication is required.' })

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return json(400, { error: 'Invalid request.' })
  }
  const email = typeof body === 'object' && body !== null && 'email' in body
    ? (body as { email?: unknown }).email
    : undefined
  if (typeof email !== 'string' || !email) return json(400, { error: 'A new email address is required.' })

  try {
    // The user's own access token drives the secure-email-change flow;
    // the service must never apply the change via the Admin API (F1).
    const result = await new SupabaseSelfAccountService({
      url: supabaseUrl, secretKey: supabaseSecretKey, publishableKey: supabasePublishableKey,
    }).requestEmailChange(session.userId, email, readAuthCookie(request) ?? '')
    return json(200, result)
  } catch (error) {
    if (error instanceof AccountSelfError) {
      if (error.code === 'EMAIL_INVALID') return json(400, { error: 'Enter a valid email address.' })
      if (error.code === 'EMAIL_UNCHANGED') return json(400, { error: 'That is already the email address on this account.' })
      if (error.code === 'EMAIL_TAKEN') return json(409, { error: 'That email address is already in use by another account.' })
      if (error.code === 'EMAIL_CHANGE_RATE_LIMITED') {
        return json(429, { error: 'Too many email change requests. Please try again later.' })
      }
      if (error.code === 'ACCOUNT_NOT_FOUND') return json(404, { error: 'The account could not be found.' })
      if (error.code === 'REAUTH_REQUIRED') {
        return json(403, { error: 'For security, sign in again with a fresh magic link, then retry the email change.' })
      }
    }
    return json(502, { error: 'The email change could not be started.' })
  }
}
