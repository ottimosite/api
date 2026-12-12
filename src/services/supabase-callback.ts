export interface SupabaseHashCallback {
  accessToken: string
  expiresInSeconds: number
  type: string
}

export interface SupabaseHashError {
  error: string
  errorCode: string
  errorDescription: string
}

/**
 * Reads the verification result Supabase appends to the Site URL when a
 * "Confirm your email address" or "Your sign-in link" email is clicked:
 * `https://<site>/#access_token=…&expires_in=3600&token_type=bearer&type=signup`
 * (or `type=magiclink`). The default Supabase email templates use this
 * implicit flow, so the access token arrives in the URL fragment — never in
 * a query string the server could read — and the app has to consume it.
 * Returns null when the hash carries no usable verification token.
 */
export function parseSupabaseHashCallback(hash: string): SupabaseHashCallback | null {
  if (!hash || !hash.startsWith('#')) return null

  const params = new URLSearchParams(hash.slice(1))
  const accessToken = params.get('access_token') ?? ''
  if (!accessToken || accessToken.split('.').length !== 3) return null

  const tokenType = params.get('token_type')
  if (tokenType !== null && tokenType !== 'bearer') return null

  const expiresIn = Number(params.get('expires_in') ?? '')
  const type = params.get('type') ?? ''

  return {
    accessToken,
    expiresInSeconds: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 0,
    type,
  }
}

/**
 * Reads the failure Supabase appends to the Site URL when the clicked link
 * is stale — already used, or past its one-hour expiry:
 * `https://<site>/#error=access_denied&error_code=otp_expired&error_description=Email link is invalid or has expired.`
 * Links are single-use and every new email invalidates the one before it,
 * so an older email's link lands here even well inside the hour.
 * Returns null when the hash carries no error. The caller must route this
 * to the auth error page: silently leaving the user on the homepage is the
 * failure this exists to prevent.
 */
export function parseSupabaseHashError(hash: string): SupabaseHashError | null {
  if (!hash || !hash.startsWith('#')) return null

  const params = new URLSearchParams(hash.slice(1))
  const error = params.get('error') ?? ''
  if (!error) return null

  return {
    error,
    errorCode: params.get('error_code') ?? '',
    errorDescription: params.get('error_description') ?? '',
  }
}
