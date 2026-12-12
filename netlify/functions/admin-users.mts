import { SupabaseAccountRepository, AccountRoleError, type AccountRole } from '../../src/services/supabase-accounts'
import { SupabaseAdminGuard, AdminAccessError } from '../../src/services/admin-guard'

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export default async (request: Request) => {
  if (request.method !== 'GET' && request.method !== 'POST') return json(405, { error: 'Method not allowed.' })

  const supabaseUrl = process.env.SUPABASE_URL
  const supabasePublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY

  if (!supabaseUrl || !supabasePublishableKey || !supabaseSecretKey) {
    return json(503, { error: 'Authentication is not configured.' })
  }

  const accounts = new SupabaseAccountRepository({ url: supabaseUrl, secretKey: supabaseSecretKey })
  const guard = new SupabaseAdminGuard({ url: supabaseUrl, publishableKey: supabasePublishableKey, secretKey: supabaseSecretKey }, accounts)

  let actor: { userId: string }
  try {
    actor = await guard.requireAdmin(request)
  } catch (error) {
    if (error instanceof AdminAccessError && error.reason === 'unauthenticated') {
      return json(401, { error: 'Authentication required.' })
    }
    return json(403, { error: 'Administrator access required.' })
  }

  if (request.method === 'GET') {
    try {
      return json(200, { users: await accounts.listAccounts() })
    } catch {
      return json(502, { error: 'Unable to load accounts.' })
    }
  }

  try {
    const body = (await request.json()) as { action?: unknown; userId?: unknown }
    const targetUserId = typeof body.userId === 'string' ? body.userId : ''
    if (!UUID.test(targetUserId)) return json(400, { error: 'A valid user id is required.' })

    let role: AccountRole
    if (body.action === 'promote') role = 'admin'
    else if (body.action === 'demote') role = 'client'
    else return json(400, { error: 'Unsupported action.' })

    const updated = await accounts.setRole(targetUserId, role, actor.userId)
    return json(200, { userId: targetUserId, role: updated })
  } catch (error) {
    if (error instanceof AccountRoleError) {
      if (error.code === 'NOT_ADMIN') return json(403, { error: 'Administrator access required.' })
      return json(409, { error: 'This account cannot be changed.' })
    }
    return json(502, { error: 'Unable to update the account role.' })
  }
}