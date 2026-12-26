// The one instruction of another program that costs a role money: opening a token account.
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, TOKEN_PROGRAM_ADDRESS } from '@allowance-vault/client';
import { address, type Address } from '@solana/kit';

import type { ReadInstruction } from './read-transaction.js';

const SYSTEM_PROGRAM_ADDRESS = address('11111111111111111111111111111111');
const CREATE_IDEMPOTENT = 1;

/** Who pays for the account, or `undefined` if this is anything but an account for the mint. */
export function tokenAccountPayer(instruction: ReadInstruction, mint: Address) {
  const { program, accounts, data } = instruction;
  const [payer, , , accountMint, system, token] = accounts;
  const isExpected =
    program === ASSOCIATED_TOKEN_PROGRAM_ADDRESS &&
    data.length === 1 &&
    data[0] === CREATE_IDEMPOTENT &&
    accounts.length === 6 &&
    accountMint === mint &&
    system === SYSTEM_PROGRAM_ADDRESS &&
    token === TOKEN_PROGRAM_ADDRESS;
  return isExpected ? payer : undefined;
}
