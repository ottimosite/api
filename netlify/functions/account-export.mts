import { SupabaseRequestAuthenticator } from '../../src/services/supabase-auth'
import { SupabaseWorkspaceRepository } from '../../src/services/supabase-tenant-repository'
import { AccountSelfError, SupabaseSelfAccountService } from '../../src/services/supabase-account-self'

export default async (request: Request) => {
  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method not allowed.' }), {
      status: 405,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  const supabaseUrl = process.env.SUPABASE_URL
  const supabasePublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY
  if (!supabaseUrl || !supabasePublishableKey || !supabaseSecretKey) {
    return new Response(JSON.stringify({ error: 'Authentication is not configured.' }), {
      status: 503,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  const tenantRepository = new SupabaseWorkspaceRepository({ url: supabaseUrl, secretKey: supabaseSecretKey })
  const authenticator = new SupabaseRequestAuthenticator(
    { url: supabaseUrl, publishableKey: supabasePublishableKey },
    userId => tenantRepository.resolveTenant(userId),
  )
  const session = await authenticator.verify(request)
  if (!session) {
    return new Response(JSON.stringify({ error: 'Authentication is required.' }), {
      status: 401,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  try {
    const exported = await new SupabaseSelfAccountService({ url: supabaseUrl, secretKey: supabaseSecretKey })
      .exportAccountData(session.userId)
    const filename = `ottimo-data-export-${new Date().toISOString().slice(0, 10)}.json`
    return new Response(JSON.stringify(exported, null, 2), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-disposition': `attachment; filename="${filename}"`,
      },
    })
  } catch (error) {
    if (error instanceof AccountSelfError && error.code === 'REAUTH_REQUIRED') {
      return new Response(JSON.stringify({ error: 'For security, sign in again with a fresh magic link, then retry the export.' }), {
        status: 403,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
    if (error instanceof AccountSelfError && error.code === 'ACCOUNT_NOT_FOUND') {
      return new Response(JSON.stringify({ error: 'The account could not be found.' }), {
        status: 404,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
    return new Response(JSON.stringify({ error: 'The data export could not be prepared.' }), {
      status: 502,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
}
