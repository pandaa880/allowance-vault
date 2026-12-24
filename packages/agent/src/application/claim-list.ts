/** The sender's permitted claims and where each one stands. Reads only. */
import { ok, type Result } from '@allowance-vault/ledger';
import { ageMs, claimHealth, type ClaimHealth, type ListedState } from '../domain/claim-health.js';
import { isSenderId } from '../domain/period.js';
import type { AgentServiceDeps, StoredProposal } from './ports.js';
import { invalidIdentifier, type InvalidIdentifierRejection } from './settings.js';

export interface ListedClaim {
  readonly proposalId: string;
  readonly claimId: string;
  readonly health: ClaimHealth;
  /** Why it is in that group. */
  readonly state: ListedState;
  readonly amount: bigint;
  readonly recipientName: string | null;
  /** When it got into `state`, unix ms. */
  readonly sinceMs: number;
  readonly ageMs: number;
  readonly holdEndsAtMs: number | null;
}

const GROUP_ORDER: Readonly<Record<ClaimHealth, number>> = { stuck: 0, active: 1, past: 2 };

/** Stuck first, then active, both oldest first; then past, newest first. */
function byAttention(a: ListedClaim, b: ListedClaim): number {
  if (a.health !== b.health) return GROUP_ORDER[a.health] - GROUP_ORDER[b.health];
  return a.health === 'past' ? b.sinceMs - a.sinceMs : a.sinceMs - b.sinceMs;
}

async function permittedOf({ store }: AgentServiceDeps, senderId: string) {
  return store.withSenderLock(senderId, async (tx) => {
    const { now, proposals } = await tx.readSnapshot();
    return { now, permitted: proposals.filter((p) => p.decision?.state === 'permitted') };
  });
}

export async function listClaims(
  deps: AgentServiceDeps,
  senderId: string,
): Promise<Result<readonly ListedClaim[], InvalidIdentifierRejection>> {
  if (!isSenderId(senderId)) return invalidIdentifier;
  const { now, permitted } = await permittedOf(deps, senderId);
  const claimIds = permitted.flatMap((p) => p.decision?.claimId ?? []);
  const times = await deps.ledger.claimTimes({ claimIds });
  const known = new Map(times.claims.map((claim) => [claim.claimId, claim]));

  const listed = permitted.map(({ proposalId, request, decision }: StoredProposal): ListedClaim => {
    if (!decision?.claimId) throw new Error('a permitted proposal has no claim id');
    const seen = known.get(decision.claimId);
    const state = seen?.state ?? 'not_started';
    const sinceMs = seen?.sinceMs ?? decision.decidedAt;
    const holdEndsAtMs = seen?.holdEndsAtMs ?? null;
    // The agent's clock reading for what only we know, the ledger's for what it knows.
    const nowMs = seen ? times.nowMs : now;
    return {
      proposalId,
      claimId: decision.claimId,
      health: claimHealth(state, sinceMs, holdEndsAtMs, nowMs),
      state,
      amount: request.amount,
      recipientName: decision.recipient?.name ?? null,
      sinceMs,
      ageMs: ageMs(sinceMs, nowMs),
      holdEndsAtMs,
    };
  });
  return ok(listed.toSorted(byAttention));
}
