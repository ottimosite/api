import type { Website } from '@ottimo/contracts'
import type { TenantPrincipal, WebsiteSource } from './persistence'
import { canonicaliseUrl } from '../lib/validation'

export interface WorkspaceRecord {
  id: string
  name: string
  createdBy: string
  createdAt: string
}

export interface WebsiteRecord {
  id: string
  workspaceId: string
  name: string
  url: string
  createdBy: string
  createdAt: string
}

export interface SupabaseTenantRepositoryConfig {
  url: string
  secretKey: string
}

/** A PostgREST row from `public.websites` (snake_case column names). */
interface WebsiteRow {
  id: string
  workspace_id: string
  name: string
  url: string
  created_by: string
  created_at: string
}

/**
 * Maps a PostgREST row to the domain record. The raw rows are snake_case;
 * returning them cast as `WebsiteRecord` left `createdAt` (and
 * `workspaceId`/`createdBy`) undefined at runtime.
 */
function toWebsiteRecord(row: WebsiteRow): WebsiteRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    url: row.url,
    createdBy: row.created_by,
    createdAt: row.created_at,
  }
}

/**
 * Fails fast when the configured Supabase secret is not a service-role key.
 *
 * The workspace repository and the tenant-state store both call PostgREST
 * and the Auth admin API with this key, and both need the service role: row
 * level security is bypassed for it, while the anon key gets empty reads and
 * 403s on every write. An anon key pasted as SUPABASE_SECRET_KEY therefore
 * fails silently — /start still sends its email through the publishable key
 * and takes the opaque existing-account path, but no workspace is ever
 * created, so every sign-in later dies at the workspace step with a bare
 * SUPABASE_DATABASE_REQUEST_FAILED. That is the 18:42 failure, with the
 * public.workspaces and workspace_members tables still empty.
 *
 * Service-role keys are JWTs whose payload has role "service_role", so the
 * check decodes the payload and throws when a role claim is present and is
 * not service_role. Values that are not JWTs (test fakes) and keys without a
 * role claim pass through untouched.
 */
export function assertServiceRoleKey(secretKey: string): void {
  const payload = decodeJwtPayload(secretKey)
  if (!payload) return
  if (typeof payload.role !== 'string') return
  if (payload.role !== 'service_role') throw new Error('SUPABASE_SECRET_KEY_NOT_SERVICE_ROLE')
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'),
    ) as unknown
    if (payload && typeof payload === 'object') return payload as Record<string, unknown>
  } catch {
    return undefined
  }
  return undefined
}

export interface WorkspaceRepository {
  findWorkspaceForUser(userId: string): Promise<WorkspaceRecord | undefined>
  findWebsite(workspaceId: string, websiteId: string): Promise<WebsiteRecord | undefined>
  listWebsites(workspaceId: string): Promise<WebsiteRecord[]>
  createWorkspace(userId: string, name: string): Promise<WorkspaceRecord>
  createWebsite(workspaceId: string, userId: string, name: string, url: string): Promise<WebsiteRecord>
  deleteWebsite(workspaceId: string, websiteId: string): Promise<void>
  renameWebsite(workspaceId: string, websiteId: string, name: string): Promise<WebsiteRecord>
}

export class SupabaseWorkspaceRepository implements WorkspaceRepository {
  constructor(private readonly config: SupabaseTenantRepositoryConfig) {
    assertServiceRoleKey(config.secretKey)
  }

  async findWorkspaceForUser(userId: string): Promise<WorkspaceRecord | undefined> {
    // A user can end up with more than one workspace (for example when an
    // earlier onboarding attempt created one and a later verification ran
    // before the first lifecycle was recorded). Returning undefined in that
    // case made every later step provision yet another workspace, so the
    // lifecycle was saved under a fresh empty tenant instead of the workspace
    // that already holds the user's website. Resolve to the earliest-created
    // workspace instead, so verification always lands on the original tenant.
    const workspaces = await this.findWorkspacesForUser(userId)
    return workspaces[0]
  }

  async findWorkspacesForUser(userId: string): Promise<WorkspaceRecord[]> {
    const memberships = await this.request<Array<{ workspace_id: string }>>(
      '/rest/v1/workspace_members?select=workspace_id&user_id=eq.' + encodeURIComponent(userId),
    )
    const workspaceIds = memberships.map(item => item.workspace_id)
    if (workspaceIds.length === 0) return []

    const filter = workspaceIds.map(id => '"' + id.replaceAll('"', '""') + '"').join(',')
    return await this.request<WorkspaceRecord[]>(
      '/rest/v1/workspaces?select=id,name,created_by,created_at&id=in.(' + encodeURIComponent(filter) + ')&order=created_at.asc',
    )
  }

  async listWebsites(workspaceId: string): Promise<WebsiteRecord[]> {
    // No limit: the audit flow lists every website in the workspace, and a
    // limit=1 here silently hid every website after the first.
    const rows = await this.request<WebsiteRow[]>(
      '/rest/v1/websites?select=id,workspace_id,name,url,created_by,created_at&workspace_id=eq.' +
      encodeURIComponent(workspaceId) + '&order=created_at.asc',
    )
    return rows.map(toWebsiteRecord)
  }

  async findWebsite(workspaceId: string, websiteId: string): Promise<WebsiteRecord | undefined> {
    const rows = await this.request<WebsiteRow[]>(
      '/rest/v1/websites?select=id,workspace_id,name,url,created_by,created_at&id=eq.' +
      encodeURIComponent(websiteId) + '&workspace_id=eq.' + encodeURIComponent(workspaceId) + '&limit=1',
    )
    return rows[0] ? toWebsiteRecord(rows[0]) : undefined
  }

  async createWorkspace(userId: string, name: string): Promise<WorkspaceRecord> {
    const existing = await this.findWorkspaceForUser(userId)
    if (existing) {
      await this.ensureOwnerMembership(existing.id, userId)
      return existing
    }

    const created = await this.request<WorkspaceRecord[]>('/rest/v1/workspaces', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ name: name.trim(), created_by: userId }),
    })
    const workspace = created[0]
    if (!workspace) throw new Error('WORKSPACE_CREATE_FAILED')

    try {
      await this.ensureOwnerMembership(workspace.id, userId)
    } catch (error) {
      try {
        await this.deleteWorkspace(workspace.id)
      } catch {
        // Preserve the original failure; an orphan cleanup failure is observable
        // through the provider logs without masking the provisioning error.
      }
      throw error
    }

    return workspace
  }

  private async ensureOwnerMembership(workspaceId: string, userId: string): Promise<void> {
    const existing = await this.request<Array<{ role: string }>>(
      '/rest/v1/workspace_members?select=role&workspace_id=eq.' +
      encodeURIComponent(workspaceId) + '&user_id=eq.' + encodeURIComponent(userId) + '&limit=1',
    )
    if (existing[0]) return

    const response = await fetch(this.config.url.replace(/\/+$/, '') + '/rest/v1/workspace_members', {
      method: 'POST',
      headers: {
        apikey: this.config.secretKey,
        authorization: 'Bearer ' + this.config.secretKey,
        accept: 'application/json',
        'content-type': 'application/json',
        Prefer: 'return=representation',
      },
      body: JSON.stringify({ workspace_id: workspaceId, user_id: userId, role: 'owner' }),
    })
    if (response.ok) return
    if (response.status === 409) {
      const membership = await this.request<Array<{ role: string }>>(
        '/rest/v1/workspace_members?select=role&workspace_id=eq.' +
        encodeURIComponent(workspaceId) + '&user_id=eq.' + encodeURIComponent(userId) + '&limit=1',
      )
      if (membership[0]) return
    }
    throw new Error('WORKSPACE_MEMBERSHIP_CREATE_FAILED')
  }

  private async deleteWorkspace(workspaceId: string): Promise<void> {
    const response = await fetch(
      this.config.url.replace(/\/+$/, '') + '/rest/v1/workspaces?id=eq.' + encodeURIComponent(workspaceId),
      {
        method: 'DELETE',
        headers: {
          apikey: this.config.secretKey,
          authorization: 'Bearer ' + this.config.secretKey,
          accept: 'application/json',
          Prefer: 'return=minimal',
        },
      },
    )
    if (!response.ok) throw new Error('WORKSPACE_ROLLBACK_FAILED')
  }

  async createWebsite(workspaceId: string, userId: string, name: string, url: string): Promise<WebsiteRecord> {
    // Store one canonical spelling per website so onboarding, add-website
    // and audit matching all dedupe against the same URL.
    const canonicalUrl = canonicaliseUrl(url)
    if (!canonicalUrl) throw new Error('WEBSITE_URL_INVALID')
    const existing = await this.request<WebsiteRow[]>(
      '/rest/v1/websites?select=id,workspace_id,name,url,created_by,created_at&workspace_id=eq.' +
      encodeURIComponent(workspaceId) + '&url=eq.' + encodeURIComponent(canonicalUrl) + '&limit=1',
    )
    if (existing[0]) return toWebsiteRecord(existing[0])

    const created = await this.request<WebsiteRow[]>('/rest/v1/websites', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        workspace_id: workspaceId,
        name: name.trim(),
        url: canonicalUrl,
        created_by: userId,
      }),
    })
    const website = created[0]
    if (!website) throw new Error('WEBSITE_CREATE_FAILED')
    return toWebsiteRecord(website)
  }

  /**
   * Removes a website record from the workspace. Ownership is enforced by
   * the lookup: a website outside this workspace is not found, so it can
   * never be deleted. The delete is scoped to both the website id and the
   * workspace id, so a concurrent delete in another workspace cannot remove
   * this row.
   *
   * Audits are deliberately NOT deleted here: they live in the tenant's
   * audit envelope with their own URL and stay listed and readable after
   * the website is gone.
   */
  async deleteWebsite(workspaceId: string, websiteId: string): Promise<void> {
    const existing = await this.findWebsite(workspaceId, websiteId)
    if (!existing) throw new Error('WEBSITE_NOT_FOUND')

    // Raw fetch, not this.request: PostgREST answers a minimal delete with
    // 204 and no body, which response.json() would reject.
    const response = await fetch(
      this.config.url.replace(/\/+$/, '') + '/rest/v1/websites?id=eq.' + encodeURIComponent(websiteId) +
      '&workspace_id=eq.' + encodeURIComponent(workspaceId),
      {
        method: 'DELETE',
        headers: {
          apikey: this.config.secretKey,
          authorization: 'Bearer ' + this.config.secretKey,
          accept: 'application/json',
          Prefer: 'return=minimal',
        },
      },
    )
    if (!response.ok) throw new Error('WEBSITE_DELETE_FAILED')
  }

  /**
   * Renames a website. Name-only by design: the URL is the canonical
   * dedupe key, so a URL change goes through remove + re-add instead of
   * silently merging two records for the same site.
   */
  async renameWebsite(workspaceId: string, websiteId: string, name: string): Promise<WebsiteRecord> {
    const trimmed = name.trim()
    if (!trimmed || trimmed.length > 160) throw new Error('WEBSITE_NAME_INVALID')

    const existing = await this.findWebsite(workspaceId, websiteId)
    if (!existing) throw new Error('WEBSITE_NOT_FOUND')

    const updated = await this.request<WebsiteRow[]>(
      '/rest/v1/websites?id=eq.' + encodeURIComponent(websiteId) + '&workspace_id=eq.' + encodeURIComponent(workspaceId),
      {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ name: trimmed }),
      },
    )
    const website = updated[0]
    if (!website) throw new Error('WEBSITE_RENAME_FAILED')
    return toWebsiteRecord(website)
  }

  async resolveTenant(userId: string): Promise<string | undefined> {
    const workspace = await this.findWorkspaceForUser(userId)
    return workspace?.id
  }
  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    // Include the request and the provider's answer in the error: a bare
    // SUPABASE_DATABASE_REQUEST_FAILED hid the failing workspace request for
    // a whole day (the 18:42 sign-in died on one of these calls and the log
    // could not say which request or why). The body is provider diagnostics
    // (PostgREST code/message), truncated; it never contains credentials.
    const method = init.method ?? 'GET'
    const response = await fetch(this.config.url.replace(/\/+$/, '') + path, {
      ...init,
      headers: {
        apikey: this.config.secretKey,
        authorization: 'Bearer ' + this.config.secretKey,
        accept: 'application/json',
        'content-type': 'application/json',
        ...init.headers,
      },
    })
    if (!response.ok) {
      throw new Error(
        `SUPABASE_DATABASE_REQUEST_FAILED: ${method} ${path.split('?')[0]} -> ${response.status} ${await response.text().then(text => text.slice(0, 200)).catch(() => '')}`,
      )
    }
    return await response.json() as T
  }
}

/**
 * The SQL `public.websites` table as the website source for the durable
 * repository: workspace websites are listed from the table, mapped to the
 * domain shape. Use this wherever the audit flow reads websites, so the
 * check and the save both see the same records onboarding and add-website
 * create.
 */
export function sqlWebsiteSource(repository: SupabaseWorkspaceRepository): WebsiteSource {
  return {
    async listWebsites(principal: TenantPrincipal): Promise<Website[]> {
      const records = await repository.listWebsites(principal.tenantId)
      return records.map(record => ({
        id: record.id,
        name: record.name,
        url: record.url,
        createdAt: record.createdAt,
      }))
    },
  }
}
