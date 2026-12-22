import { INITIAL_CLAIM_VIEW, statusOf, type ClaimView } from '../domain/claims.js';
import type { LedgerTx } from './ports.js';

/** The claim's current status inside a unit of work. Take the claim lock first before writing. */
export async function currentView(tx: LedgerTx, claimId: string): Promise<ClaimView> {
  const latest = await tx.latestClaimTransition(claimId);
  return latest ? { status: statusOf(latest), seq: latest.seq } : INITIAL_CLAIM_VIEW;
}
