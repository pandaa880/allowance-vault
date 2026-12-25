// Reads what a claim check needs, all at finalized commitment.
import { isAddress, type Address } from '@solana/kit';
import { checkClaim, type ClaimVerdict, type PartnerChainTerms } from '../domain/claim-check.js';
import type { CreatePayoutRequest, Payee } from '../domain/payout.js';
import {
  decodeClaim,
  isClosed,
  isTokenAccountOf,
  type RawAccount,
} from '../domain/vault-accounts.js';
import type { FinalizedAccounts } from './ports.js';

export interface ClaimGateDeps {
  readonly accounts: FinalizedAccounts;
  readonly terms: PartnerChainTerms;
  readonly now: () => number;
  readonly onError: (context: string, error: unknown) => void;
}

export type ClaimRequest = CreatePayoutRequest & { readonly payee: Payee };

export interface GateAnswer {
  readonly verdict: ClaimVerdict;
  readonly slot: bigint;
}

export interface ClaimGate {
  check(request: ClaimRequest): Promise<GateAnswer>;
}

const answer = (verdict: ClaimVerdict, slot = 0n): GateAnswer => ({ verdict, slot });

/** We could capture into an account that is not the attester's, but never refund out of it. */
function requireSettlement(
  { terms }: ClaimGateDeps,
  account: RawAccount | null,
  mint: Address,
): void {
  if (!isTokenAccountOf(account, { mint, owner: terms.attester })) {
    throw new Error('the settlement account is not a usable account of the attester');
  }
}

async function read(deps: ClaimGateDeps, request: ClaimRequest): Promise<GateAnswer> {
  const { reference } = request;
  if (!isAddress(reference)) return answer({ kind: 'refused', reason: 'wrong_accounts' });
  const first = await deps.accounts.read([reference], {});
  const found = first.accounts[0] ?? null;
  if (isClosed(found)) return answer({ kind: 'not_yet' });
  const links = decodeClaim(found);
  if (links === undefined) return answer({ kind: 'refused', reason: 'not_our_account' });
  // All again, so that they are of one slot.
  const { slot, accounts } = await deps.accounts.read(
    [reference, links.allowance, links.route, deps.terms.settlement],
    { minContextSlot: first.slot },
  );
  const [claim = null, allowance = null, route = null, settlement = null] = accounts;
  if (isClosed(claim)) return answer({ kind: 'not_yet' });
  const verdict = await checkClaim({
    request,
    accounts: {
      claim,
      allowance: { address: links.allowance, account: allowance },
      route: { address: links.route, account: route },
    },
    config: deps.terms,
    nowSeconds: BigInt(Math.floor(deps.now() / 1000)),
  });
  if (verdict.kind === 'accepted') requireSettlement(deps, settlement, verdict.claim.mint);
  return answer(verdict, slot);
}

export function createClaimGate(deps: ClaimGateDeps): ClaimGate {
  return {
    async check(request) {
      try {
        return await read(deps, request);
      } catch (error) {
        // No answer proves nothing about the claim.
        deps.onError('claim check', error);
        return answer({ kind: 'not_yet' });
      }
    },
  };
}
