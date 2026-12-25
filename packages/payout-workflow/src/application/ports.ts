// What chain mode needs from outside this package. Nothing here may be imported by workflow code
// except as a type.
import type { Payee } from '@allowance-vault/mock-partner';
import type { ChainEnding } from '../domain/payout.js';

export interface ChainClaims {
  /**
   * How the claim ended, or null while the chain shows no ending. Only finalized transactions of a
   * trusted allowance may count (ADR 0018): an ending returns the reserve.
   */
  ending(claimAddress: string): Promise<ChainEnding | null>;
}

export interface ClaimDetails {
  /** Whom to pay, and the salt. Personal data: it goes to the partner and nowhere else. */
  find(claimAddress: string): Promise<Payee | null>;
}
