import { ledgerClaimId } from '@allowance-vault/payout-workflow';
import { isAddress } from '@solana/kit';

/**
 * The ledger's id for what a statement line names: a claim on chain by its address, anything else
 * as it stands (claim ids are uuids, which the ledger returns in lower case).
 */
export const claimKey = (reference: string): string =>
  isAddress(reference) ? ledgerClaimId(reference) : reference.toLowerCase();
