import { SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'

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
    const input = await request.json() as { websiteId?: unknown; name?: unknown }

    const websiteId = typeof input.websiteId === 'string' ? input.websiteId.trim() : ''

    const name = typeof input.name === 'string' ? input.name.trim() : ''

    if (!websiteId || !name || name.length > 160) {
      return json(400, { error: { code: 'INVALID_WEBSITE', message: 'A website id and a name (up to 160 characters) are required.' } })
    }

    const workspaceRepository = new SupabaseWorkspaceRepository({ url: supabaseUrl, secretKey })

    const authenticator = new SupabaseRequestAuthenticator(
      { url: supabaseUrl, publishableKey },
      userId => workspaceRepository.resolveTenant(userId),
    )

    const session = await authenticator.verify(request)

    if (!session) return json(401, { error: { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required.' } })

    // Ownership: the website must belong to the caller's workspace.
    const existing = await workspaceRepository.findWebsite(session.tenantId, websiteId)

    if (!existing) return json(404, { error: { code: 'WEBSITE_NOT_FOUND', message: 'The requested website is not available.' } })

    // Rename is name-only by design: the URL is the canonical dedupe key, so
    // changing it goes through remove + re-add instead of silently merging
    // two records for the same site.
    const website = await workspaceRepository.renameWebsite(session.tenantId, websiteId, name)

    return json(200, {
      website: {
        id: website.id,
        name: website.name,
        url: website.url,
        createdAt: website.createdAt,
      },
    })

  } catch (error) {
    const message = error instanceof Error ? error.message : 'The website could not be renamed.'

    if (message === 'WEBSITE_NOT_FOUND') {
      return json(404, { error: { code: 'WEBSITE_NOT_FOUND', message: 'The requested website is not available.' } })
    }

    if (message === 'WEBSITE_NAME_INVALID') {
      return json(400, { error: { code: 'INVALID_WEBSITE', message: 'A website id and a name (up to 160 characters) are required.' } })
    }

    return json(500, { error: { code: message, message: 'The website could not be renamed.' } })
  }

}
