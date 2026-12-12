import { initialLifecycle, transitionLifecycle, type LifecycleState, type LifecycleTransition } from './account-lifecycle'
import { TenantRepository, type ServerStorageAdapter, type TenantPrincipal } from './persistence'
import type { WorkspaceRepository } from './supabase-tenant-repository'

/**
 * Steps of the verified-lifecycle completion, reported in order so the
 * calling function can log progress and tell a workspace failure (nothing
 * reported) apart from a storage failure (workspace resolved, lifecycle
 * read/write failed). Reported through the optional `onStep` callback of
 * {@link completeVerifiedLifecycle}.
 */
export type LifecycleStep = 'workspace' | 'lifecycle-read' | 'lifecycle-saved'

export type LifecycleStepCallback = (step: LifecycleStep) => void

/**
 * Completes verification for a user whose Supabase address is confirmed.
 *
 * Verification must succeed even when the account was left half-provisioned:
 * an onboarding attempt that failed after the Supabase account (and
 * workspace) was created never recorded a lifecycle, and the existing-account
 * path of onboarding never provisions one. A verified user in that state was
 * previously rejected with an invalid-or-expired error even though their
 * token was fresh and valid. So a missing workspace is provisioned on demand
 * and a missing lifecycle is walked through the same transitions onboarding
 * applies (start_onboarding, request_verification, complete_verification),
 * so no state is skipped on the way to verified.
 */
export async function completeVerifiedLifecycle(
	userId: string,
	workspaceRepository: WorkspaceRepository,
	storage: ServerStorageAdapter,
	now = new Date().toISOString(),
	onStep?: LifecycleStepCallback,
): Promise<TenantPrincipal> {
	let workspace = await workspaceRepository.findWorkspaceForUser(userId)
	if (!workspace) {
		workspace = await workspaceRepository.createWorkspace(userId, 'My Ottimo workspace')
	}
	onStep?.('workspace')

	const principal: TenantPrincipal = { userId, tenantId: workspace.id }
	const repository = new TenantRepository(storage)
	const current = await repository.getLifecycle(principal)
	onStep?.('lifecycle-read')

	if (current?.account === 'verified') return principal

	let state: LifecycleState = current ?? initialLifecycle(now)
	while (state.account !== 'verified') {
		const next: LifecycleTransition =
			state.account === 'visitor'
				? 'start_onboarding'
				: state.account === 'onboarding_started'
					? 'request_verification'
					: 'complete_verification'
		state = transitionLifecycle(state, next, now)
	}

	await repository.saveLifecycle(principal, state)
	onStep?.('lifecycle-saved')
	return principal
}
