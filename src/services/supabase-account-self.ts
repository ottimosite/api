import { DurableRateLimiter } from './durable-rate-limit'
import { assertServiceRoleKey } from './supabase-tenant-repository'
import { createSupabaseStorageAdapter } from './supabase-storage'
import { tenantKey } from './persistence'
import type { AccountRole } from './supabase-accounts'

/**
 * Self-service account management for a signed-in user: read their account,
 * change their email, export their data, and delete their account.
 *
 * Everything here runs server-side with the service-role key, through the
 * same Supabase REST and Auth Admin API calls the workspace repository and
 * admin console already use. The browser never calls Supabase directly.
 *
 * What the live grants allow (supabase/migrations/20261207195000):
 * service_role has SELECT on account_roles, SELECT/INSERT/DELETE on
 * workspaces, SELECT/INSERT on workspace_members and websites, and
 * SELECT/INSERT/UPDATE on tenant_state. Account deletion therefore works
 * by deleting the user's sole-member workspaces — Postgres cascades the
 * memberships, websites, audits, findings, actions, reports and
 * tenant_state rows — and then deleting the auth user, which cascades the
 * profile and the account_roles row. There is deliberately no DELETE on
 * workspace_members, websites or tenant_state, so a workspace the user
 * shares with someone else cannot be half-deleted: that case is refused
 * with ACCOUNT_SHARED_WORKSPACE instead of silently dropping data that
 * belongs to other people. Shared workspaces cannot exist today (there is
 * no invite/team flow), so the refusal is a guard, not a live path.
 */
export class AccountSelfError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export interface SelfAccount {
  userId: string
  email: string
  emailConfirmedAt: string | null
  createdAt: string
  lastSignInAt: string | null
  role: AccountRole
  workspace: { id: string; name: string } | null
  websiteCount: number
  auditCount: number
}

export interface AccountExport {
  exportedAt: string
  product: 'Ottimo'
  account: {
    userId: string
    email: string
    emailConfirmedAt: string | null
    createdAt: string
    lastSignInAt: string | null
    role: AccountRole
  }
  workspaces: Array<{
    id: string
    name: string
    createdAt: string
    role: string
    websites: Array<{ id: string; name: string; url: string; createdAt: string }>
  }>
  /** tenant_state rows as stored, grouped by workspace. */
  auditData: Array<{
    workspaceId: string
    storageKey: string
    value: unknown
    createdAt: string
    updatedAt: string
  }>
}

interface AdminUser {
  id: string
  email?: string | null
  email_confirmed_at?: string | null
  created_at?: string | null
  last_sign_in_at?: string | null
}

interface MembershipRow {
  workspace_id: string
  user_id: string
  role: string
  created_at: string
}

interface WorkspaceRow {
  id: string
  name: string
  created_by: string
  created_at: string
}

interface WebsiteRow {
  id: string
  name: string
  url: string
  created_at: string
}

interface TenantStateRow {
  storage_key: string
  value: unknown
  created_at: string
  updated_at: string
}

function isEmail(value: string): boolean {
  return value.length >= 3 && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

/**
 * How fresh the last magic-link sign-in must be for sensitive account
 * actions (email change, export, delete). A stolen session cookie alone
 * must not be enough: the holder also needs recent access to the
 * account's inbox (Paladin F1, 2026-12-11). `last_sign_in_at` only moves
 * on a real sign-in, not on token refresh, so this cannot be satisfied
 * by an old session quietly refreshing itself.
 */
export const REAUTH_WINDOW_MS = 15 * 60 * 1000

export class SupabaseSelfAccountService {
  private readonly rateLimiter: DurableRateLimiter

  constructor(
    private readonly config: { url: string; secretKey: string; publishableKey?: string },
    rateLimiter?: DurableRateLimiter,
  ) {
    assertServiceRoleKey(config.secretKey)
    this.rateLimiter = rateLimiter ?? new DurableRateLimiter(config)
  }

  private assertFreshSignIn(user: AdminUser, now = Date.now()): void {
    const lastSignIn = user.last_sign_in_at ? Date.parse(user.last_sign_in_at) : NaN
    if (!Number.isFinite(lastSignIn) || now - lastSignIn > REAUTH_WINDOW_MS) {
      throw new AccountSelfError('REAUTH_REQUIRED')
    }
  }

  private base(): string {
    return this.config.url.replace(/\/+$/, '')
  }

  private adminHeaders(): Record<string, string> {
    return {
      apikey: this.config.secretKey,
      authorization: `Bearer ${this.config.secretKey}`,
      accept: 'application/json',
      'content-type': 'application/json',
    }
  }

  private async getAdminUser(userId: string): Promise<AdminUser> {
    const response = await fetch(`${this.base()}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
      headers: this.adminHeaders(),
    })
    if (response.status === 404) throw new AccountSelfError('ACCOUNT_NOT_FOUND')
    if (!response.ok) throw new AccountSelfError('ACCOUNT_UNAVAILABLE')
    return (await response.json()) as AdminUser
  }

  private async getRole(userId: string): Promise<AccountRole> {
    const response = await fetch(
      `${this.base()}/rest/v1/account_roles?select=role&user_id=eq.${encodeURIComponent(userId)}&limit=1`,
      { headers: this.adminHeaders() },
    )
    if (!response.ok) throw new AccountSelfError('ACCOUNT_UNAVAILABLE')
    const rows = (await response.json()) as Array<{ role: AccountRole }>
    return rows[0]?.role ?? 'client'
  }

  private async listMemberships(userId: string): Promise<MembershipRow[]> {
    const response = await fetch(
      `${this.base()}/rest/v1/workspace_members?select=workspace_id,user_id,role,created_at&user_id=eq.${encodeURIComponent(userId)}`,
      { headers: this.adminHeaders() },
    )
    if (!response.ok) throw new AccountSelfError('ACCOUNT_UNAVAILABLE')
    return (await response.json()) as MembershipRow[]
  }

  private async listWorkspaces(workspaceIds: string[]): Promise<WorkspaceRow[]> {
    if (workspaceIds.length === 0) return []
    const filter = workspaceIds.map(id => '"' + id.replaceAll('"', '""') + '"').join(',')
    const response = await fetch(
      `${this.base()}/rest/v1/workspaces?select=id,name,created_by,created_at&id=in.(${encodeURIComponent(filter)})&order=created_at.asc`,
      { headers: this.adminHeaders() },
    )
    if (!response.ok) throw new AccountSelfError('ACCOUNT_UNAVAILABLE')
    return (await response.json()) as WorkspaceRow[]
  }

  async getAccount(userId: string): Promise<SelfAccount> {
    const user = await this.getAdminUser(userId)
    const [role, memberships] = await Promise.all([this.getRole(userId), this.listMemberships(userId)])
    const workspaces = await this.listWorkspaces(memberships.map(item => item.workspace_id))
    const workspace = workspaces[0] ?? null

    let websiteCount = 0
    let auditCount = 0
    if (workspace) {
      const websitesResponse = await fetch(
        `${this.base()}/rest/v1/websites?select=id&workspace_id=eq.${encodeURIComponent(workspace.id)}`,
        { headers: this.adminHeaders() },
      )
      if (!websitesResponse.ok) throw new AccountSelfError('ACCOUNT_UNAVAILABLE')
      websiteCount = ((await websitesResponse.json()) as unknown[]).length

      const adapter = createSupabaseStorageAdapter({ url: this.config.url, secretKey: this.config.secretKey })
      const audits = await adapter.read<unknown[]>(tenantKey({ userId, tenantId: workspace.id }, 'audits'))
      auditCount = Array.isArray(audits?.data) ? audits.data.length : 0
    }

    return {
      userId: user.id,
      email: user.email ?? '',
      emailConfirmedAt: user.email_confirmed_at ?? null,
      createdAt: user.created_at ?? '',
      lastSignInAt: user.last_sign_in_at ?? null,
      role,
      workspace: workspace ? { id: workspace.id, name: workspace.name } : null,
      websiteCount,
      auditCount,
    }
  }

  /**
   * Starts an email change through the user's OWN token
   * (PUT /auth/v1/user), never the Admin API. The admin endpoint applies
   * an email change immediately with no confirmation, so anyone holding
   * a live session could move the account to an address they control
   * and sign in by magic link permanently, with no veto for the real
   * owner (Paladin F1, HIGH). The user-token endpoint runs GoTrue's
   * secure-email-change flow: the change is staged until the new
   * address confirms (and, with secure email change on, the current
   * address too). A fresh magic-link sign-in is required first.
   */
  async requestEmailChange(
    userId: string,
    newEmail: string,
    accessToken: string,
  ): Promise<{ email: string; confirmationSent: true }> {
    const normalised = newEmail.trim().toLowerCase()
    if (!isEmail(normalised)) throw new AccountSelfError('EMAIL_INVALID')
    if (!accessToken || !this.config.publishableKey) throw new AccountSelfError('REAUTH_REQUIRED')
    const allowed = await this.rateLimiter.allowAll([
      { bucket: 'email-change-user', key: userId, maxRequests: 5, windowSeconds: 600 },
      { bucket: 'email-change-target', key: normalised, maxRequests: 5, windowSeconds: 600 },
    ])
    if (!allowed) throw new AccountSelfError('EMAIL_CHANGE_RATE_LIMITED')

    const user = await this.getAdminUser(userId)
    this.assertFreshSignIn(user)
    if (normalised === (user.email ?? '').toLowerCase()) throw new AccountSelfError('EMAIL_UNCHANGED')

    const response = await fetch(`${this.base()}/auth/v1/user`, {
      method: 'PUT',
      headers: {
        apikey: this.config.publishableKey,
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email: normalised }),
    })
    if (response.ok) return { email: normalised, confirmationSent: true as const }

    const detail = await response.text().catch(() => '')
    if (response.status === 401 || response.status === 403) throw new AccountSelfError('REAUTH_REQUIRED')
    if (response.status === 422 || /already/i.test(detail)) throw new AccountSelfError('EMAIL_TAKEN')
    throw new AccountSelfError('EMAIL_CHANGE_FAILED')
  }

  async exportAccountData(userId: string): Promise<AccountExport> {
    const user = await this.getAdminUser(userId)
    // Export is the whole account in one file: fresh sign-in required,
    // a live session cookie alone is not enough (Paladin F1).
    this.assertFreshSignIn(user)
    const [role, memberships] = await Promise.all([this.getRole(userId), this.listMemberships(userId)])
    const workspaces = await this.listWorkspaces(memberships.map(item => item.workspace_id))
    const membershipByWorkspace = new Map(memberships.map(item => [item.workspace_id, item.role]))

    const exportedWorkspaces: AccountExport['workspaces'] = []
    const auditData: AccountExport['auditData'] = []
    for (const workspace of workspaces) {
      const [websitesResponse, stateResponse] = await Promise.all([
        fetch(
          `${this.base()}/rest/v1/websites?select=id,name,url,created_at&workspace_id=eq.${encodeURIComponent(workspace.id)}&order=created_at.asc`,
          { headers: this.adminHeaders() },
        ),
        fetch(
          `${this.base()}/rest/v1/tenant_state?select=storage_key,value,created_at,updated_at&tenant_id=eq.${encodeURIComponent(workspace.id)}&order=storage_key.asc&limit=1000`,
          { headers: this.adminHeaders() },
        ),
      ])
      if (!websitesResponse.ok || !stateResponse.ok) throw new AccountSelfError('ACCOUNT_UNAVAILABLE')
      const websites = (await websitesResponse.json()) as WebsiteRow[]
      const stateRows = (await stateResponse.json()) as TenantStateRow[]
      exportedWorkspaces.push({
        id: workspace.id,
        name: workspace.name,
        createdAt: workspace.created_at,
        role: membershipByWorkspace.get(workspace.id) ?? 'member',
        websites: websites.map(item => ({ id: item.id, name: item.name, url: item.url, createdAt: item.created_at })),
      })
      for (const row of stateRows) {
        auditData.push({
          workspaceId: workspace.id,
          storageKey: row.storage_key,
          value: row.value,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        })
      }
    }

    return {
      exportedAt: new Date().toISOString(),
      product: 'Ottimo',
      account: {
        userId: user.id,
        email: user.email ?? '',
        emailConfirmedAt: user.email_confirmed_at ?? null,
        createdAt: user.created_at ?? '',
        lastSignInAt: user.last_sign_in_at ?? null,
        role,
      },
      workspaces: exportedWorkspaces,
      auditData,
    }
  }

  /**
   * Deletes the account and everything that belongs to it: the user's
   * sole-member workspaces (Postgres cascades the memberships, websites,
   * audits, findings, actions, reports and tenant_state rows), then the
   * auth user itself (which cascades the profile and the account_roles
   * row). The caller must already have the user's typed confirmation.
   */
  async deleteAccount(userId: string): Promise<{ deleted: true }> {
    const user = await this.getAdminUser(userId)
    // Typed-email confirmation is not a secret; deletion also requires
    // a fresh magic-link sign-in (Paladin F1).
    this.assertFreshSignIn(user)

    const role = await this.getRole(userId)
    if (role === 'admin') {
      const response = await fetch(
        `${this.base()}/rest/v1/account_roles?select=user_id&role=eq.admin`,
        { headers: this.adminHeaders() },
      )
      if (!response.ok) throw new AccountSelfError('ACCOUNT_UNAVAILABLE')
      const admins = (await response.json()) as unknown[]
      if (admins.length <= 1) throw new AccountSelfError('LAST_ADMIN')
    }

    const memberships = await this.listMemberships(userId)
    const workspaces = await this.listWorkspaces(memberships.map(item => item.workspace_id))

    for (const workspace of workspaces) {
      const membersResponse = await fetch(
        `${this.base()}/rest/v1/workspace_members?select=user_id&workspace_id=eq.${encodeURIComponent(workspace.id)}`,
        { headers: this.adminHeaders() },
      )
      if (!membersResponse.ok) throw new AccountSelfError('ACCOUNT_UNAVAILABLE')
      const members = (await membersResponse.json()) as Array<{ user_id: string }>
      if (members.some(member => member.user_id !== userId)) {
        throw new AccountSelfError('ACCOUNT_SHARED_WORKSPACE')
      }
    }

    for (const workspace of workspaces) {
      const response = await fetch(
        `${this.base()}/rest/v1/workspaces?id=eq.${encodeURIComponent(workspace.id)}`,
        { method: 'DELETE', headers: { ...this.adminHeaders(), Prefer: 'return=minimal' } },
      )
      if (!response.ok) throw new AccountSelfError('ACCOUNT_DELETE_FAILED')
    }

    const response = await fetch(`${this.base()}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
      headers: this.adminHeaders(),
    })
    if (!response.ok) throw new AccountSelfError('ACCOUNT_DELETE_FAILED')

    return { deleted: true as const }
  }
}
