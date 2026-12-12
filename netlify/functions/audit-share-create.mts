import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'
import { SupabaseWorkspaceRepository, sqlWebsiteSource } from '../../src/services/supabase-tenant-repository'
import { TenantRepository } from '../../src/services/persistence'
import { createShare, getShareStatus } from '../../src/services/audit-shares'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

function shareUrl(request: Request, token: string): string {
  const origin = process.env.URL ?? new URL(request.url).origin
  return origin.replace(/\/+$/, '') + '/s/' + token
}

export default async (request: Request) => {
  if (request.method !== 'POST' && request.method !== 'GET') return json(405, { error: 'Method not allowed.' })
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

    if (request.method === 'GET') {
      const auditId = new URL(request.url).searchParams.get('auditId') ?? ''
      if (!auditId) return json(400, { error: { code: 'INVALID_AUDIT', message: 'An audit id is required.' } })
      // The pointer is keyed by the caller's tenant, so another
      // workspace's audit simply reports no active share — nothing leaks.
      const status = await getShareStatus(adapter, session.tenantId, auditId)
      if (!status.active || !status.token || !status.expiresAt) return json(200, { active: false })
      return json(200, { active: true, url: shareUrl(request, status.token), expiresAt: status.expiresAt })
    }

    const input = await request.json() as { auditId?: unknown }
    const auditId = typeof input.auditId === 'string' ? input.auditId : ''
    if (!auditId) return json(400, { error: { code: 'INVALID_AUDIT', message: 'An audit id is required.' } })

    // Ownership: the audit must be in this workspace's own saved list.
    // listAuditsForListing (not getAudit) is the check: getAudit throws
    // AUDIT_NOT_RELEASED while another audit is queued (issue #344),
    // which would refuse sharing a saved audit mid-flight. The list is
    // tenant-scoped and requires a verified account, so the ownership
    // guarantee is the same.
    const repository = new TenantRepository(adapter, sqlWebsiteSource(workspaceRepository))
    const audits = await repository.listAuditsForListing(session)
    if (!audits.some(audit => audit.id === auditId)) {
      return json(404, { error: { code: 'AUDIT_NOT_FOUND', message: 'The audit was not found.' } })
    }

    const share = await createShare(adapter, session.tenantId, auditId)
    return json(200, { url: shareUrl(request, share.token), expiresAt: share.expiresAt })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The share link could not be created.'
    const status = message === 'AUTHENTICATION_REQUIRED' ? 401 : 500
    return json(status, { error: { code: message, message: 'The share link could not be created.' } })
  }
}
