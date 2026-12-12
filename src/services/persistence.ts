import type { Audit, Website } from '@ottimo/contracts'
import type { AuditProgress } from '@ottimo/engine/core'
import { type LifecycleState } from './account-lifecycle'

export const STORAGE_SCHEMA_VERSION = 1 as const

export interface TenantPrincipal {
  userId: string
  tenantId: string
}

export interface PersistedEnvelope<T> {
  schemaVersion: typeof STORAGE_SCHEMA_VERSION
  tenantId: string
  updatedAt: string
  data: T
}

export interface AuditJob {
  id: string
  websiteId: string
  state: 'audit_queued' | 'audit_running' | 'audit_ready' | 'audit_failed_retryable'
  createdAt: string
  updatedAt: string
  auditId?: string
  error?: { code: string; message: string; retryable: boolean }
  /**
   * Real progress from the running worker (pages measured / total, current
   * step), written by audit-site-background as the run proceeds and read
   * by the run page through the audit-status poll. Absent while the job
   * is queued or before the worker's first progress write; dropped when
   * the job completes, since progress is a live-run signal, not a result.
   */
  progress?: AuditProgress
}

export interface PersistentRepository {
  listWebsites(principal: TenantPrincipal): Promise<Website[]>
  listAudits(principal: TenantPrincipal): Promise<Audit[]>
  listAuditsForListing(principal: TenantPrincipal): Promise<Audit[]>
  /**
   * Jobs the user can still come back to: queued or running jobs, plus
   * the latest failed job per website so a failed audit stays
   * discoverable until a newer job supersedes it. A job whose audit
   * completed is not listed — the saved audit is the record of it.
   */
  listActiveAuditJobs(principal: TenantPrincipal): Promise<AuditJob[]>
  getAudit(principal: TenantPrincipal, auditId: string): Promise<Audit | undefined>
  listAuditsForWebsite(principal: TenantPrincipal, websiteId: string): Promise<Audit[]>
  getAuditJob(principal: TenantPrincipal, jobId: string): Promise<AuditJob | undefined>
  saveAuditJob(principal: TenantPrincipal, job: AuditJob): Promise<void>
  getLifecycle(principal: TenantPrincipal): Promise<LifecycleState | undefined>
  saveLifecycle(principal: TenantPrincipal, state: LifecycleState): Promise<void>
  saveAudit(principal: TenantPrincipal, audit: Audit): Promise<void>
}

export interface ServerStorageAdapter {
  read<T>(key: string): Promise<PersistedEnvelope<T> | undefined>
  write<T>(key: string, value: PersistedEnvelope<T>): Promise<void>
}

/**
 * The source of workspace websites. The durable `tenant/<id>/websites`
 * envelope in `tenant_state` is never written in production (onboarding
 * writes the registered website only to the SQL `public.websites` table and
 * nothing else ever writes the envelope), so every server-backed account
 * listed zero websites and the audit check could never pass. Workspace
 * websites are therefore read from the SQL table; the envelope read below
 * remains only as the fallback for callers without a source (tests).
 */
export interface WebsiteSource {
  listWebsites(principal: TenantPrincipal): Promise<Website[]>
}

export function tenantKey(principal: TenantPrincipal, resource: 'websites' | 'audits' | 'audit-jobs' | 'lifecycle', id?: string): string {
  const suffix = id ? `/${id}` : ''
  return `tenant/${principal.tenantId}/${resource}${suffix}`
}

export class TenantRepository implements PersistentRepository {
  constructor(
    private readonly adapter: ServerStorageAdapter,
    private readonly websiteSource?: WebsiteSource,
  ) {}

  async listWebsites(principal: TenantPrincipal): Promise<Website[]> {
    requirePrincipal(principal)
    if (this.websiteSource) return this.websiteSource.listWebsites(principal)
    const envelope = await this.adapter.read<Website[]>(tenantKey(principal, 'websites'))
    return envelope?.tenantId === principal.tenantId ? envelope.data : []
  }

  /**
   * Saved-audit reads are ungated (Adrian, 2026-12-10): the gate is the
   * verified account only, not the current audit state. A saved audit is
   * released data; gating on `audit_ready` hid every completed audit the
   * moment a new audit was queued — and, after a later audit failed, a
   * failed run gated reads of audits that had already completed. The
   * ungating itself is the recovery path: no audit state can gate a read
   * again. The verified-account check stays as it was for direct reads:
   * an unverified account is still denied, rather than handed an empty
   * list that would mask the denial as "not found". Tenant ownership
   * still applies — reads go through the tenant-keyed adapter, so
   * another tenant's audits can never leak in.
   */
  async listAudits(principal: TenantPrincipal): Promise<Audit[]> {
    requirePrincipal(principal)
    const lifecycle = await this.getLifecycle(principal)
    if (!lifecycle) return []
    if (lifecycle.account !== 'verified') throw new Error('LIFECYCLE_ACCOUNT_NOT_VERIFIED')
    return this.readAudits(principal)
  }

  /**
   * Listing endpoints need the workspace as soon as a verified account exists,
   * even before the first audit is released. Returning an empty list is safer
   * than throwing here because the caller still needs the website list to
   * start that first audit. Direct reads are ungated the same way (see
   * listAudits): the gate is the verified account only, not the current
   * audit state.
   */
  async listAuditsForListing(principal: TenantPrincipal): Promise<Audit[]> {
    requirePrincipal(principal)
    const lifecycle = await this.getLifecycle(principal)
    if (!lifecycle || lifecycle.account !== 'verified') return []
    return this.readAudits(principal)
  }

  /**
   * The latest job per website that the user can still come back to:
   * queued or running jobs, plus the latest failed job per website so a
   * failed audit stays discoverable (with its error and a way back to
   * the run page, which retries it) until a newer job supersedes it.
   * Jobs whose audit completed are not listed — the saved audit is the
   * record of those. Reads go through the tenant-keyed adapter, so
   * another tenant's jobs can never leak in.
   */
  async listActiveAuditJobs(principal: TenantPrincipal): Promise<AuditJob[]> {
    requirePrincipal(principal)
    const websites = await this.listWebsites(principal)
    const jobs: AuditJob[] = []
    for (const website of websites) {
      const jobId = await this.getLatestAuditJobId(principal, website.id)
      if (!jobId) continue
      const job = await this.getAuditJob(principal, jobId)
      if (job && (job.state === 'audit_queued' || job.state === 'audit_running' || job.state === 'audit_failed_retryable')) {
        jobs.push(job)
      }
    }
    return jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  private async readAudits(principal: TenantPrincipal): Promise<Audit[]> {
    const envelope = await this.adapter.read<Audit[]>(tenantKey(principal, 'audits'))
    return envelope?.tenantId === principal.tenantId ? envelope.data : []
  }

  async getAudit(principal: TenantPrincipal, auditId: string): Promise<Audit | undefined> {
    requirePrincipal(principal)
    const audits = await this.listAudits(principal)
    return audits.find(audit => audit.id === auditId)
  }

  async listAuditsForWebsite(principal: TenantPrincipal, websiteId: string): Promise<Audit[]> {
    requirePrincipal(principal)
    const websites = await this.listWebsites(principal)
    if (!websites.some(website => website.id === websiteId)) return []
    const audits = await this.listAudits(principal)
    return audits.filter(audit => audit.websiteId === websiteId)
  }

  async getAuditJob(principal: TenantPrincipal, jobId: string): Promise<AuditJob | undefined> {
    requirePrincipal(principal)
    const envelope = await this.adapter.read<AuditJob>(tenantKey(principal, 'audit-jobs', jobId))
    return envelope?.tenantId === principal.tenantId ? envelope.data : undefined
  }

  /**
   * The most recent job queued for a website, used to make audit-start
   * idempotent: a resubmitted audit (for example after the run page
   * remounts) returns the active job instead of queueing a duplicate.
   * Stored as a pointer rather than a list because the adapter has no
   * key listing; a job queued before this pointer existed simply has
   * none, and audit-start falls back to the lifecycle's age instead.
   */
  async getLatestAuditJobId(principal: TenantPrincipal, websiteId: string): Promise<string | undefined> {
    requirePrincipal(principal)
    const envelope = await this.adapter.read<string>(tenantKey(principal, 'audit-jobs', `latest/${websiteId}`))
    return envelope?.tenantId === principal.tenantId ? envelope.data : undefined
  }

  async saveLatestAuditJobId(principal: TenantPrincipal, websiteId: string, jobId: string): Promise<void> {
    requirePrincipal(principal)
    await this.adapter.write(tenantKey(principal, 'audit-jobs', `latest/${websiteId}`), {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      tenantId: principal.tenantId,
      updatedAt: new Date().toISOString(),
      data: jobId,
    })
  }

  async saveAuditJob(principal: TenantPrincipal, job: AuditJob): Promise<void> {
    requirePrincipal(principal)
    await this.adapter.write(tenantKey(principal, 'audit-jobs', job.id), {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      tenantId: principal.tenantId,
      updatedAt: job.updatedAt,
      data: job,
    })
  }

  async getLifecycle(principal: TenantPrincipal): Promise<LifecycleState | undefined> {
    requirePrincipal(principal)
    const envelope = await this.adapter.read<LifecycleState>(tenantKey(principal, 'lifecycle'))
    return envelope?.tenantId === principal.tenantId ? envelope.data : undefined
  }

  async saveLifecycle(principal: TenantPrincipal, state: LifecycleState): Promise<void> {
    requirePrincipal(principal)
    await this.adapter.write(tenantKey(principal, 'lifecycle'), {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      tenantId: principal.tenantId,
      updatedAt: state.updatedAt,
      data: state,
    })
  }

  async saveAudit(principal: TenantPrincipal, audit: Audit): Promise<void> {
    requirePrincipal(principal)
    const websites = await this.listWebsites(principal)
    if (!websites.some(website => website.id === audit.websiteId)) {
      throw new Error('WEBSITE_ACCESS_DENIED')
    }
    const existing = await this.readAudits(principal)
    await this.adapter.write(tenantKey(principal, 'audits'), {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      tenantId: principal.tenantId,
      updatedAt: new Date().toISOString(),
      data: [...existing.filter(item => item.id !== audit.id), audit],
    })
  }
}

function requirePrincipal(principal: TenantPrincipal): void {
  if (!principal.userId || !principal.tenantId) throw new Error('AUTHENTICATION_REQUIRED')
}
