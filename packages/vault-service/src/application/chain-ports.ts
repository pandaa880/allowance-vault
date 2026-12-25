// What the payout workflow reads through (ADR 0018, part B), from the stored events and details.
import type { ChainClaims, ClaimDetails } from '@allowance-vault/payout-workflow';
import { chainScope, ledgerClaimId } from '@allowance-vault/payout-workflow';
import { isAddress } from '@solana/kit';
import { claimsOf, endingOf } from '../domain/claim-history.js';
import { periodIndexAt, periodsOf } from '../domain/period.js';
import { IncompleteHistoryError, NoRefundStoredError, NotAChainScopeError } from './errors.js';
import type { AllowanceEvents, ClaimEventsSource, DetailsStore } from './ports.js';

export function createChainClaims(store: ClaimEventsSource): ChainClaims {
  return {
    async ending(claimAddress) {
      if (!isAddress(claimAddress)) return null;
      const events = await store.claimEvents(claimAddress);
      const ending = endingOf(events);
      if (ending === null) return null;
      // Read after the events, so that the verdict is not older than what it is about.
      const allowances = await store.allowances();
      const allTrusted = events.every((event) =>
        allowances.some(({ address, trusted }) => trusted && address === event.allowance),
      );
      return allTrusted ? ending : null;
    },
  };
}

export function createClaimDetails(
  store: ClaimEventsSource,
  details: Pick<DetailsStore, 'find'>,
): ClaimDetails {
  return {
    async find(claimAddress) {
      if (!isAddress(claimAddress)) return null;
      const [claim] = claimsOf(await store.claimEvents(claimAddress));
      if (claim === undefined) return null;
      const found = await details.find(claimAddress, claim.billerHash);
      return found && { details: found.details, saltHex: found.saltHex };
    },
  };
}

interface ClaimScope {
  readonly claimId: string;
  readonly scope: string;
}

const CHAIN_SCOPE = /^([1-9A-HJ-NP-Za-km-z]{32,44}):p\d+$/;

/**
 * The scope a reversal is booked against: the period the program was in when it refunded. It gives
 * the amount back to the cap only if that is the claim's own period (`give_back`), and so does the
 * ledger, however much later this is booked. Without the stored refund it throws, to be retried.
 */
export function createCurrentScope(store: AllowanceEvents) {
  return async ({ claimId, scope }: ClaimScope): Promise<string> => {
    const allowance = CHAIN_SCOPE.exec(scope)?.[1];
    if (allowance === undefined || !isAddress(allowance)) throw new NotAChainScopeError();
    const events = await store.events(allowance);
    const periods = periodsOf(events);
    if (periods === null) throw new IncompleteHistoryError();
    for (const { slot, body } of events) {
      if (body.name !== 'ClaimRefunded' || ledgerClaimId(body.data.claim) !== claimId) continue;
      let current = periodIndexAt(body.data.time, periods.anchor, periods.length);
      // Like the program, never earlier than a period it had already used by then.
      for (const { requested, periodIndex } of claimsOf(events)) {
        if (requested.slot <= slot && periodIndex > current) current = periodIndex;
      }
      return chainScope(allowance, current);
    }
    throw new NoRefundStoredError();
  };
}
