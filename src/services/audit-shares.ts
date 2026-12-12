import { STORAGE_SCHEMA_VERSION, type ServerStorageAdapter, type PersistedEnvelope } from './persistence'
import type { Audit } from '@ottimo/contracts'

/**
 * Shareable audit reports (S12, issue #372): stored random token, one
 * active link per audit, 30-day expiry, revocable. No new secrets — the
 * token is a bearer credential minted with crypto.randomUUID() and stored
 * server-side, so revocation is a real write.
 *
 * Two records per share, because the store has no key listing and no
 * delete:
 * - `shares/<token>` — the public lookup: token → owner + audit. The
 *   envelope's tenantId is the ownership proof.
 * - `tenant/<tenantId>/audit-shares/<auditId>` — the owner-side pointer:
 *   audit → current token, so the owner can see status, copy the link
 *   and revoke. Revocation writes a `revokedAt` flag onto both records.
 *
 * The service uses the storage adapter directly (no principal on the
 * public path), as SupabaseWorkspaceRepository does. Ownership for the
 * owner flow is verified by the caller through the tenant-scoped
 * TenantRepository before calling create/revoke.
 */

export const SHARE_TTL_MS = 30 * 24 * 60 * 60 * 1000

export interface AuditShareRecord {
  tenantId: string
  auditId: string
  createdAt: string
  expiresAt: string
  revokedAt?: string
}

export interface AuditSharePointer {
  token: string
  createdAt: string
  expiresAt: string
  revokedAt?: string
}

export interface ResolvedShare {
  tenantId: string
  auditId: string
}

export function shareKey(token: string): string {
  return `shares/${token}`
}

export function auditSharePointerKey(tenantId: string, auditId: string): string {
  return `tenant/${tenantId}/audit-shares/${auditId}`
}

/**
 * The tenant's saved-audit envelope key, for the service-role read on the
 * public path. This mirrors tenantKey(principal, 'audits') in persistence,
 * which needs a principal; no principal exists on the public path, so the
 * key is built from the tenant id the share record itself carries, and
 * the envelope's tenantId is checked against it before anything is
 * returned. Deliberately not TenantRepository.getAudit: that gate throws
 * AUDIT_NOT_RELEASED while another audit is queued (issue #344), which
 * would break every outstanding share link mid-flight.
 */
export function tenantAuditsKey(tenantId: string): string {
  return `tenant/${tenantId}/audits`
}

function isExpired(record: { expiresAt: string }, now: Date): boolean {
  const expires = Date.parse(record.expiresAt)
  return !Number.isFinite(expires) || expires <= now.getTime()
}

function writeEnvelope<T>(adapter: ServerStorageAdapter, key: string, tenantId: string, data: T, now: Date): Promise<void> {
  return adapter.write(key, {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    tenantId,
    updatedAt: now.toISOString(),
    data,
  })
}

async function readShareRecord(
  adapter: ServerStorageAdapter,
  token: string,
): Promise<PersistedEnvelope<AuditShareRecord> | undefined> {
  return adapter.read<AuditShareRecord>(shareKey(token))
}

async function readPointer(
  adapter: ServerStorageAdapter,
  tenantId: string,
  auditId: string,
): Promise<PersistedEnvelope<AuditSharePointer> | undefined> {
  return adapter.read<AuditSharePointer>(auditSharePointerKey(tenantId, auditId))
}

/**
 * Mint a share link for an audit. Revokes any previous link for the same
 * audit first, so at most one link per audit is live. Returns the token
 * and its expiry; the caller builds the public URL from the token.
 */
export async function createShare(
  adapter: ServerStorageAdapter,
  tenantId: string,
  auditId: string,
  now = new Date(),
): Promise<{ token: string; expiresAt: string }> {
  if (!tenantId || !auditId) throw new Error('INVALID_SHARE')
  await revokeShare(adapter, tenantId, auditId, now)

  const token = crypto.randomUUID()
  const createdAt = now.toISOString()
  const expiresAt = new Date(now.getTime() + SHARE_TTL_MS).toISOString()
  const record: AuditShareRecord = { tenantId, auditId, createdAt, expiresAt }
  const pointer: AuditSharePointer = { token, createdAt, expiresAt }
  await writeEnvelope(adapter, shareKey(token), tenantId, record, now)
  await writeEnvelope(adapter, auditSharePointerKey(tenantId, auditId), tenantId, pointer, now)
  return { token, expiresAt }
}

/**
 * Resolve a token to its audit. Returns undefined for unknown, expired
 * and revoked tokens alike — the caller must never distinguish why a
 * token failed, so there is no oracle for guessing tokens. A token whose
 * shape cannot be a key (empty, or containing a path separator) resolves
 * to nothing without touching the store.
 */
export async function resolveShare(
  adapter: ServerStorageAdapter,
  token: string,
  now = new Date(),
): Promise<ResolvedShare | undefined> {
  if (!token || token.includes('/')) return undefined
  const envelope = await readShareRecord(adapter, token)
  if (!envelope) return undefined
  const record = envelope.data
  if (!record || envelope.tenantId !== record.tenantId || !record.auditId) return undefined
  if (record.revokedAt) return undefined
  if (isExpired(record, now)) return undefined
  return { tenantId: record.tenantId, auditId: record.auditId }
}

/**
 * Revoke the current share link for an audit, if one exists. Marks both
 * records revoked, so the link stops resolving on the next read. Returns
 * true when a live share was revoked, false when there was nothing to
 * revoke.
 */
export async function revokeShare(
  adapter: ServerStorageAdapter,
  tenantId: string,
  auditId: string,
  now = new Date(),
): Promise<boolean> {
  if (!tenantId || !auditId) return false
  const pointer = await readPointer(adapter, tenantId, auditId)
  if (!pointer || pointer.data.revokedAt) return false
  const revokedAt = now.toISOString()
  const revokedPointer: AuditSharePointer = { ...pointer.data, revokedAt }
  await writeEnvelope(adapter, auditSharePointerKey(tenantId, auditId), tenantId, revokedPointer, now)
  const share = await readShareRecord(adapter, pointer.data.token)
  if (share && !share.data.revokedAt) {
    const revokedRecord: AuditShareRecord = { ...share.data, revokedAt }
    await writeEnvelope(adapter, shareKey(pointer.data.token), tenantId, revokedRecord, now)
  }
  return true
}

/**
 * Current share status for an audit, for the owner flow. Returns the
 * live link's token and expiry, or active: false when there is no live
 * link. The pointer is keyed by the caller's tenant, so another
 * workspace's audit simply reports no active share.
 */
export async function getShareStatus(
  adapter: ServerStorageAdapter,
  tenantId: string,
  auditId: string,
  now = new Date(),
): Promise<{ active: boolean; token?: string; expiresAt?: string }> {
  if (!tenantId || !auditId) return { active: false }
  const pointer = await readPointer(adapter, tenantId, auditId)
  if (!pointer || pointer.data.revokedAt || isExpired(pointer.data, now)) return { active: false }
  return { active: true, token: pointer.data.token, expiresAt: pointer.data.expiresAt }
}

/**
 * Load the audit a resolved share points at, from the owning tenant's
 * saved-audit envelope. Returns undefined when the envelope is missing,
 * belongs to another tenant, or holds no audit with that id — the public
 * endpoint answers 404 for all of those, exactly as for an unknown token.
 */
export async function readSharedAudit(
  adapter: ServerStorageAdapter,
  share: ResolvedShare,
): Promise<Audit | undefined> {
  const envelope = await adapter.read<Audit[]>(tenantAuditsKey(share.tenantId))
  if (!envelope || envelope.tenantId !== share.tenantId) return undefined
  return envelope.data.find(audit => audit.id === share.auditId)
}
