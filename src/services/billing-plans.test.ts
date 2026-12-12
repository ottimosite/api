import { describe, expect, it } from 'vitest'
import { DurableServerStorageAdapter, type DurableObjectStore } from './durable-storage'
import {
  PLANS,
  PLAN_LIMITS,
  billingKey,
  freeBillingRecord,
  getWorkspacePlan,
  monthlyLimitMessageFor,
  planDetailsFor,
  planLimitsFor,
  setWorkspacePlan,
  websiteLimitMessageFor,
  type BillingRecord,
} from './billing-plans'
import { STORAGE_SCHEMA_VERSION, type ServerStorageAdapter } from './persistence'

function memoryAdapter(): { adapter: ServerStorageAdapter; values: Map<string, unknown> } {
  const values = new Map<string, unknown>()
  const store: DurableObjectStore = {
    async get<T>(key: string): Promise<T | null> {
      return (values.get(key) as T | undefined) ?? null
    },
    async set<T>(key: string, value: T): Promise<void> {
      values.set(key, value)
    },
  }
  return { adapter: new DurableServerStorageAdapter(store), values }
}

describe('billing plans (M5)', () => {
  it('keeps the free tier at the M6 numbers', () => {
    expect(PLAN_LIMITS.free).toEqual({ auditsPerMonth: 10, maxWebsitesPerWorkspace: 1, maxPagesPerAudit: 10 })
    expect(planLimitsFor('free')).toEqual(PLAN_LIMITS.free)
  })

  it('gives paid tiers the same audit and page caps as free, by design', () => {
    // The differentiator is the expert hands-on work, not the quota
    // (Adrian, 2026-12-09). These two numbers are the adjustable knob.
    expect(PLAN_LIMITS.improve.auditsPerMonth).toBe(10)
    expect(PLAN_LIMITS.improve.maxPagesPerAudit).toBe(10)
    expect(PLAN_LIMITS.partner.auditsPerMonth).toBe(10)
    expect(PLAN_LIMITS.partner.maxPagesPerAudit).toBe(10)
  })

  it('gives Improve one website and Partner three', () => {
    expect(PLAN_LIMITS.improve.maxWebsitesPerWorkspace).toBe(1)
    expect(PLAN_LIMITS.partner.maxWebsitesPerWorkspace).toBe(3)
  })

  it('prices Improve at $199 and Partner at $299 a month in USD', () => {
    expect(planDetailsFor('improve').priceUsdMonthly).toBe(199)
    expect(planDetailsFor('partner').priceUsdMonthly).toBe(299)
    expect(planDetailsFor('free').priceUsdMonthly).toBe(0)
    expect(PLANS.map(plan => plan.name)).toEqual(['Explore', 'Improve', 'Partner'])
  })

  it('keeps the free-tier limit messages byte-identical to the M6 messages', () => {
    expect(monthlyLimitMessageFor(PLAN_LIMITS.free, new Date('2026-12-09T10:00:00Z'))).toBe(
      "You've used all 10 audits for this month. Your allowance renews on 1 January.",
    )
    expect(websiteLimitMessageFor(PLAN_LIMITS.free)).toBe(
      'You can add up to 1 website per workspace. This workspace already has 1 website.',
    )
  })

  it('uses the plan’s own numbers in the limit messages for a paying workspace', () => {
    expect(websiteLimitMessageFor(PLAN_LIMITS.partner)).toBe(
      'You can add up to 3 websites per workspace. This workspace already has 3 websites.',
    )
  })

  it('defaults an unknown workspace to the free plan', async () => {
    const { adapter } = memoryAdapter()
    const now = new Date('2026-12-09T14:00:00.000Z')
    await expect(getWorkspacePlan(adapter, 'workspace-1', now)).resolves.toEqual(freeBillingRecord(now))
  })

  it('round-trips a paid billing record through the durable store', async () => {
    const { adapter } = memoryAdapter()
    const record: BillingRecord = {
      plan: 'partner',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      status: 'active',
      currentPeriodEnd: '2027-01-09T00:00:00.000Z',
      cancelAtPeriodEnd: false,
      updatedAt: '2026-12-09T14:00:00.000Z',
    }
    await setWorkspacePlan(adapter, 'workspace-1', record)
    await expect(getWorkspacePlan(adapter, 'workspace-1')).resolves.toEqual(record)
    // The key shape must pass the adapter's own validation (PR #334 lesson).
    expect(billingKey('workspace-1')).toBe('tenant/workspace-1/billing')
  })

  it('treats a record with an unrecognised plan as free', async () => {
    const { adapter, values } = memoryAdapter()
    const now = new Date('2026-12-09T14:00:00.000Z')
    values.set(billingKey('workspace-1'), {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      tenantId: 'workspace-1',
      updatedAt: '2026-12-09T14:00:00.000Z',
      data: { plan: 'enterprise', updatedAt: '2026-12-09T14:00:00.000Z' },
    })
    await expect(getWorkspacePlan(adapter, 'workspace-1', now)).resolves.toEqual(freeBillingRecord(now))
  })

  it('treats another tenant’s billing record as free', async () => {
    const { adapter, values } = memoryAdapter()
    const now = new Date('2026-12-09T14:00:00.000Z')
    values.set(billingKey('workspace-1'), {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      tenantId: 'workspace-2',
      updatedAt: '2026-12-09T14:00:00.000Z',
      data: { plan: 'partner', updatedAt: '2026-12-09T14:00:00.000Z' },
    })
    await expect(getWorkspacePlan(adapter, 'workspace-1', now)).resolves.toEqual(freeBillingRecord(now))
  })
})
