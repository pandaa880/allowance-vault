// The instructions of our program that the app uses, and who has to sign each one.
import {
  ALLOWANCE_VAULT_PROGRAM_ADDRESS,
  AllowanceVaultInstruction,
  parseAllowanceVaultInstruction,
} from '@allowance-vault/client';
import { AccountRole, type Address } from '@solana/kit';

import type { ReadInstruction } from './read-transaction.js';

/** `nobody`: anyone may run it, because the program only does what is already due. */
const SIGNER_OF = new Map<AllowanceVaultInstruction, string>([
  [AllowanceVaultInstruction.CreateAllowance, 'sender'],
  [AllowanceVaultInstruction.AddInitialRoute, 'sender'],
  [AllowanceVaultInstruction.Fund, 'funder'],
  [AllowanceVaultInstruction.Withdraw, 'sender'],
  [AllowanceVaultInstruction.WithdrawRent, 'sender'],
  [AllowanceVaultInstruction.Tighten, 'sender'],
  [AllowanceVaultInstruction.DisableRoute, 'sender'],
  [AllowanceVaultInstruction.QueueLimits, 'sender'],
  [AllowanceVaultInstruction.QueueGuardian, 'sender'],
  [AllowanceVaultInstruction.QueueRoute, 'sender'],
  [AllowanceVaultInstruction.QueueWithdrawalWallet, 'sender'],
  [AllowanceVaultInstruction.CancelChange, 'canceller'],
  [AllowanceVaultInstruction.RequestClaim, 'requester'],
  [AllowanceVaultInstruction.CancelClaim, 'canceller'],
  [AllowanceVaultInstruction.ApproveClaim, 'guardian'],
  [AllowanceVaultInstruction.RejectClaim, 'guardian'],
  [AllowanceVaultInstruction.UndoTightening, 'guardian'],
  [AllowanceVaultInstruction.Resign, 'guardian'],
  [AllowanceVaultInstruction.CancelResignation, 'guardian'],
  [AllowanceVaultInstruction.ApplyLimits, 'nobody'],
  [AllowanceVaultInstruction.ApplyGuardian, 'nobody'],
  [AllowanceVaultInstruction.ApplyRoute, 'nobody'],
  [AllowanceVaultInstruction.ApplyWithdrawalWallet, 'nobody'],
  [AllowanceVaultInstruction.FinishResignation, 'nobody'],
  [AllowanceVaultInstruction.ExpireClaim, 'nobody'],
  [AllowanceVaultInstruction.CloseClaim, 'nobody'],
]);

export type VaultVerdict =
  | { readonly ok: true; readonly signer: Address | undefined }
  | { readonly ok: false; readonly reason: 'instruction_not_allowed' | 'wrong_mint' };

const NOT_ALLOWED: VaultVerdict = { ok: false, reason: 'instruction_not_allowed' };

function parse({ accounts, data }: ReadInstruction) {
  try {
    return parseAllowanceVaultInstruction({
      programAddress: ALLOWANCE_VAULT_PROGRAM_ADDRESS,
      // The parser wants roles. The rules read who signs from the message, never from here.
      accounts: accounts.map((address) => ({ address, role: AccountRole.READONLY })),
      data,
    });
  } catch {
    return undefined;
  }
}

export function judgeVaultInstruction(instruction: ReadInstruction, mint: Address): VaultVerdict {
  const parsed = parse(instruction);
  const signerName = parsed && SIGNER_OF.get(parsed.instructionType);
  if (!parsed || !signerName) return NOT_ALLOWED;
  const named = new Map(Object.entries(parsed.accounts));
  // More accounts than the instruction names would be passed on to it unseen.
  if (named.size !== instruction.accounts.length) return NOT_ALLOWED;
  if (
    parsed.instructionType === AllowanceVaultInstruction.CreateAllowance &&
    parsed.accounts.mint.address !== mint
  ) {
    return { ok: false, reason: 'wrong_mint' };
  }
  if (signerName === 'nobody') return { ok: true, signer: undefined };
  const signer = named.get(signerName);
  return signer ? { ok: true, signer: signer.address } : NOT_ALLOWED;
}
