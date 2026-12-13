import { STORAGE_SCHEMA_VERSION, type ServerStorageAdapter } from './persistence'
import { FREE_TIER_LIMITS, nextMonthResetLabel } from './audit-usage'
import { publicContent } from '../pages/public-content.mjs'

/**
 * Plans and entitlements (M5, Adrian 2026-12-09).
 *
 * Current product spec (Adrian, 2026-12-13): free self-serve audit on one
 * site, up to three pages per run, without a monthly quota. The paid pilot
 * is a one-time £200 service; ongoing service is £500/month for up to three
 * sites. Public offer copy lives in public-content.mjs.
 *
 * The hands-on work is delivered by a human agent — this module carries the plan and its entitlement
 * flags only, never a delivery workflow.
 *
 * Free audits have no monthly cap and allow up to three hosted pages per
 * run. All entitlements are centralized here; audit-start and websites-add
 * read their caps from planLimitsFor().
 *
 * The workspace's plan lives in the same durable tenant store as M6's
 * usage records (no new SQL migration, no new secrets): one record per
 * tenant at `tenant/<tenantId>/billing`. It is written only by the Stripe
 * webhook (billing-webhook.mts); nothing client-side ever writes it.
 */

export type PlanId = 'free' | 'improve' | 'partner'

export interface PlanLimits {
  auditsPerMonth: number | null
  maxWebsitesPerWorkspace: number
  maxPagesPerAudit: number
}

export const PLAN_LIMITS: Record<PlanId, PlanLimits> = {
  free: { ...FREE_TIER_LIMITS },
  improve: { ...FREE_TIER_LIMITS },
  partner: { ...FREE_TIER_LIMITS, maxWebsitesPerWorkspace: 3 },
}

export function isPlanId(value: unknown): value is PlanId {
  return value === 'free' || value === 'improve' || value === 'partner'
}

export function planLimitsFor(plan: PlanId): PlanLimits {
  return PLAN_LIMITS[plan] ?? PLAN_LIMITS.free
}

export interface PlanDetails {
  id: PlanId
  name: string
  priceUsdMonthly: number
  priceGbp: number
  billingLabel: string
  tagline: string
  inclusions: string[]
}

/**
 * The single source for plan names, prices and inclusions is
 * public-content.mjs, shared with the static shell generator so the
 * pre-rendered pricing page cannot drift from the app (S5). The Plans
 * page, the account page and the checkout function all read PLANS from
 * here, so the price a visitor sees is the price checkout charges.
 */
export const PLANS: PlanDetails[] = publicContent.plans as PlanDetails[]

export function planDetailsFor(plan: PlanId): PlanDetails {
  return PLANS.find(details => details.id === plan) ?? PLANS[0]
}

export type SubscriptionStatus =
  | 'active'
  | 'trialing'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'incomplete'
  | 'incomplete_expired'
  | 'paused'

export interface BillingRecord {
  plan: PlanId
  stripeCustomerId?: string
  stripeSubscriptionId?: string
  status?: SubscriptionStatus
  /** ISO timestamp for the end of the current billing period, when known. */
  currentPeriodEnd?: string
  /** True once the subscription is set to end at the current period end. */
  cancelAtPeriodEnd?: boolean
  /** Last Stripe event applied, for ordering/idempotency (Paladin F8). */
  lastStripeEventId?: string
  lastStripeEventCreated?: number
  updatedAt: string
}

export function billingKey(tenantId: string): string {
  return `tenant/${tenantId}/billing`
}

export function freeBillingRecord(now = new Date()): BillingRecord {
  return { plan: 'free', updatedAt: now.toISOString() }
}

/**
 * The workspace's plan. Absent, malformed or unrecognised records mean
 * free — a workspace that has never paid, or whose billing record predates
 * this module, is a free workspace, never an error.
 */
export async function getWorkspacePlan(
  adapter: ServerStorageAdapter,
  tenantId: string,
  now = new Date(),
): Promise<BillingRecord> {
  if (!tenantId) return freeBillingRecord(now)
  const envelope = await adapter.read<BillingRecord>(billingKey(tenantId))
  const data = envelope?.tenantId === tenantId ? envelope.data : undefined
  if (!data || !isPlanId(data.plan)) return freeBillingRecord(now)
  return data
}

export async function setWorkspacePlan(
  adapter: ServerStorageAdapter,
  tenantId: string,
  record: BillingRecord,
): Promise<void> {
  // The record is written as given — its updatedAt is the envelope's
  // updatedAt too, so callers set it when they build the record (the
  // webhook stamps it from the event time). Nothing here overwrites it.
  await adapter.write(billingKey(tenantId), {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId,
    updatedAt: record.updatedAt,
    data: record,
  })
}

/**
 * Plan-aware versions of the M6 limit messages (audit-usage.ts). For the
 * free plan these are byte-identical to monthlyLimitMessage() and
 * websiteLimitMessage() — the M6 tests assert those exact strings — with
 * the plan's own numbers substituted for a paying workspace.
 */
export function monthlyLimitMessageFor(limits: PlanLimits, now = new Date()): string {
  if (limits.auditsPerMonth === null) return 'There is no monthly audit limit.'
  return `You've used all ${limits.auditsPerMonth} audits for this month. Your allowance renews on ${nextMonthResetLabel(now)}.`
}

export function websiteLimitMessageFor(limits: PlanLimits): string {
  const cap = limits.maxWebsitesPerWorkspace
  const word = cap === 1 ? 'website' : 'websites'
  return `You can add up to ${cap} ${word} per workspace. This workspace already has ${cap} ${word}.`
}
