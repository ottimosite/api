import { describe, expect, it } from 'vitest'
import { DurableServerStorageAdapter, type DurableObjectStore } from './durable-storage'
import { STORAGE_SCHEMA_VERSION, type ServerStorageAdapter } from './persistence'
import {
  AUDITS_PER_MONTH,
  FREE_TIER_LIMITS,
  MAX_PAGES_PER_AUDIT,
  MAX_WEBSITES_PER_WORKSPACE,
  getMonthlyAuditCount,
  monthlyLimitMessage,
  monthKey,
  nextMonthResetLabel,
  recordAuditAttempt,
  secondsUntilNextMonth,
  usageKey,
  websiteLimitMessage,
} from './audit-usage'

class MemoryStore implements DurableObjectStore {
  private readonly values = new Map<string, unknown>()

  async get<T>(key: string): Promise<T | null> {
    return (this.values.get(key) as T | undefined) ?? null
  }

  async set<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value)
  }
}

function testAdapter(): { adapter: ServerStorageAdapter; store: MemoryStore } {
  const store = new MemoryStore()
  return { adapter: new DurableServerStorageAdapter(store), store }
}

const DECEMBER = new Date('2026-12-09T11:00:00.000Z')
const NOVEMBER = new Date('2026-11-20T11:00:00.000Z')

describe('audit usage (M6 caps)', () => {
  it('agrees the caps Adrian set: 10 audits a month, 1 website (free tier)', () => {
    // The caps live in one definition (FREE_TIER_LIMITS) so M5 can raise
    // them per plan later; enforcement reads these derived constants.
    expect(FREE_TIER_LIMITS).toEqual({
      auditsPerMonth: 10,
      maxWebsitesPerWorkspace: 1,
      maxPagesPerAudit: 10,
    })
    expect(AUDITS_PER_MONTH).toBe(FREE_TIER_LIMITS.auditsPerMonth)
    expect(MAX_WEBSITES_PER_WORKSPACE).toBe(FREE_TIER_LIMITS.maxWebsitesPerWorkspace)
    expect(MAX_PAGES_PER_AUDIT).toBe(FREE_TIER_LIMITS.maxPagesPerAudit)
  })

  it('counts zero audits for a fresh tenant and month', async () => {
    const { adapter } = testAdapter()

    await expect(getMonthlyAuditCount(adapter, 'tenant-a', DECEMBER)).resolves.toBe(0)
    await expect(getMonthlyAuditCount(adapter, '', DECEMBER)).resolves.toBe(0)
  })

  it('counts an audit attempt once', async () => {
    const { adapter } = testAdapter()

    const recorded = await recordAuditAttempt(adapter, 'tenant-a', 'audit-1', DECEMBER)
    expect(recorded).toEqual({ counted: true, count: 1 })
    await expect(getMonthlyAuditCount(adapter, 'tenant-a', DECEMBER)).resolves.toBe(1)
  })

  it('counts failed and partial attempts too (Paladin F6: worker time was burned)', async () => {
    const { adapter } = testAdapter()

    // There is no outcome parameter any more: queueing the attempt is
    // what counts, however the run ends.
    const recorded = await recordAuditAttempt(adapter, 'tenant-a', 'job-failed', DECEMBER)
    expect(recorded).toEqual({ counted: true, count: 1 })
    await expect(getMonthlyAuditCount(adapter, 'tenant-a', DECEMBER)).resolves.toBe(1)
  })

  it('recording the same audit twice counts it once (retried worker invocations never double-count)', async () => {
    const { adapter } = testAdapter()

    await recordAuditAttempt(adapter, 'tenant-a', 'audit-1', DECEMBER)
    const again = await recordAuditAttempt(adapter, 'tenant-a', 'audit-1', DECEMBER)
    expect(again).toEqual({ counted: false, count: 1 })
    await expect(getMonthlyAuditCount(adapter, 'tenant-a', DECEMBER)).resolves.toBe(1)
  })

  it('counts per calendar month: last month’s audits do not count this month', async () => {
    const { adapter } = testAdapter()

    await recordAuditAttempt(adapter, 'tenant-a', 'audit-1', NOVEMBER)
    await recordAuditAttempt(adapter, 'tenant-a', 'audit-2', NOVEMBER)
    await expect(getMonthlyAuditCount(adapter, 'tenant-a', NOVEMBER)).resolves.toBe(2)
    await expect(getMonthlyAuditCount(adapter, 'tenant-a', DECEMBER)).resolves.toBe(0)

    // An audit that started in November counts against November even
    // when it is recorded in December (month boundary straddle).
    await recordAuditAttempt(adapter, 'tenant-a', 'audit-3', new Date('2026-11-30T23:59:00.000Z'), DECEMBER)
    await expect(getMonthlyAuditCount(adapter, 'tenant-a', NOVEMBER)).resolves.toBe(3)
    await expect(getMonthlyAuditCount(adapter, 'tenant-a', DECEMBER)).resolves.toBe(0)
  })

  it('counts per tenant: another workspace’s audits do not count', async () => {
    const { adapter } = testAdapter()

    await recordAuditAttempt(adapter, 'tenant-a', 'audit-1', DECEMBER)
    await expect(getMonthlyAuditCount(adapter, 'tenant-b', DECEMBER)).resolves.toBe(0)
    await expect(getMonthlyAuditCount(adapter, 'tenant-a', DECEMBER)).resolves.toBe(1)
  })

  it('rejects recording without a tenant or audit id', async () => {
    const { adapter } = testAdapter()

    await expect(recordAuditAttempt(adapter, '', 'audit-1', DECEMBER)).rejects.toThrow('INVALID_USAGE')
    await expect(recordAuditAttempt(adapter, 'tenant-a', '', DECEMBER)).rejects.toThrow('INVALID_USAGE')
  })

  it('builds month-scoped usage keys', () => {
    expect(monthKey(new Date('2026-12-09T11:00:00.000Z'))).toBe('2026-12')
    expect(monthKey(new Date('2026-01-05T00:00:00.000Z'))).toBe('2026-01')
    expect(usageKey('tenant-a', '2026-12')).toBe('tenant/tenant-a/usage/2026-12')
  })

  it('names the renewal date in the monthly-limit message', () => {
    expect(monthlyLimitMessage(new Date('2026-12-09T11:00:00.000Z'))).toBe(
      "You've used all 10 audits for this month. Your allowance renews on 1 January.",
    )
    expect(nextMonthResetLabel(new Date('2026-12-31T23:00:00.000Z'))).toBe('1 January')
    expect(secondsUntilNextMonth(new Date('2026-12-09T11:00:00.000Z'))).toBeGreaterThan(0)
    expect(secondsUntilNextMonth(new Date('2026-12-31T23:59:00.000Z'))).toBeLessThanOrEqual(60)
  })

  it('names the website cap in the website-limit message', () => {
    expect(websiteLimitMessage()).toBe(
      'You can add up to 1 website per workspace. This workspace already has 1 website.',
    )
  })

  it('writes the usage record through the real adapter (key shape must pass validation)', async () => {
    const { adapter, store } = testAdapter()

    await recordAuditAttempt(adapter, 'tenant-a', 'audit-1', DECEMBER)

    const envelope = await store.get(usageKey('tenant-a', '2026-12')) as {
      schemaVersion: number
      tenantId: string
      data: { month: string; auditIds: string[] }
    } | null
    expect(envelope?.schemaVersion).toBe(STORAGE_SCHEMA_VERSION)
    expect(envelope?.tenantId).toBe('tenant-a')
    expect(envelope?.data).toEqual({ month: '2026-12', auditIds: ['audit-1'] })
  })
})
