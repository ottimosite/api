import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'
import { SupabaseWorkspaceRepository } from '../../src/services/supabase-tenant-repository'
import { revokeShare } from '../../src/services/audit-shares'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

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

    const input = await request.json() as { auditId?: unknown }
    const auditId = typeof input.auditId === 'string' ? input.auditId : ''
    if (!auditId) return json(400, { error: { code: 'INVALID_AUDIT', message: 'An audit id is required.' } })

    // The pointer is keyed by the caller's tenant, so revoking another
    // workspace's audit id is a no-op here — nothing of theirs is touched.
    // Revocation marks both records revoked, so the link stops resolving
    // on the next read.
    const revoked = await revokeShare(
      createSupabaseStorageAdapter({ url: supabaseUrl, secretKey }),
      session.tenantId,
      auditId,
    )
    return json(200, { revoked })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The share link could not be revoked.'
    const status = message === 'AUTHENTICATION_REQUIRED' ? 401 : 500
    return json(status, { error: { code: message, message: 'The share link could not be revoked.' } })
  }
}
