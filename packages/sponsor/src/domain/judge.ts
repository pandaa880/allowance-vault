// The rules of ADR 0020 for a key that pays strangers' fees. Judged on the bytes it would sign.
import {
  ALLOWANCE_VAULT_PROGRAM_ADDRESS,
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
} from '@allowance-vault/client';
import type { Address, ReadonlyUint8Array } from '@solana/kit';

import { priorityFeeLamports } from './priority-fee.js';
import { readTransaction, type ReadInstruction, type ReadTransaction } from './read-transaction.js';
import { tokenAccountPayer } from './token-account.js';
import { judgeVaultInstruction } from './vault-instructions.js';

/** Setting up an allowance: two for the budget, one token account, create, four routes, fund. */
const MOST_INSTRUCTIONS = 9;
/** The sponsor and the one person acting. */
const MOST_SIGNERS = 2;

export interface SponsorRules {
  readonly sponsor: Address;
  /** The demo's own token. */
  readonly mint: Address;
  readonly maxPriorityFeeLamports: bigint;
}

export type Refusal =
  | 'unreadable'
  | 'not_the_fee_payer'
  | 'sponsor_in_instruction'
  | 'too_many_instructions'
  | 'fee_too_high'
  | 'program_not_allowed'
  | 'instruction_not_allowed'
  | 'wrong_mint'
  | 'nothing_to_do'
  | 'too_many_token_accounts'
  | 'wrong_signers'
  | 'unused_account';

export type Verdict =
  | { readonly ok: true; readonly read: ReadTransaction }
  | { readonly ok: false; readonly reason: Refusal };

const refuse = (reason: Refusal): Verdict => ({ ok: false, reason });

const names = ({ program, accounts }: ReadInstruction, wanted: Address): boolean =>
  program === wanted || accounts.includes(wanted);

type InstructionVerdict =
  | { readonly ok: true; readonly signer: Address | undefined }
  | { readonly ok: false; readonly reason: Refusal };

function judgeInstruction(instruction: ReadInstruction, mint: Address): InstructionVerdict {
  switch (instruction.program) {
    case COMPUTE_BUDGET_PROGRAM_ADDRESS:
      return { ok: true, signer: undefined };
    case ASSOCIATED_TOKEN_PROGRAM_ADDRESS: {
      const signer = tokenAccountPayer(instruction, mint);
      return signer ? { ok: true, signer } : { ok: false, reason: 'instruction_not_allowed' };
    }
    case ALLOWANCE_VAULT_PROGRAM_ADDRESS:
      return judgeVaultInstruction(instruction, mint);
    default:
      return { ok: false, reason: 'program_not_allowed' };
  }
}

function read(wire: ReadonlyUint8Array): ReadTransaction | undefined {
  try {
    return readTransaction(wire);
  } catch {
    return undefined;
  }
}

/** Says whether the sponsor may sign. It does not check signatures or the chain. */
export function judge(wire: ReadonlyUint8Array, rules: SponsorRules): Verdict {
  const transaction = read(wire);
  if (!transaction) return refuse('unreadable');
  const { feePayer, signers, accounts, instructions } = transaction;
  const count = (program: Address) => instructions.filter((one) => one.program === program).length;

  if (feePayer !== rules.sponsor) return refuse('not_the_fee_payer');
  // Named anywhere, even read-only, it could be made the sender or the funder.
  if (instructions.some((one) => names(one, rules.sponsor)))
    return refuse('sponsor_in_instruction');
  if (instructions.length > MOST_INSTRUCTIONS) return refuse('too_many_instructions');
  if (count(ASSOCIATED_TOKEN_PROGRAM_ADDRESS) > 1) return refuse('too_many_token_accounts');

  const needed = new Set<Address>([rules.sponsor]);
  for (const instruction of instructions) {
    const verdict = judgeInstruction(instruction, rules.mint);
    if (!verdict.ok) return refuse(verdict.reason);
    if (verdict.signer) needed.add(verdict.signer);
  }
  if (count(ALLOWANCE_VAULT_PROGRAM_ADDRESS) === 0) return refuse('nothing_to_do');

  const fee = priorityFeeLamports(instructions);
  if (fee === undefined || fee > rules.maxPriorityFeeLamports) return refuse('fee_too_high');
  // Each signature costs a fee, so nobody signs without a reason.
  if (needed.size > MOST_SIGNERS || needed.symmetricDifference(new Set(signers)).size > 0) {
    return refuse('wrong_signers');
  }
  const isUsed = (account: Address) => instructions.some((one) => names(one, account));
  if (!accounts.slice(1).every(isUsed)) return refuse('unused_account');
  return { ok: true, read: transaction };
}
