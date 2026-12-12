import { verifySupabaseUserSession } from './supabase-auth'
import { SupabaseAccountRepository, type AccountRole } from './supabase-accounts'

export interface AdminGuardConfig {
  url: string
  publishableKey: string
  secretKey: string
}

export type AdminFailure = 'unauthenticated' | 'forbidden'

export class AdminAccessError extends Error {
  constructor(readonly reason: AdminFailure) {
    super(reason)
  }
}

export class SupabaseAdminGuard {
  constructor(
    private readonly config: AdminGuardConfig,
    private readonly accounts: SupabaseAccountRepository,
  ) {}

  async requireAdmin(request: Request): Promise<{ userId: string; role: AccountRole }> {
    const session = await verifySupabaseUserSession(
      { url: this.config.url, publishableKey: this.config.publishableKey },
      request,
    )
    if (!session) throw new AdminAccessError('unauthenticated')

    const role = await this.accounts.getRole(session.userId)
    if (role !== 'admin') throw new AdminAccessError('forbidden')

    return { userId: session.userId, role }
  }
}