// What the payout workflow reads through (ADR 0018, part B), from the stored events and details.
import type { ChainClaims, ClaimDetails } from '@allowance-vault/payout-workflow';
import { chainScope } from '@allowance-vault/payout-workflow';
import { isAddress } from '@solana/kit';
import { claimsOf, endingOf } from '../domain/claim-history.js';
import { periodIndexAt, periodsOf } from '../domain/period.js';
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

const CHAIN_SCOPE = /^([1-9A-HJ-NP-Za-km-z]{32,44}):p\d+$/;

/**
 * The scope of the period now running, for a reversal: the program gives a refunded amount back to
 * the cap only within the claim's own period, and so does the ledger.
 */
export function createCurrentScope(store: AllowanceEvents, now: () => number) {
  return async ({ scope }: { readonly scope: string }): Promise<string> => {
    const allowance = CHAIN_SCOPE.exec(scope)?.[1];
    if (allowance === undefined || !isAddress(allowance)) {
      throw new Error('not the scope of a claim on chain');
    }
    const events = await store.events(allowance);
    const periods = periodsOf(events);
    if (periods === null) throw new Error('the history of the allowance is incomplete');
    const seconds = BigInt(Math.floor(now() / 1000));
    let current = periodIndexAt(seconds, periods.anchor, periods.length);
    // Like the program, never earlier than a period already used.
    for (const claim of claimsOf(events)) {
      if (claim.periodIndex > current) current = claim.periodIndex;
    }
    return chainScope(allowance, current);
  };
}
