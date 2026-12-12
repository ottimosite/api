import { clearAuthCookie, SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'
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
  const confirmation = typeof body === 'object' && body !== null && 'confirmation' in body
    ? (body as { confirmation?: unknown }).confirmation
    : undefined
  if (typeof confirmation !== 'string' || !confirmation) {
    return json(400, { error: 'Type your email address to confirm deletion.' })
  }

  const service = new SupabaseSelfAccountService({ url: supabaseUrl, secretKey: supabaseSecretKey })

  try {
    // The typed confirmation must match the address on the account: a
    // destructive, irreversible action needs more than a clicked button,
    // and the check is done server-side so a forged request cannot skip it.
    const account = await service.getAccount(session.userId)
    if (confirmation.trim().toLowerCase() !== account.email.toLowerCase()) {
      return json(400, { error: 'The confirmation does not match the email address on this account.' })
    }

    await service.deleteAccount(session.userId)
    return json(200, { deleted: true }, { 'set-cookie': clearAuthCookie() })
  } catch (error) {
    if (error instanceof AccountSelfError) {
      if (error.code === 'ACCOUNT_NOT_FOUND') return json(404, { error: 'The account could not be found.' })
      if (error.code === 'REAUTH_REQUIRED') return json(403, { error: 'For security, sign in again with a fresh magic link, then retry deleting your account.' })
      if (error.code === 'LAST_ADMIN') {
        return json(409, { error: 'You are the only administrator. Promote another account to administrator first.' })
      }
      if (error.code === 'ACCOUNT_SHARED_WORKSPACE') {
        return json(409, { error: 'This account shares a workspace with someone else. Contact support to delete it.' })
      }
    }
    return json(502, { error: 'The account could not be deleted.' })
  }
}
