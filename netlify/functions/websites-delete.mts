import { createAuditRepository, findActiveAuditJob, isStaleAuditJob } from '../../src/services/audit-jobs'

import { SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'

import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'

import { SupabaseWorkspaceRepository } from '../../src/services/supabase-tenant-repository'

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
    const input = await request.json() as { websiteId?: unknown }

    const websiteId = typeof input.websiteId === 'string' ? input.websiteId.trim() : ''

    if (!websiteId) {
      return json(400, { error: { code: 'INVALID_WEBSITE', message: 'A website id is required.' } })
    }

    const workspaceRepository = new SupabaseWorkspaceRepository({ url: supabaseUrl, secretKey })

    const authenticator = new SupabaseRequestAuthenticator(
      { url: supabaseUrl, publishableKey },
      userId => workspaceRepository.resolveTenant(userId),
    )

    const session = await authenticator.verify(request)

    if (!session) return json(401, { error: { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required.' } })

    // Ownership: the website must belong to the caller's workspace.
    const website = await workspaceRepository.findWebsite(session.tenantId, websiteId)

    if (!website) return json(404, { error: { code: 'WEBSITE_NOT_FOUND', message: 'The requested website is not available.' } })

    // Refuse while an audit is queued or running for the website: the worker
    // would try to save its result against a website that no longer exists.
    // A stale job (queued or running for over 10 minutes) will never
    // complete, so it must not block removal forever.
    const auditRepository = createAuditRepository(createSupabaseStorageAdapter({ url: supabaseUrl, secretKey }))

    const activeJob = await findActiveAuditJob(auditRepository, session, websiteId)

    if (activeJob && !isStaleAuditJob(activeJob)) {
      return json(409, { error: { code: 'AUDIT_RUNNING', message: 'An audit is running for this website. Wait for it to finish, then remove the website.' } })
    }

    // Audits are NOT deleted with the website: they live in the tenant's
    // audit envelope with their own URL, so they stay listed and readable
    // in the Audits list (shown under their URL once the website is gone)
    // and any share links keep working. Only the website record goes away;
    // its latest-job pointer is inert afterwards (job lookups are always
    // website-scoped), and audit-start for the deleted id then 404s while
    // a bare-URL audit re-creates the record.
    await workspaceRepository.deleteWebsite(session.tenantId, websiteId)

    return json(200, { deleted: true, websiteId })

  } catch (error) {
    const message = error instanceof Error ? error.message : 'The website could not be removed.'

    if (message === 'WEBSITE_NOT_FOUND') {
      return json(404, { error: { code: 'WEBSITE_NOT_FOUND', message: 'The requested website is not available.' } })
    }

    return json(500, { error: { code: message, message: 'The website could not be removed.' } })
  }

}
