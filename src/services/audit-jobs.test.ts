import { describe, expect, it } from 'vitest'
import { initialLifecycle, transitionLifecycle } from './account-lifecycle'
import { queueAuditJob, normaliseAuditCategories, auditJobError, describeAuditError, findActiveAuditJob, recoverStaleAuditJob, isStaleAuditJob, STALE_AUDIT_JOB_MS, resolveStaleAuditJob, isTerminallyStaleAuditJob, TERMINAL_STALE_AUDIT_JOB_MS } from './audit-jobs'
import type { ServerStorageAdapter } from './persistence'
import { TenantRepository, tenantKey, STORAGE_SCHEMA_VERSION } from './persistence'

const principal = { userId: 'user-1', tenantId: 'tenant-1' }

async function seedVerifiedLifecycle(repository: TenantRepository): Promise<void> {
  let lifecycle = initialLifecycle('2026-09-25T20:00:00Z')
  lifecycle = transitionLifecycle(lifecycle, 'start_onboarding')
  lifecycle = transitionLifecycle(lifecycle, 'request_verification')
  lifecycle = transitionLifecycle(lifecycle, 'complete_verification')
  await repository.saveLifecycle(principal, lifecycle)
}

function adapter(): ServerStorageAdapter & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>()
  return {
    values,
    async read<T>(key: string) { return values.get(key) as { schemaVersion: 1; tenantId: string; updatedAt: string; data: T } | undefined },
    async write<T>(key: string, value: { schemaVersion: 1; tenantId: string; updatedAt: string; data: T }) { values.set(key, value) },
  }
}

describe('audit jobs', () => {
  it('queues an audit only for a verified account', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    let lifecycle = initialLifecycle('2026-09-25T20:00:00Z')
    lifecycle = transitionLifecycle(lifecycle, 'start_onboarding')
    lifecycle = transitionLifecycle(lifecycle, 'request_verification')
    lifecycle = transitionLifecycle(lifecycle, 'complete_verification')
    await repository.saveLifecycle({ userId: 'user-1', tenantId: 'tenant-1' }, lifecycle)

    const result = await queueAuditJob(repository, { userId: 'user-1', tenantId: 'tenant-1' }, 'site-1', ['seo'], '2026-09-25T20:01:00Z')
    expect(result.lifecycle.audit).toBe('audit_queued')
    expect(result.job.state).toBe('audit_queued')
    expect(result.job.websiteId).toBe('site-1')
    expect(storage.values.has(tenantKey({ userId: 'user-1', tenantId: 'tenant-1' }, 'audit-jobs', result.job.id))).toBe(true)
  })

  it('normalises invalid or empty category selections to the supported audit set', () => {
    expect(normaliseAuditCategories([])).toEqual(['performance', 'accessibility', 'seo', 'technical', 'ai'])
    expect(normaliseAuditCategories(['seo', 'unknown'])).toEqual(['seo'])
    expect(normaliseAuditCategories('seo')).toEqual(['performance', 'accessibility', 'seo', 'technical', 'ai'])
  })

  it('records retryable execution failures without exposing secrets', () => {
    expect(auditJobError(new Error('crawl failed'), '2026-09-25T20:02:00Z')).toEqual({
      state: 'audit_failed_retryable',
      updatedAt: '2026-09-25T20:02:00Z',
      error: { code: 'AUDIT_EXECUTION_FAILED', message: 'crawl failed', retryable: true },
    })
  })

  it('records the latest job per website so a resubmit can find the active job', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    await seedVerifiedLifecycle(repository)

    const result = await queueAuditJob(repository, principal, 'site-1', ['seo'], '2026-09-25T20:01:00Z')
    expect(await repository.getLatestAuditJobId(principal, 'site-1')).toBe(result.job.id)
    expect(await findActiveAuditJob(repository, principal, 'site-1')).toMatchObject({ id: result.job.id, state: 'audit_queued' })
    expect(await findActiveAuditJob(repository, principal, 'site-2')).toBeUndefined()
  })

  it('queues a fresh audit from a failed lifecycle via the retry transition', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    await seedVerifiedLifecycle(repository)

    const first = await queueAuditJob(repository, principal, 'site-1', ['seo'], '2026-09-25T20:01:00Z')
    await recoverStaleAuditJob(repository, principal, first.job, '2026-09-25T20:12:00Z')

    const second = await queueAuditJob(repository, principal, 'site-1', ['seo'], '2026-09-25T20:12:01Z')
    expect(second.job.id).not.toBe(first.job.id)
    expect(second.job.state).toBe('audit_queued')
    expect(second.lifecycle.audit).toBe('audit_queued')
    expect(await findActiveAuditJob(repository, principal, 'site-1')).toMatchObject({ id: second.job.id })
  })

  it('treats a job as stale only after the threshold, and recovers it as failed', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    await seedVerifiedLifecycle(repository)

    const { job } = await queueAuditJob(repository, principal, 'site-1', ['seo'], '2026-09-25T20:01:00Z')
    expect(isStaleAuditJob(job, new Date('2026-09-25T20:10:59Z'))).toBe(false)
    expect(isStaleAuditJob(job, new Date('2026-09-25T20:11:01Z'))).toBe(true)
    expect(STALE_AUDIT_JOB_MS).toBe(10 * 60 * 1000)

    const recovered = await recoverStaleAuditJob(repository, principal, job, '2026-09-25T20:12:00Z')
    expect(recovered.audit).toBe('audit_failed_retryable')
    const stored = await repository.getAuditJob(principal, job.id)
    expect(stored).toMatchObject({ state: 'audit_failed_retryable', error: { code: 'AUDIT_STALE_JOB', retryable: true } })
    expect(await findActiveAuditJob(repository, principal, 'site-1')).toBeUndefined()
  })

  it('does not treat a finished job as active', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    await seedVerifiedLifecycle(repository)

    const { job } = await queueAuditJob(repository, principal, 'site-1', ['seo'], '2026-09-25T20:01:00Z')
    await repository.saveAuditJob(principal, { ...job, state: 'audit_ready', updatedAt: '2026-09-25T20:02:00Z', auditId: job.id })
    expect(await findActiveAuditJob(repository, principal, 'site-1')).toBeUndefined()
  })
})

describe('describeAuditError', () => {
  // Pure string logic, run in Node against the exact messages the engine
  // produces — no page, no browser, no fake needed.
  const browserClosed = 'The browser closed while loading this site. It may be too heavy to render here — try again, or try a lighter page.'

  it('maps the Gymshark goto crash to plain language', () => {
    expect(describeAuditError(
      'page.goto: Target page, context or browser has been closed\nCall log:\n  - navigating to "https://www.gymshark.com/", waiting until "domcontentloaded"',
    )).toBe(browserClosed)
  })

  it('maps the page-content browser death the same way', () => {
    expect(describeAuditError('page.content: Target page, context or browser has been closed')).toBe(browserClosed)
    expect(describeAuditError('The browser closed while loading the page.')).toBe(browserClosed)
    expect(describeAuditError('page.goto: Target page, context or browser has been closed: Error: ERR_INSUFFICIENT_RESOURCES')).toBe(browserClosed)
  })

  it('maps timeouts and unreachable sites', () => {
    expect(describeAuditError('page.goto: Timeout 30000ms exceeded.')).toBe('The site took too long to load. Try again in a few minutes.')
    expect(describeAuditError('net::ERR_NAME_NOT_RESOLVED at https://example.com/')).toBe('We could not reach this website. Check the address and that the site is online.')
    expect(describeAuditError('The audit target hostname could not be resolved.')).toBe('We could not reach this website. Check the address and that the site is online.')
  })

  it('maps an oversized page', () => {
    expect(describeAuditError('The target HTML exceeds the collection limit.')).toBe('The page is too large for an audit. Try a smaller page.')
  })

  it('passes already-plain and unknown messages through unchanged', () => {
    expect(describeAuditError('Internal audit targets are not permitted.')).toBe('Internal audit targets are not permitted.')
    expect(describeAuditError('The audit did not progress for 10 minutes, so it was marked as failed.')).toBe('The audit did not progress for 10 minutes, so it was marked as failed.')
    expect(describeAuditError('Something entirely new went wrong.')).toBe('Something entirely new went wrong.')
  })

  it('falls back to a default for a missing message', () => {
    expect(describeAuditError(undefined)).toBe('The audit could not be completed.')
    expect(describeAuditError('')).toBe('The audit could not be completed.')
  })
})

describe('stale-run terminal state (Batch F)', () => {
  it('resolves a job with no progress for over an hour to failed and persists it', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    await seedVerifiedLifecycle(repository)
    const { job } = await queueAuditJob(repository, principal, 'site-1', ['seo'], '2026-09-25T20:01:00Z')
    const running = { ...job, state: 'audit_running' as const, updatedAt: '2026-09-25T20:05:00Z' }
    await repository.saveAuditJob(principal, running)

    expect(TERMINAL_STALE_AUDIT_JOB_MS).toBe(60 * 60 * 1000)
    expect(isTerminallyStaleAuditJob(running, new Date('2026-09-25T21:05:01Z'))).toBe(true)

    const resolved = await resolveStaleAuditJob(repository, principal, running, new Date('2026-09-25T22:30:00Z'))
    expect(resolved.state).toBe('audit_failed_retryable')
    expect(resolved.error?.message).toBe('This audit stopped making progress, so it was marked as failed. You can run it again.')
    const stored = await repository.getAuditJob(principal, job.id)
    expect(stored).toMatchObject({ state: 'audit_failed_retryable', error: { code: 'AUDIT_STALE_JOB', retryable: true } })
    expect((await repository.getLifecycle(principal))?.audit).toBe('audit_failed_retryable')
  })

  it('leaves a job inside the hour untouched, even past the 10-minute start threshold', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    await seedVerifiedLifecycle(repository)
    const { job } = await queueAuditJob(repository, principal, 'site-1', ['seo'], '2026-09-25T20:01:00Z')
    const running = { ...job, state: 'audit_running' as const, updatedAt: '2026-09-25T20:05:00Z' }
    await repository.saveAuditJob(principal, running)

    // 30 minutes without progress: stale for audit-start recovery, but
    // not terminal on a read.
    const resolved = await resolveStaleAuditJob(repository, principal, running, new Date('2026-09-25T20:35:00Z'))
    expect(resolved).toEqual(running)
    expect(await repository.getAuditJob(principal, job.id)).toEqual(running)
  })

  it('never resolves a finished job, however old', async () => {
    const storage = adapter()
    const repository = new TenantRepository(storage)
    await seedVerifiedLifecycle(repository)
    const { job } = await queueAuditJob(repository, principal, 'site-1', ['seo'], '2026-09-25T20:01:00Z')
    const ready = { ...job, state: 'audit_ready' as const, updatedAt: '2026-09-25T20:05:00Z', auditId: job.id }
    await repository.saveAuditJob(principal, ready)

    const resolved = await resolveStaleAuditJob(repository, principal, ready, new Date('2026-09-27T20:05:00Z'))
    expect(resolved).toEqual(ready)
  })
})
