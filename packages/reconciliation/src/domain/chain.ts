// What the chain says about the claims of the tracked allowances, as the comparison needs it.

/** One claim on our partner's route. Times are unix ms; `null` is "has not happened". */
export interface ChainClaim {
  readonly claimAddress: string;
  /** The ledger's id for the address. */
  readonly claimId: string;
  readonly allowance: string;
  readonly amount: bigint;
  readonly requestedAt: number;
  readonly releasedAt: number | null;
  readonly confirmedAt: number | null;
  readonly payoutFailedAt: number | null;
  readonly refundedAt: number | null;
  /** Rejected, cancelled or expired: over, with nothing taken. */
  readonly uncapturedAt: number | null;
}

export interface ChainAllowance {
  readonly address: string;
  readonly trusted: boolean;
  /** When the stored events were last found to agree with the accounts, on this process's clock. */
  readonly matchedAt: number | null;
}

export interface ChainFacts {
  /** Every tracked allowance. */
  readonly allowances: readonly ChainAllowance[];
  readonly claims: readonly ChainClaim[];
  readonly walletClaims: number;
}
