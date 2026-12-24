import type { ClaimState } from '@allowance-vault/ledger';
import type { Route } from './route.js';

export interface Member {
  readonly id: string;
  readonly firstName: string;
  /** Other names, old names included. */
  readonly aliases: readonly string[];
  readonly removed: boolean;
}

/** One permitted claim of this sender, joined with what the ledger shows for it. */
export interface ClaimFact {
  readonly claimId: string;
  readonly recipientId: string;
  readonly route: Route;
  readonly amount: bigint;
  readonly period: string;
  /** Null while the ledger has not heard of the claim. */
  readonly status: ClaimState | null;
  readonly hasReserve: boolean;
  readonly reversed: boolean;
  /** Unix ms, from the database clock. */
  readonly permittedAt: number;
}

/** Everything the gate reads from our own records, taken in one snapshot. */
export interface Facts {
  readonly members: readonly Member[];
  /** The current period. */
  readonly period: string;
  /** The ledger's unused cap for the current period. */
  readonly unusedCap: bigint;
  readonly claims: readonly ClaimFact[];
}
