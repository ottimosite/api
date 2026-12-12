import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { SupabaseWorkspaceRepository } from '../../src/services/supabase-tenant-repository'
import { resolveShare, readSharedAudit } from '../../src/services/audit-shares'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

// One plain error for every unresolvable token — unknown, expired,
// revoked and mismatched audits are indistinguishable from the outside,
// so there is no oracle for guessing tokens. The token itself is never
// logged, and the request URL is never logged either.
const NOT_FOUND = { error: { code: 'SHARE_NOT_FOUND', message: 'This shared report link is not available. It may have expired or been revoked.' } }

export default async (request: Request) => {
  if (request.method !== 'GET') return json(405, { error: 'Method not allowed.' })
  const supabaseUrl = process.env.SUPABASE_URL
  const secretKey = process.env.SUPABASE_SECRET_KEY
  if (!supabaseUrl || !secretKey) return json(503, { error: 'Authentication is not configured.' })

  try {
    const token = new URL(request.url).searchParams.get('token') ?? ''
    if (!token) return json(404, NOT_FOUND)
    const adapter = createSupabaseStorageAdapter({ url: supabaseUrl, secretKey })
    const share = await resolveShare(adapter, token)
    if (!share) return json(404, NOT_FOUND)
    const audit = await readSharedAudit(adapter, share)
    if (!audit) return json(404, NOT_FOUND)
    // The website name comes from the SQL websites table (the same source
    // the workspace uses); the audit URL is the fallback when the record
    // is gone. Only the audit and its website name leave this endpoint —
    // never the website list, workspace, or any other tenant record.
    const website = await new SupabaseWorkspaceRepository({ url: supabaseUrl, secretKey }).findWebsite(share.tenantId, audit.websiteId)
    return json(200, { audit, websiteName: website?.name ?? audit.url })
  } catch {
    return json(500, { error: { code: 'SHARE_UNAVAILABLE', message: 'The shared report could not be loaded.' } })
  }
}
