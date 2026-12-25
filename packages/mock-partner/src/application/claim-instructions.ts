// The four instructions the partner signs with its attester key.
import * as vault from '@allowance-vault/client';
import type { Instruction, TransactionSigner } from '@solana/kit';
import type { AcceptedClaim } from '../domain/claim-check.js';

export type ChainStep = 'capture' | 'confirm' | 'fail_payout' | 'refund';

/** The reason `fail_payout` records: the bank transfer did not go through. */
const PAYOUT_FAILED_REASON = 1;

async function receiptHash(claim: string, payoutId: string): Promise<Uint8Array> {
  const input = new TextEncoder().encode(`allowance-vault:receipt:v1\0${claim}\0${payoutId}`);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', input));
}

export async function claimInstruction(
  step: ChainStep,
  target: AcceptedClaim,
  payoutId: string,
  attester: TransactionSigner,
): Promise<Instruction> {
  const { claim, allowance, route, mint, destination, amount } = target;
  const common = {
    attester,
    allowance,
    route,
    claim,
    eventAuthority: await vault.findEventAuthorityAddress(),
    program: vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS,
  };
  const builders: Record<ChainStep, () => Promise<Instruction>> = {
    capture: () => vault.getCaptureClaimInstructionAsync({ ...common, mint, destination, amount }),
    confirm: async () =>
      vault.getConfirmPayoutInstruction({
        ...common,
        receiptHash: await receiptHash(claim, payoutId),
      }),
    fail_payout: async () =>
      vault.getFailPayoutInstruction({ ...common, reason: PAYOUT_FAILED_REASON }),
    // Captures were paid into the settlement account, so the refund comes out of it.
    refund: () => vault.getRefundClaimInstructionAsync({ ...common, mint, source: destination }),
  };
  return builders[step]();
}
