export type AccountRole = 'admin' | 'client'

export interface AccountSummary {
  userId: string
  email: string
  role: AccountRole
  emailConfirmedAt: string | null
  createdAt: string
  workspaceName: string | null
  workspaceCount: number
  websiteCount: number
  latestAudit: { status: string; createdAt: string } | null
}

export interface AccountRepository {
  getRole(userId: string): Promise<AccountRole | null>
  listAccounts(): Promise<AccountSummary[]>
  setRole(targetUserId: string, role: AccountRole, actorUserId: string): Promise<AccountRole>
}

export class AccountRoleError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

interface AccountRow {
  user_id: string
  role: AccountRole
}

interface WorkspaceRow {
  id: string
  name: string
  created_at: string
}

interface WebsiteRow {
  id: string
  workspace_id: string
}

interface TenantAuditStateRow {
  tenant_id: string
  value: {
    tenantId?: unknown
    data?: Array<{ createdAt?: unknown; partial?: unknown }>
  } | null
}

interface LatestAudit {
  status: string
  createdAt: string
}

function restHeaders(secretKey: string): Record<string, string> {
  return {
    apikey: secretKey,
    authorization: `Bearer ${secretKey}`,
    accept: 'application/json',
  }
}



export class SupabaseAccountRepository implements AccountRepository {
  constructor(private config: { url: string; secretKey: string }) {}

  private restUrl(path: string, params = ''): string {
    return `${this.config.url.replace(/\/+$/, '')}${path}${params}`
  }

  private async getJson<T>(path: string, params = ''): Promise<T> {
    const response = await fetch(this.restUrl(path, params), {
      headers: restHeaders(this.config.secretKey),
    })
    if (!response.ok) throw new Error(`ACCOUNT_DATA_UNAVAILABLE:${response.status}`)
    return (await response.json()) as T
  }

  async getRole(userId: string): Promise<AccountRole | null> {
    const rows = await this.getJson<AccountRow[]>(
      '/rest/v1/account_roles',
      `?select=user_id,role&user_id=eq.${encodeURIComponent(userId)}&limit=1`,
    )
    return rows[0]?.role ?? null
  }

  async listAccounts(): Promise<AccountSummary[]> {
    const base = this.config.url.replace(/\/+$/, '')
    const usersResponse = await fetch(`${base}/auth/v1/admin/users?page=1&per_page=200`, {
      headers: restHeaders(this.config.secretKey),
    })
    if (!usersResponse.ok) throw new Error(`ACCOUNT_USERS_UNAVAILABLE:${usersResponse.status}`)
    const usersPayload = (await usersResponse.json()) as { users?: Array<{
      id: string
      email?: string | null
      email_confirmed_at?: string | null
      created_at?: string | null
    }> }
    const users = usersPayload.users ?? []

    const [roleRows, membershipRows, workspaceRows, websiteRows] = await Promise.all([
          this.getJson<AccountRow[]>('/rest/v1/account_roles', '?select=user_id,role&limit=1000'),
          this.getJson<Array<{ user_id: string; workspace_id: string }>>('/rest/v1/workspace_members', '?select=user_id,workspace_id&limit=1000'),
          this.getJson<WorkspaceRow[]>('/rest/v1/workspaces', '?select=id,name,created_at&limit=1000'),
          this.getJson<WebsiteRow[]>('/rest/v1/websites', '?select=id,workspace_id&limit=1000'),
        ])

    // Saved audits live in the tenant_state envelope at
    // tenant/<workspaceId>/audits (see TenantRepository.saveAudit); the
    // relational public.audits table is never written, so reading it here
    // left the admin latest-audit column permanently empty. Derive the
    // latest saved audit per workspace from the envelope instead. A saved
    // audit is a completed run; `partial` is the only status distinction
    // the stored record carries.
    const auditStateRows = workspaceRows.length
      ? await this.getJson<TenantAuditStateRow[]>(
          '/rest/v1/tenant_state',
          `?select=tenant_id,value&tenant_id=in.(${workspaceRows.map(row => row.id).join(',')})&storage_key=like.tenant/*/audits&limit=1000`,
        )
      : []

    const roles = new Map(roleRows.map(row => [row.user_id, row.role]))
    const workspacesById = new Map(workspaceRows.map(row => [row.id, row]))
    const websitesByWorkspace = new Map<string, number>()
    for (const website of websiteRows) {
      websitesByWorkspace.set(website.workspace_id, (websitesByWorkspace.get(website.workspace_id) ?? 0) + 1)
    }
    const latestAuditByWorkspace = new Map<string, LatestAudit>()
    for (const row of auditStateRows) {
      // Same tenant check TenantRepository applies to envelope reads: a
      // mismatched envelope is not this workspace's data.
      if (!row.value || row.value.tenantId !== row.tenant_id || !Array.isArray(row.value.data)) continue
      for (const audit of row.value.data) {
        if (typeof audit?.createdAt !== 'string' || !Number.isFinite(new Date(audit.createdAt).getTime())) continue
        const current = latestAuditByWorkspace.get(row.tenant_id)
        if (!current || audit.createdAt > current.createdAt) {
          latestAuditByWorkspace.set(row.tenant_id, {
            status: audit.partial === true ? 'partial' : 'complete',
            createdAt: audit.createdAt,
          })
        }
      }
    }

    const workspaceIdsByUser = new Map<string, string[]>()
    for (const membership of membershipRows) {
      const ids = workspaceIdsByUser.get(membership.user_id) ?? []
      ids.push(membership.workspace_id)
      workspaceIdsByUser.set(membership.user_id, ids)
    }

    const accounts: AccountSummary[] = users.map(user => {
      const workspaceIds = (workspaceIdsByUser.get(user.id) ?? []).filter(id => workspacesById.has(id))
      const workspace = [...workspaceIds]
        .map(id => workspacesById.get(id)!)
        .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())[0] ?? null
      const latestAudit = workspace ? latestAuditByWorkspace.get(workspace.id) ?? null : null

      return {
        userId: user.id,
        email: user.email ?? '',
        role: roles.get(user.id) ?? 'client',
        emailConfirmedAt: user.email_confirmed_at ?? null,
        createdAt: user.created_at ?? '',
        workspaceName: workspace?.name ?? null,
        workspaceCount: workspaceIds.length,
        websiteCount: workspace ? websitesByWorkspace.get(workspace.id) ?? 0 : 0,
        latestAudit: latestAudit ? { status: latestAudit.status, createdAt: latestAudit.createdAt } : null,
      }
    })

    return accounts.sort((a, b) => {
      if (a.role !== b.role) return a.role === 'admin' ? -1 : 1
      return a.email.localeCompare(b.email)
    })
  }

  async setRole(targetUserId: string, role: AccountRole, actorUserId: string): Promise<AccountRole> {
    const response = await fetch(this.restUrl('/rest/v1/rpc/set_account_role'), {
      method: 'POST',
      headers: { ...restHeaders(this.config.secretKey), 'content-type': 'application/json' },
      body: JSON.stringify({
        target_user_id: targetUserId,
        new_role: role,
        actor_user_id: actorUserId,
      }),
    })

    if (response.ok) return (await response.json()) as AccountRole

    const body = await response.json().catch(() => null) as { message?: string } | null
    const message = body?.message ?? ''
    if (message.includes('NOT_ADMIN')) throw new AccountRoleError('NOT_ADMIN')
    if (message.includes('CANNOT_DEMOTE_SELF')) throw new AccountRoleError('CANNOT_DEMOTE_SELF')
    if (message.includes('LAST_ADMIN')) throw new AccountRoleError('LAST_ADMIN')
    throw new AccountRoleError('ACCOUNT_ROLE_UPDATE_FAILED')
  }
}