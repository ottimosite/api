import { describe, expect, it } from 'vitest'
import { STORAGE_SCHEMA_VERSION, TenantRepository, tenantKey, type ServerStorageAdapter } from './persistence'
import { initialLifecycle, transitionLifecycle } from './account-lifecycle'

const principal = { userId: 'user-1', tenantId: 'tenant-1' }

function adapter(): ServerStorageAdapter & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>()
  return {
    values,
    async read<T>(key: string) { return values.get(key) as { schemaVersion: 1; tenantId: string; updatedAt: string; data: T } | undefined },
    async write<T>(key: string, value: { schemaVersion: 1; tenantId: string; updatedAt: string; data: T }) { values.set(key, value) },
  }
}

function seedWebsites(storage: ServerStorageAdapter & { values: Map<string, unknown> }, owner: typeof principal, websites: Array<{ id: string; name: string; url: string; createdAt: string }>): void {
  storage.values.set(tenantKey(owner, 'websites'), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId: owner.tenantId,
    updatedAt: new Date().toISOString(),
    data: websites,
  })
}

describe('tenant-safe persistence boundary', () => {
  it('namespaces every resource by tenant', () => {
    expect(tenantKey(principal, 'audits')).toBe('tenant/tenant-1/audits')
    expect(tenantKey({ ...principal, tenantId: 'tenant-2' }, 'audits')).not.toBe(tenantKey(principal, 'audits'))
  })

  it('requires an authenticated tenant before reading or writing', async () => {
    const repository = new TenantRepository(adapter())
    await expect(repository.listAudits({ userId: '', tenantId: '' })).rejects.toThrow('AUTHENTICATION_REQUIRED')
  })

  it('never returns another tenant envelope', async () => {
    const storage = adapter()
    storage.values.set(tenantKey(principal, 'websites'), {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      tenantId: 'tenant-2',
      updatedAt: new Date().toISOString(),
      data: [{ id: 'other', name: 'Other', url: 'https://other.test', createdAt: '2026-09-20T00:00:00Z' }],
    })
    await expect(new TenantRepository(storage).listWebsites(principal)).resolves.toEqual([])
  })

  it('persists audit jobs under the authenticated tenant', async () => {
    const repository = new TenantRepository(adapter())
    const job = {
      id: 'job-1',
      websiteId: 'site-1',
      state: 'audit_queued' as const,
      createdAt: '2026-09-25T20:00:00Z',
      updatedAt: '2026-09-25T20:00:00Z',
    }
    await repository.saveAuditJob(principal, job)
    await expect(repository.getAuditJob(principal, 'job-1')).resolves.toEqual(job)
    await expect(repository.getAuditJob({ ...principal, tenantId: 'tenant-2' }, 'job-1')).resolves.toBeUndefined()
  })

  it('round-trips real progress on a running audit job', async () => {
    const repository = new TenantRepository(adapter())
    const job = {
      id: 'job-1',
      websiteId: 'site-1',
      state: 'audit_running' as const,
      createdAt: '2026-09-25T20:00:00Z',
      updatedAt: '2026-09-25T20:00:00Z',
      progress: { pagesMeasured: 3, pagesTotal: 10, currentStep: 'measuring' as const },
    }
    await repository.saveAuditJob(principal, job)
    await expect(repository.getAuditJob(principal, 'job-1')).resolves.toEqual(job)
  })

  it('lists the jobs a user can still come back to, newest first', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    seedWebsites(storage, principal, [
      { id: 'site-1', name: 'One', url: 'https://one.test', createdAt: '2026-09-20T00:00:00Z' },
      { id: 'site-2', name: 'Two', url: 'https://two.test', createdAt: '2026-09-20T00:00:00Z' },
    ])
    const running = { id: 'job-running', websiteId: 'site-1', state: 'audit_running' as const, createdAt: '2026-09-25T20:00:00Z', updatedAt: '2026-09-25T20:00:00Z', progress: { pagesMeasured: 2, pagesTotal: 10, currentStep: 'measuring' as const } }
    const queued = { id: 'job-queued', websiteId: 'site-2', state: 'audit_queued' as const, createdAt: '2026-09-25T21:00:00Z', updatedAt: '2026-09-25T21:00:00Z' }
    await repository.saveAuditJob(principal, running)
    await repository.saveAuditJob(principal, queued)
    await repository.saveLatestAuditJobId(principal, 'site-1', 'job-running')
    await repository.saveLatestAuditJobId(principal, 'site-2', 'job-queued')

    const jobs = await repository.listActiveAuditJobs(principal)
    expect(jobs.map(job => job.id)).toEqual(['job-queued', 'job-running'])
    expect(jobs[0]).toMatchObject({ websiteId: 'site-2', state: 'audit_queued' })
  })

  it('keeps the latest failed job listed so a failed audit stays discoverable', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    seedWebsites(storage, principal, [{ id: 'site-1', name: 'One', url: 'https://one.test', createdAt: '2026-09-20T00:00:00Z' }])
    const failed = { id: 'job-failed', websiteId: 'site-1', state: 'audit_failed_retryable' as const, createdAt: '2026-09-25T20:00:00Z', updatedAt: '2026-09-25T20:00:00Z', error: { code: 'AUDIT_EXECUTION_FAILED', message: 'The audit could not be completed.', retryable: true } }
    await repository.saveAuditJob(principal, failed)
    await repository.saveLatestAuditJobId(principal, 'site-1', 'job-failed')

    const jobs = await repository.listActiveAuditJobs(principal)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ id: 'job-failed', state: 'audit_failed_retryable' })
  })

  it('does not list jobs whose audit completed, and never another tenant’s jobs', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    seedWebsites(storage, principal, [{ id: 'site-1', name: 'One', url: 'https://one.test', createdAt: '2026-09-20T00:00:00Z' }])
    const ready = { id: 'job-ready', websiteId: 'site-1', state: 'audit_ready' as const, createdAt: '2026-09-25T20:00:00Z', updatedAt: '2026-09-25T20:00:00Z', auditId: 'audit-1' }
    await repository.saveAuditJob(principal, ready)
    await repository.saveLatestAuditJobId(principal, 'site-1', 'job-ready')
    // Tenant 2 has its own website whose latest-job pointer names a job
    // stored under tenant 1's envelope: the tenant check in getAuditJob
    // must keep it out of tenant 2's listing.
    const otherPrincipal = { ...principal, tenantId: 'tenant-2' }
    seedWebsites(storage, otherPrincipal, [{ id: 'site-2', name: 'Two', url: 'https://two.test', createdAt: '2026-09-20T00:00:00Z' }])
    storage.values.set(tenantKey(otherPrincipal, 'audit-jobs', 'latest/site-2'), {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      tenantId: 'tenant-2',
      updatedAt: '2026-09-25T20:00:00Z',
      data: 'job-ready',
    })

    await expect(repository.listActiveAuditJobs(principal)).resolves.toEqual([])
    await expect(repository.listActiveAuditJobs(otherPrincipal)).resolves.toEqual([])
  })

  it('still lists completed audits while a later audit is running', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    let lifecycle = initialLifecycle()
    lifecycle = transitionLifecycle(lifecycle, 'start_onboarding')
    lifecycle = transitionLifecycle(lifecycle, 'request_verification')
    lifecycle = transitionLifecycle(lifecycle, 'complete_verification')
    lifecycle = transitionLifecycle(lifecycle, 'queue_audit')
    lifecycle = transitionLifecycle(lifecycle, 'start_audit')
    lifecycle = transitionLifecycle(lifecycle, 'complete_audit')
    await repository.saveLifecycle(principal, lifecycle)
    seedWebsites(storage, principal, [{ id: 'site-1', name: 'Example', url: 'https://example.com', createdAt: '2026-09-20T00:00:00Z' }])
    await repository.saveAudit(principal, {
      id: 'audit-1', websiteId: 'site-1', url: 'https://example.com', createdAt: '2026-09-20T00:00:00Z',
      durationMs: 100, scores: [], issues: [], actions: [],
    })
    // A second audit starts: the lifecycle is running again, but the
    // completed audit must not vanish from the listing while it runs.
    lifecycle = transitionLifecycle(lifecycle, 'queue_audit')
    lifecycle = transitionLifecycle(lifecycle, 'start_audit')
    await repository.saveLifecycle(principal, lifecycle)

    const audits = await repository.listAuditsForListing(principal)
    expect(audits.map(audit => audit.id)).toEqual(['audit-1'])
  })

  it('returns saved audits for a verified account regardless of the current audit state', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    let lifecycle = initialLifecycle()
    lifecycle = transitionLifecycle(lifecycle, 'start_onboarding')
    lifecycle = transitionLifecycle(lifecycle, 'request_verification')
    lifecycle = transitionLifecycle(lifecycle, 'complete_verification')
    await repository.saveLifecycle(principal, lifecycle)
    seedWebsites(storage, principal, [{ id: 'site-1', name: 'Example', url: 'https://example.com', createdAt: '2026-09-20T00:00:00Z' }])
    await repository.saveAudit(principal, {
      id: 'audit-1', websiteId: 'site-1', url: 'https://example.com', createdAt: '2026-09-20T00:00:00Z',
      durationMs: 100, scores: [], issues: [], actions: [],
    })
    // A verified account with no audit state yet still reads its saved audits.
    const before = await repository.listAudits(principal)
    expect(before.map(audit => audit.id)).toEqual(['audit-1'])
    // And a later audit running must not hide them either.
    lifecycle = transitionLifecycle(lifecycle, 'queue_audit')
    lifecycle = transitionLifecycle(lifecycle, 'start_audit')
    await repository.saveLifecycle(principal, lifecycle)
    const audits = await repository.listAudits(principal)
    expect(audits[0].id).toBe('audit-1')
    expect(audits[0].websiteId).toBe('site-1')
  })

  it('returns a saved audit after a later audit fails (regression: a failed run must not gate reads)', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    let lifecycle = initialLifecycle()
    lifecycle = transitionLifecycle(lifecycle, 'start_onboarding')
    lifecycle = transitionLifecycle(lifecycle, 'request_verification')
    lifecycle = transitionLifecycle(lifecycle, 'complete_verification')
    lifecycle = transitionLifecycle(lifecycle, 'queue_audit')
    lifecycle = transitionLifecycle(lifecycle, 'start_audit')
    lifecycle = transitionLifecycle(lifecycle, 'complete_audit')
    await repository.saveLifecycle(principal, lifecycle)
    seedWebsites(storage, principal, [{ id: 'site-1', name: 'Example', url: 'https://example.com', createdAt: '2026-09-20T00:00:00Z' }])
    await repository.saveAudit(principal, {
      id: 'audit-1', websiteId: 'site-1', url: 'https://example.com', createdAt: '2026-09-20T00:00:00Z',
      durationMs: 100, scores: [], issues: [], actions: [],
    })
    // A second audit starts and fails; the lifecycle is now at
    // audit_failed_retryable — the saved audit must still read.
    lifecycle = transitionLifecycle(lifecycle, 'queue_audit')
    lifecycle = transitionLifecycle(lifecycle, 'start_audit')
    lifecycle = transitionLifecycle(lifecycle, 'fail_audit_retryable')
    await repository.saveLifecycle(principal, lifecycle)
    const audit = await repository.getAudit(principal, 'audit-1')
    expect(audit?.id).toBe('audit-1')
    expect(audit?.websiteId).toBe('site-1')
    expect((await repository.listAudits(principal)).map(item => item.id)).toEqual(['audit-1'])
  })

  it('allows a verified account with no audit to list its workspace for onboarding', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    let lifecycle = initialLifecycle()
    lifecycle = transitionLifecycle(lifecycle, 'start_onboarding')
    lifecycle = transitionLifecycle(lifecycle, 'request_verification')
    lifecycle = transitionLifecycle(lifecycle, 'complete_verification')
    await repository.saveLifecycle(principal, lifecycle)
    seedWebsites(storage, principal, [{ id: 'site-1', name: 'Example', url: 'https://example.com', createdAt: '2026-09-20T00:00:00Z' }])

    await expect(repository.listAuditsForListing(principal)).resolves.toEqual([])
    expect(await repository.listWebsites(principal)).toHaveLength(1)
    await expect(repository.listAudits(principal)).resolves.toEqual([])
  })

  it('rejects audits linked to a website outside the authenticated tenant', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    seedWebsites(storage, { userId: 'user-1', tenantId: 'tenant-1' }, [{ id: 'site-1', name: 'Tenant 1', url: 'https://tenant1.test', createdAt: '2026-09-20T00:00:00Z' }])
    seedWebsites(storage, { userId: 'user-2', tenantId: 'tenant-2' }, [{ id: 'site-2', name: 'Tenant 2', url: 'https://tenant2.test', createdAt: '2026-09-20T00:00:00Z' }])

    await expect(repository.saveAudit({ userId: 'user-1', tenantId: 'tenant-1' }, {
      id: 'cross-tenant-audit', websiteId: 'site-2', url: 'https://tenant2.test', createdAt: '2026-09-20T00:00:00Z',
      durationMs: 100, scores: [], issues: [], actions: [],
    })).rejects.toThrow('WEBSITE_ACCESS_DENIED')

    await expect(repository.listAuditsForWebsite({ userId: 'user-1', tenantId: 'tenant-1' }, 'site-2')).resolves.toEqual([])
  })

  it('denies pending accounts even when released audit data exists', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    let lifecycle = initialLifecycle()
    lifecycle = transitionLifecycle(lifecycle, 'start_onboarding')
    lifecycle = transitionLifecycle(lifecycle, 'request_verification')
    await repository.saveLifecycle(principal, lifecycle)
    expect(await repository.getLifecycle(principal)).toMatchObject({ account: 'account_pending_verification' })
    await expect(repository.listAudits(principal)).rejects.toThrow('LIFECYCLE_ACCOUNT_NOT_VERIFIED')
  })

  it('lists websites from the SQL source when one is provided, ignoring the never-written envelope', async () => {
    // The tenant_state websites envelope is never written in production, so
    // listing from it returned [] for every server account and the audit
    // check could never pass. With a SQL source, the onboarding website is
    // listable and auditable.
    const storage = adapter()
    const sqlWebsites = [{
      id: 'site-1', name: 'Example', url: 'https://example.com', createdAt: '2026-09-20T00:00:00Z',
    }]
    const repository = new TenantRepository(storage, {
      async listWebsites() { return sqlWebsites },
    })
    expect(await repository.listWebsites(principal)).toEqual(sqlWebsites)
    expect(storage.values.has(tenantKey(principal, 'websites'))).toBe(false)
  })

  it('checks audit saves against the SQL source when one is provided', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage, {
      async listWebsites() {
        return [{ id: 'site-1', name: 'Example', url: 'https://example.com', createdAt: '2026-09-20T00:00:00Z' }]
      },
    })
    await expect(repository.saveAudit(principal, {
      id: 'audit-1', websiteId: 'site-1', url: 'https://example.com', createdAt: '2026-09-20T00:00:00Z',
      durationMs: 100, scores: [], issues: [], actions: [],
    })).resolves.toBeUndefined()
    await expect(repository.saveAudit(principal, {
      id: 'audit-2', websiteId: 'site-unknown', url: 'https://unknown.test', createdAt: '2026-09-20T00:00:00Z',
      durationMs: 100, scores: [], issues: [], actions: [],
    })).rejects.toThrow('WEBSITE_ACCESS_DENIED')
  })
})
