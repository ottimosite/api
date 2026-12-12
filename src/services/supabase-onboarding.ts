import { authRateLimitChecks, authRateLimiterFor, sendEmailVerification, type AuthRateLimiter } from './supabase-email-auth'
import { TenantRepository, type TenantPrincipal } from './persistence'
import { SupabaseWorkspaceRepository, assertServiceRoleKey } from './supabase-tenant-repository'
import { transitionLifecycle, type LifecycleState } from './account-lifecycle'
import { canonicaliseUrl } from '../lib/validation'

export interface OnboardingConfig {
  url: string
  publishableKey: string
  secretKey: string
}

export interface OnboardingInput {
  email: string
  websiteUrl: string
  websiteName?: string
  rateLimitKey: string
}

export interface OnboardingResult {
  accepted: boolean
  created: boolean
  tenantId?: string
  websiteId?: string
}

function validWebsiteUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && Boolean(parsed.hostname)
  } catch {
    return false
  }
}

function validEmail(value: string): boolean {
  return value.length >= 3 && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

async function createUnconfirmedUser(config: OnboardingConfig, email: string): Promise<{ user?: { id: string }; status: number }> {
  const response = await fetch(config.url.replace(/\/+$/, '') + '/auth/v1/admin/users', {
    method: 'POST',
    headers: {
      apikey: config.secretKey,
      authorization: 'Bearer ' + config.secretKey,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ email, email_confirm: false }),
  })

  if (!response.ok) return { status: response.status }

  const payload = await response.json() as { id?: unknown }
  return {
    status: response.status,
    user: typeof payload.id === 'string' && payload.id ? { id: payload.id } : undefined,
  }
}

export async function startOnboarding(
  config: OnboardingConfig,
  input: OnboardingInput,
  storage: ConstructorParameters<typeof TenantRepository>[0],
  rateLimiter?: AuthRateLimiter,
): Promise<OnboardingResult> {
  const email = input.email.trim().toLowerCase()
  // The shared canonical form: onboarding, add-website and audit matching
  // all store and compare the same spelling of a URL.
  const websiteUrl = canonicaliseUrl(input.websiteUrl)

  if (!validEmail(email)) throw new Error('ONBOARDING_EMAIL_INVALID')
  if (!validWebsiteUrl(websiteUrl)) throw new Error('ONBOARDING_WEBSITE_INVALID')

  // Durable per-IP and per-email limit, shared with the sign-in paths,
  // before any account/workspace writes (Paladin F3).
  const limiter = rateLimiter ?? authRateLimiterFor(config)
  if (!(await limiter.allowAll(authRateLimitChecks(input.rateLimitKey, email)))) {
    throw new Error('ONBOARDING_RATE_LIMITED')
  }

  // Fail fast on a misconfigured secret key instead of silently skipping
  // workspace creation: with an anon key the admin user creation below 401s
  // and the opaque existing-account path sends the email without ever
  // creating a workspace, so the account can never sign in afterwards.
  assertServiceRoleKey(config.secretKey)

  const createdUser = await createUnconfirmedUser(config, email)
  if (createdUser.status >= 500) throw new Error('ONBOARDING_PROVIDER_UNAVAILABLE')
  const user = createdUser.user

  // Existing accounts are deliberately opaque. They receive the same
  // passwordless email flow and can continue through their existing workspace.
  if (!user) {
    const emailResult = await sendEmailVerification(
      { url: config.url, publishableKey: config.publishableKey },
      email,
    )
    if (emailResult.providerStatus === 429) throw new Error('ONBOARDING_RATE_LIMITED')
    if (emailResult.providerStatus >= 500) throw new Error('ONBOARDING_PROVIDER_UNAVAILABLE')
    return { accepted: true, created: false }
  }

  const workspaceRepository = new SupabaseWorkspaceRepository({
    url: config.url,
    secretKey: config.secretKey,
  })
  const workspace = await workspaceRepository.createWorkspace(user.id, 'My Ottimo workspace')
  const website = await workspaceRepository.createWebsite(
    workspace.id,
    user.id,
    (input.websiteName?.trim() || new URL(websiteUrl).hostname).slice(0, 160),
    websiteUrl,
  )

  const principal: TenantPrincipal = { userId: user.id, tenantId: workspace.id }
  const initial: LifecycleState = {
    account: 'visitor',
    updatedAt: new Date().toISOString(),
  }
  const pending = transitionLifecycle(initial, 'start_onboarding')
  const verifying = transitionLifecycle(pending, 'request_verification')
  await new TenantRepository(storage).saveLifecycle(principal, verifying)

  const emailResult = await sendEmailVerification(
    { url: config.url, publishableKey: config.publishableKey },
    email,
  )

  if (emailResult.providerStatus === 429) throw new Error('ONBOARDING_RATE_LIMITED')
  if (emailResult.providerStatus >= 500) throw new Error('ONBOARDING_PROVIDER_UNAVAILABLE')

  return {
    accepted: true,
    created: true,
    tenantId: workspace.id,
    websiteId: website.id,
  }
}

/** Unconfirmed accounts older than this are deleted (address squatting). */
export const UNCONFIRMED_USER_TTL_MS = 7 * 24 * 60 * 60 * 1000

interface AdminUserRow {
  id: string
  email_confirmed_at?: string | null
  confirmed_at?: string | null
  created_at?: string
  last_sign_in_at?: string | null
}

/**
 * Deletes unconfirmed users past the TTL, with their sole-member
 * workspaces (cascading websites/tenant_state), so an address squatted
 * through /start is released and pre-confirmation workspace creation
 * cannot accumulate forever (Paladin F3/S19; the 7 Dec probe user was
 * still undeleted at review time). Confirmed or ever-signed-in users
 * are never touched; shared workspaces are left alone. Bounded per run
 * and best-effort: callers log and continue on failure. There is no
 * scheduler in this stack, so onboarding-start invokes this
 * opportunistically (throttled there).
 */
export async function cleanupExpiredUnconfirmedUsers(
  config: OnboardingConfig,
  now = new Date(),
  maxDeletions = 20,
): Promise<number> {
  assertServiceRoleKey(config.secretKey)
  const base = config.url.replace(/\/+$/, '')
  const headers = {
    apikey: config.secretKey,
    authorization: `Bearer ${config.secretKey}`,
    accept: 'application/json',
    'content-type': 'application/json',
  }
  const listResponse = await fetch(`${base}/auth/v1/admin/users?page=1&per_page=100`, { headers })
  if (!listResponse.ok) throw new Error('UNCONFIRMED_CLEANUP_UNAVAILABLE')
  const payload = await listResponse.json() as { users?: AdminUserRow[] }
  const cutoff = now.getTime() - UNCONFIRMED_USER_TTL_MS
  const expired = (payload.users ?? []).filter(user =>
    !user.email_confirmed_at && !user.confirmed_at && !user.last_sign_in_at &&
    user.created_at && Date.parse(user.created_at) < cutoff,
  ).slice(0, maxDeletions)

  let deleted = 0
  for (const user of expired) {
    const membershipsResponse = await fetch(
      `${base}/rest/v1/workspace_members?select=workspace_id&user_id=eq.${encodeURIComponent(user.id)}`,
      { headers },
    )
    if (!membershipsResponse.ok) continue
    const memberships = await membershipsResponse.json() as Array<{ workspace_id: string }>
    let shared = false
    for (const membership of memberships) {
      const membersResponse = await fetch(
        `${base}/rest/v1/workspace_members?select=user_id&workspace_id=eq.${encodeURIComponent(membership.workspace_id)}`,
        { headers },
      )
      if (!membersResponse.ok) { shared = true; break }
      const members = await membersResponse.json() as Array<{ user_id: string }>
      if (members.some(member => member.user_id !== user.id)) { shared = true; break }
    }
    if (shared) continue
    for (const membership of memberships) {
      await fetch(`${base}/rest/v1/workspaces?id=eq.${encodeURIComponent(membership.workspace_id)}`, {
        method: 'DELETE',
        headers: { ...headers, Prefer: 'return=minimal' },
      })
    }
    const deleteResponse = await fetch(`${base}/auth/v1/admin/users/${encodeURIComponent(user.id)}`, {
      method: 'DELETE',
      headers,
    })
    if (deleteResponse.ok) deleted += 1
  }
  return deleted
}
