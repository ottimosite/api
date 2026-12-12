import { authCookieHeader } from '../../src/services/supabase-auth'
import { verifyEmailToken, type VerifiedSession } from '../../src/services/supabase-email-auth'
import { SupabaseWorkspaceRepository } from '../../src/services/supabase-tenant-repository'
import { createSupabaseStorageAdapter } from '../../src/services/supabase-storage'
import { completeVerifiedLifecycle, type LifecycleStep } from '../../src/services/verification-lifecycle'

const errorRedirect = '/auth/error?code=invalid-or-expired'
const successRedirect = '/app/dashboard'
const validTypes = ['email', 'signup', 'magiclink']

function isValidTokenHash(tokenHash: string): boolean {
  return tokenHash.length > 0 && tokenHash.length <= 2048
}

function confirmRedirect(tokenHash: string, type: string): string {
  return `/auth/confirm?token_hash=${encodeURIComponent(tokenHash)}&type=${encodeURIComponent(type)}`
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 303,
    headers: { location, 'cache-control': 'no-store' },
  })
}

async function parseVerificationParams(request: Request): Promise<{ tokenHash: string; type: string }> {
  const contentType = request.headers.get('content-type') ?? ''
  const body = await request.text()
  if (contentType.includes('application/json')) {
    const payload = JSON.parse(body) as { tokenHash?: unknown; token_hash?: unknown; type?: unknown }
    return {
      tokenHash: typeof payload.tokenHash === 'string'
        ? payload.tokenHash
        : typeof payload.token_hash === 'string' ? payload.token_hash : '',
      type: typeof payload.type === 'string' ? payload.type : '',
    }
  }
  const params = new URLSearchParams(body)
  return {
    tokenHash: params.get('token_hash') ?? '',
    type: params.get('type') ?? '',
  }
}

export default async (request: Request) => {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return new Response('Method not allowed.', { status: 405 })
  }

  const supabaseUrl = process.env.SUPABASE_URL
  const supabasePublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY
  if (!supabaseUrl || !supabasePublishableKey || !supabaseSecretKey) {
    return new Response('Authentication is not configured.', { status: 503 })
  }

  if (request.method === 'GET') {
    // The emailed link lands here, but nothing is verified yet. A bare GET
    // that verified immediately would let a link preview, prefetcher or
    // scanner spend the single-use token before the user clicks it, so the
    // token is only consumed by the explicit POST from /auth/confirm.
    const url = new URL(request.url)
    const tokenHash = url.searchParams.get('token_hash') ?? ''
    const type = url.searchParams.get('type') ?? ''
    if (!isValidTokenHash(tokenHash) || !validTypes.includes(type)) return redirect(errorRedirect)
    return redirect(confirmRedirect(tokenHash, type))
  }

  // The token verification and the workspace/lifecycle completion are
  // separate steps with separate failure modes, so they are caught
  // separately and logged with the step name. A bare catch-all here hid the
  // real failure for a whole day: Supabase accepted the token, but the
  // lifecycle step threw, and the user only ever saw "invalid or expired".
  // Never log the token hash itself.
  //
  // The lifecycle step reports its own progress, so a failure lands on a
  // code that names the step: verify-failed when Supabase rejects the token,
  // workspace-failed when the workspace cannot be looked up or created, and
  // storage-failed when the lifecycle cannot be read or written (for example
  // a Supabase storage error). A malformed POST still uses invalid-or-expired.
  let session: VerifiedSession
  try {
    const { tokenHash, type } = await parseVerificationParams(request)
    if (!isValidTokenHash(tokenHash) || !validTypes.includes(type)) return redirect(errorRedirect)
    session = await verifyEmailToken(
      { url: supabaseUrl, publishableKey: supabasePublishableKey },
      tokenHash,
      type,
    )
  } catch (error) {
    console.error(
      'auth-verify: token verification failed',
      error instanceof Error ? error.message : 'unknown error',
    )
    return redirect('/auth/error?code=verify-failed')
  }
  console.log('auth-verify: token verified userId=' + session.userId)
  const userId = session.userId

  let lastStep: LifecycleStep | undefined
  try {
    const workspaceRepository = new SupabaseWorkspaceRepository({
      url: supabaseUrl,
      secretKey: supabaseSecretKey,
    })

    await completeVerifiedLifecycle(
      userId,
      workspaceRepository,
      createSupabaseStorageAdapter({ url: supabaseUrl, secretKey: supabaseSecretKey }),
      undefined,
      (step) => {
        lastStep = step
        console.log(`auth-verify: lifecycle step=${step} userId=${userId}`)
      },
    )
    console.log('auth-verify: lifecycle complete userId=' + userId)
  } catch (error) {
    const code = lastStep === undefined ? 'workspace-failed' : 'storage-failed'
    console.error(
      `auth-verify: completing verified lifecycle failed at step=${lastStep ?? 'workspace'}`,
      error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error',
    )
    return redirect(`/auth/error?code=${code}`)
  }

  return new Response(null, {
    status: 303,
    headers: {
      location: successRedirect,
      'cache-control': 'no-store',
      'set-cookie': authCookieHeader(session.accessToken, session.expiresIn),
    },
  })
}
