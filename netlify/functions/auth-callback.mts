import { authCookieHeader, verifyAccessToken } from '../../src/services/supabase-auth'
import { SupabaseWorkspaceRepository } from '../../src/services/supabase-tenant-repository'
import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { completeVerifiedLifecycle, type LifecycleStep } from '../../src/services/verification-lifecycle'

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  })

/**
 * Completes the Supabase implicit-flow verification the emailed links use.
 * Supabase redirects a clicked verification link to the Site URL with
 * `#access_token=…&type=signup|magiclink` in the fragment, which the server
 * never sees. The browser therefore POSTs that token here; this function
 * validates it against Supabase, completes the verified lifecycle (exactly
 * like auth-verify does for the token_hash flow), and sets the same
 * HttpOnly `ottimo_auth` session cookie so the workspace can load.
 * The token itself is never echoed back or logged.
 */
export default async (request: Request) => {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' })

  const supabaseUrl = process.env.SUPABASE_URL
  const supabasePublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY
  if (!supabaseUrl || !supabasePublishableKey || !supabaseSecretKey) {
    return json(503, { error: 'Authentication is not configured.' })
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return json(400, { error: 'Invalid request.' })
  }

  const accessToken = typeof body === 'object' && body !== null && 'accessToken' in body
    ? (body as { accessToken?: unknown }).accessToken
    : undefined
  if (typeof accessToken !== 'string' || !accessToken) {
    return json(400, { error: 'Invalid request.' })
  }

  try {
    const verified = await verifyAccessToken(
      { url: supabaseUrl, publishableKey: supabasePublishableKey },
      accessToken,
    )
    if (!verified) {
      console.error('auth-callback: token verification failed')
      return json(401, { error: 'Your session is missing or has expired.', code: 'verify-failed' })
    }
    console.log('auth-callback: token verified userId=' + verified.userId)

    const workspaceRepository = new SupabaseWorkspaceRepository({
      url: supabaseUrl,
      secretKey: supabaseSecretKey,
    })

    // Like auth-verify, a workspace failure and a storage failure (for
    // example a Supabase storage error while reading/saving the lifecycle) get
    // different codes instead of one catch-all 401, so the function log and
    // the response say which step broke. The token itself is never logged.
    let lastStep: LifecycleStep | undefined
    try {
      await completeVerifiedLifecycle(
        verified.userId,
        workspaceRepository,
        createSupabaseStorageAdapter({ url: supabaseUrl, secretKey: supabaseSecretKey }),
        undefined,
        (step) => {
          lastStep = step
          console.log(`auth-callback: lifecycle step=${step} userId=${verified.userId}`)
        },
      )
    } catch (error) {
      const code = lastStep === undefined ? 'workspace-failed' : 'storage-failed'
      console.error(
        `auth-callback: completing verified lifecycle failed at step=${lastStep ?? 'workspace'}`,
        error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error',
      )
      return json(401, { error: 'Your session is missing or has expired.', code })
    }
    console.log('auth-callback: lifecycle complete userId=' + verified.userId)

    const maxAgeSeconds = Math.max(
      0,
      Math.floor((Date.parse(verified.expiresAt) - Date.now()) / 1000),
    )

    return json(200, { authenticated: true }, {
      'set-cookie': authCookieHeader(accessToken, maxAgeSeconds),
    })
  } catch (error) {
    console.error(
      'auth-callback: unexpected failure',
      error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error',
    )
    return json(401, { error: 'Your session is missing or has expired.' })
  }
}
