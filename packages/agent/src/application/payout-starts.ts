/** Starting payouts for `permitted` proposals. Nothing here runs under the sender lock. */
import { err, ok, type Result } from '@allowance-vault/ledger';
import { isSenderId } from '../domain/period.js';
import { invalidIdentifier, type InvalidIdentifierRejection } from './settings.js';
import type { AgentServiceDeps, PayoutStarter, StoredProposal } from './ports.js';

export type StartOutcome = 'started' | 'failed';

/** How long `resume` retries on its own; after that a person starts it. */
export const RESUME_WINDOW_MS = 15 * 60_000;

/**
 * Claim, amount, scope and rate come from the stored proposal and decision, never from the current
 * policy. A failed start changes no decision: `resume` tries again.
 */
export async function startPayout(
  starter: PayoutStarter,
  { request, decision }: StoredProposal,
): Promise<StartOutcome> {
  const { state, claimId, scope, route, rate } = decision ?? {};
  // Only the partner route has a payout workflow: nothing else is ever turned into one.
  if (state !== 'permitted' || route !== 'PARTNER' || !claimId || !scope || !rate) return 'failed';
  const amount = request.amount.toString();
  try {
    await starter.start({ claimId, scope, currency: 'USDC', amount, ratePaisePerUsdc: rate });
    return 'started';
  } catch {
    // The error is dropped, not logged: it can carry anything the adapter saw.
    return 'failed';
  }
}

/** The permitted proposals the ledger has never heard of, and the database time they were read. */
async function unknownToLedger({ store, ledger }: AgentServiceDeps, senderId: string) {
  return store.withSenderLock(senderId, async (tx) => {
    const { now, proposals } = await tx.readSnapshot();
    const permitted = proposals.filter((p) => p.decision?.state === 'permitted');
    const claimIds = permitted.flatMap((p) => p.decision?.claimId ?? []);
    const scope = permitted[0]?.decision?.scope;
    const known = scope ? (await ledger.periodFacts({ scope, claimIds })).claims : [];
    const seen = new Set(known.map((claim) => claim.claimId));
    return { now, pending: permitted.filter((p) => !seen.has(p.decision?.claimId ?? '')) };
  });
}

export interface ResumeReport {
  /** Proposal ids. */
  readonly started: string[];
  readonly failed: string[];
  /** Older than the window: left for `startByHand`. */
  readonly stuck: string[];
}

export async function resume(
  deps: AgentServiceDeps,
  senderId: string,
): Promise<Result<ResumeReport, InvalidIdentifierRejection>> {
  if (!isSenderId(senderId)) return invalidIdentifier;
  const { now, pending } = await unknownToLedger(deps, senderId);
  const report: ResumeReport = { started: [], failed: [], stuck: [] };
  for (const proposal of pending) {
    if (now - (proposal.decision?.decidedAt ?? 0) >= RESUME_WINDOW_MS) {
      report.stuck.push(proposal.proposalId);
    } else {
      report[await startPayout(deps.starter, proposal)].push(proposal.proposalId);
    }
  }
  return ok(report);
}

export async function startByHand(
  deps: AgentServiceDeps,
  senderId: string,
  proposalId: string,
): Promise<Result<StartOutcome, InvalidIdentifierRejection | { readonly kind: 'NotStartable' }>> {
  if (!isSenderId(senderId)) return invalidIdentifier;
  const { pending } = await unknownToLedger(deps, senderId);
  const proposal = pending.find((p) => p.proposalId === proposalId);
  if (!proposal) return err({ kind: 'NotStartable' });
  return ok(await startPayout(deps.starter, proposal));
}
