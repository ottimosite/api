import { SupabaseAdminGuard, AdminAccessError } from '../../src/services/admin-guard'
import { SupabaseAccountRepository } from '../../src/services/supabase-accounts'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Lists paid audit requests awaiting review and records admin decisions. */
export default async (request: Request) => {
  if (request.method !== 'GET' && request.method !== 'POST') return json(405, { error: 'Method not allowed.' })

  const supabaseUrl = process.env.SUPABASE_URL
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY
  const secretKey = process.env.SUPABASE_SECRET_KEY
  if (!supabaseUrl || !publishableKey || !secretKey) return json(503, { error: 'Authentication is not configured.' })

  const accounts = new SupabaseAccountRepository({ url: supabaseUrl, secretKey })
  const guard = new SupabaseAdminGuard({ url: supabaseUrl, publishableKey, secretKey }, accounts)
  let actor: { userId: string }
  try {
    actor = await guard.requireAdmin(request)
  } catch (error) {
    if (error instanceof AdminAccessError && error.reason === 'unauthenticated') return json(401, { error: 'Authentication required.' })
    return json(403, { error: 'Administrator access required.' })
  }

  const base = supabaseUrl.replace(/\/+$/, '')
  const headers = { apikey: secretKey, authorization: `Bearer ${secretKey}` }

  if (request.method === 'GET') {
    try {
      const response = await fetch(
        `${base}/rest/v1/paid_audit_requests?select=id,workspace_id,website_id,target_url,max_pages,status,amount_total,currency,paid_at,created_at&status=eq.paid&order=created_at.asc&limit=100`,
        { headers },
      )
      if (!response.ok) return json(502, { error: 'Unable to load paid audit requests.' })
      return json(200, { requests: await response.json() })
    } catch {
      return json(502, { error: 'Unable to load paid audit requests.' })
    }
  }

  let input: { requestId?: unknown; decision?: unknown; reason?: unknown }
  try {
    input = await request.json() as typeof input
  } catch {
    return json(400, { error: 'A valid JSON decision is required.' })
  }
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return json(400, { error: 'A valid request id is required.' })
  if (input.decision !== 'approve' && input.decision !== 'reject') return json(400, { error: 'Choose approve or reject.' })
  if (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.length > 500)) return json(400, { error: 'The decision reason must be 500 characters or fewer.' })

  try {
    const response = await fetch(`${base}/rest/v1/rpc/decide_paid_audit_request`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        target_request_id: input.requestId,
        decision: input.decision,
        actor_user_id: actor.userId,
        reason: typeof input.reason === 'string' ? input.reason.trim() || null : null,
      }),
    })
    if (response.ok) return json(200, await response.json())
    const body = await response.json().catch(() => null) as { message?: string; code?: string } | null
    if (response.status === 403 || body?.message === 'NOT_ADMIN') return json(403, { error: 'Administrator access required.' })
    if (body?.message === 'REQUEST_NOT_AWAITING_APPROVAL') return json(409, { error: 'This request is no longer awaiting approval.' })
    if (body?.message === 'INVALID_DECISION') return json(400, { error: 'Choose approve or reject.' })
    return json(502, { error: 'Unable to record the audit decision.' })
  } catch {
    return json(502, { error: 'Unable to record the audit decision.' })
  }
}
