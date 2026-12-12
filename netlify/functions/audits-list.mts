import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'
import { SupabaseWorkspaceRepository, sqlWebsiteSource } from '../../src/services/supabase-tenant-repository'
import { TenantRepository } from '../../src/services/persistence'
import { resolveStaleAuditJob } from '../../src/services/audit-jobs'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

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

    // Websites come from the SQL table, not the tenant_state websites
    // envelope: the envelope is never written in production, so listing
    // from it returned [] for every server account and the audit check
    // could never pass. The same source backs the save-time check in
    // TenantRepository.saveAudit.
    const repository = new TenantRepository(
      createSupabaseStorageAdapter({ url: supabaseUrl, secretKey }),
      sqlWebsiteSource(workspaceRepository),
    )
    const [audits, websites, activeJobs] = await Promise.all([
      repository.listAuditsForListing(session),
      repository.listWebsites(session),
      // In-flight jobs (and the latest failed job per website) are part
      // of the listing: without them a user who leaves the run page
      // comes back to nothing — no running job, no result, no failed
      // audit to retry (issue #344, M9).
      repository.listActiveAuditJobs(session),
    ])
    // A run whose worker died never resolves on its own: past the
    // one-hour terminal threshold it is marked failed here, persisted,
    // and listed as the failed job it now is (Batch F). Healthy and
    // already-failed jobs pass through untouched.
    const resolvedJobs = await Promise.all(activeJobs.map(job => resolveStaleAuditJob(repository, session, job)))
    return json(200, { audits, websites, activeJobs: resolvedJobs })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The audits could not be retrieved.'
    const status = message === 'AUDIT_NOT_RELEASED' ? 409 : 500
    return json(status, { error: { code: message, message: 'The audits could not be retrieved.' } })
  }
}
