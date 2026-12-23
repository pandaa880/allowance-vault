import { err, ok, type Result } from '@allowance-vault/ledger';
import type { MemberInput, MemberRejection } from '../domain/member.js';
import { isSenderId } from '../domain/period.js';
import { parsePolicy, type Policy, type PolicyRejection } from '../domain/policy.js';
import type { AgentServiceDeps } from './ports.js';

const DAY_MS = 24 * 60 * 60_000;
/** Fixed by ADR 0015, so no settings call can stretch a rate's life or shrink the check. */
export const RATE_TTL_MS = 30 * DAY_MS;
export const DUPLICATE_WINDOW_MS = DAY_MS;

export interface SettingsInput {
  readonly perPayoutLimit: bigint;
  readonly perRecipientPeriodLimit: bigint;
  readonly enabledRoutes: Policy['enabledRoutes'];
  /**
   * A string is a rate the parent confirms now, stamped with the database clock. `keep` carries
   * the stored rate and its time over, so changing a limit never renews a rate.
   */
  readonly rate: { readonly paisePerUsdc: string } | 'keep' | null;
}

export type InvalidIdentifierRejection = { readonly kind: 'InvalidIdentifier' };

export const invalidIdentifier = err({ kind: 'InvalidIdentifier' } as const);

export async function saveSettings(
  { store }: AgentServiceDeps,
  senderId: string,
  input: SettingsInput,
): Promise<Result<{ version: number }, PolicyRejection | InvalidIdentifierRejection>> {
  if (!isSenderId(senderId)) return invalidIdentifier;
  return store.withSenderLock(senderId, async (tx) => {
    const { now, policy: stored } = await tx.readSnapshot();
    const { perPayoutLimit, perRecipientPeriodLimit, enabledRoutes, rate } = input;
    let stamped: Policy['rate'] = null;
    if (rate === 'keep') stamped = stored?.policy.rate ?? null;
    // Only the rate string is taken from the caller: any `setAt` it sent is ignored.
    else if (rate !== null) stamped = { paisePerUsdc: rate.paisePerUsdc, setAt: now };
    const parsed = parsePolicy({
      perPayoutLimit,
      perRecipientPeriodLimit,
      enabledRoutes,
      duplicateWindowMs: DUPLICATE_WINDOW_MS,
      rateTtlMs: RATE_TTL_MS,
      rate: stamped,
    });
    if (!parsed.ok) return parsed;
    return ok({ version: await tx.savePolicy(parsed.value) });
  });
}

export async function saveMember(
  { store }: AgentServiceDeps,
  senderId: string,
  member: MemberInput,
): Promise<Result<void, MemberRejection | InvalidIdentifierRejection>> {
  if (!isSenderId(senderId)) return invalidIdentifier;
  return store.withSenderLock(senderId, (tx) => tx.saveMember(member));
}
