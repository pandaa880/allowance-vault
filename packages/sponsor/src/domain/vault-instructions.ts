// The instructions of our program that the app uses, and who has to sign each one.
import * as vault from '@allowance-vault/client';
import { AccountRole, type Address, type Decoder } from '@solana/kit';

import type { ReadInstruction } from './read-transaction.js';

interface AllowedInstruction {
  /** The account that signs. Without one anyone may run it: the program only does what is due. */
  readonly signer: string | undefined;
  readonly data: Decoder<unknown>;
}

export const ALLOWED = new Map<vault.AllowanceVaultInstruction, AllowedInstruction>([
  [
    vault.AllowanceVaultInstruction.CreateAllowance,
    { signer: 'sender', data: vault.getCreateAllowanceInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.AddInitialRoute,
    { signer: 'sender', data: vault.getAddInitialRouteInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.Fund,
    { signer: 'funder', data: vault.getFundInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.Withdraw,
    { signer: 'sender', data: vault.getWithdrawInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.WithdrawRent,
    { signer: 'sender', data: vault.getWithdrawRentInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.Tighten,
    { signer: 'sender', data: vault.getTightenInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.DisableRoute,
    { signer: 'sender', data: vault.getDisableRouteInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.QueueLimits,
    { signer: 'sender', data: vault.getQueueLimitsInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.QueueGuardian,
    { signer: 'sender', data: vault.getQueueGuardianInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.QueueRoute,
    { signer: 'sender', data: vault.getQueueRouteInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.QueueWithdrawalWallet,
    { signer: 'sender', data: vault.getQueueWithdrawalWalletInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.CancelChange,
    { signer: 'canceller', data: vault.getCancelChangeInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.RequestClaim,
    { signer: 'requester', data: vault.getRequestClaimInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.CancelClaim,
    { signer: 'canceller', data: vault.getCancelClaimInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.ApproveClaim,
    { signer: 'guardian', data: vault.getApproveClaimInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.RejectClaim,
    { signer: 'guardian', data: vault.getRejectClaimInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.UndoTightening,
    { signer: 'guardian', data: vault.getUndoTighteningInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.Resign,
    { signer: 'guardian', data: vault.getResignInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.CancelResignation,
    { signer: 'guardian', data: vault.getCancelResignationInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.ApplyLimits,
    { signer: undefined, data: vault.getApplyLimitsInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.ApplyGuardian,
    { signer: undefined, data: vault.getApplyGuardianInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.ApplyRoute,
    { signer: undefined, data: vault.getApplyRouteInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.ApplyWithdrawalWallet,
    { signer: undefined, data: vault.getApplyWithdrawalWalletInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.FinishResignation,
    { signer: undefined, data: vault.getFinishResignationInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.ExpireClaim,
    { signer: undefined, data: vault.getExpireClaimInstructionDataDecoder() },
  ],
  [
    vault.AllowanceVaultInstruction.CloseClaim,
    { signer: undefined, data: vault.getCloseClaimInstructionDataDecoder() },
  ],
]);

export type VaultVerdict =
  | { readonly ok: true; readonly signer: Address | undefined }
  | { readonly ok: false; readonly reason: 'instruction_not_allowed' | 'wrong_mint' };

const NOT_ALLOWED: VaultVerdict = { ok: false, reason: 'instruction_not_allowed' };

function parse({ accounts, data }: ReadInstruction) {
  try {
    return vault.parseAllowanceVaultInstruction({
      programAddress: vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS,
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
  const allowed = parsed && ALLOWED.get(parsed.instructionType);
  if (!parsed || !allowed) return NOT_ALLOWED;
  const named = new Map(Object.entries(parsed.accounts));
  // More accounts or bytes than the instruction has would go on chain at our cost, unread.
  if (named.size !== instruction.accounts.length) return NOT_ALLOWED;
  if (allowed.data.read(instruction.data, 0)[1] !== instruction.data.length) return NOT_ALLOWED;
  if ('mint' in parsed.accounts && parsed.accounts.mint.address !== mint) {
    return { ok: false, reason: 'wrong_mint' };
  }
  if (allowed.signer === undefined) return { ok: true, signer: undefined };
  const signer = named.get(allowed.signer);
  return signer ? { ok: true, signer: signer.address } : NOT_ALLOWED;
}
