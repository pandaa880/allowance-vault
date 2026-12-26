// What a new visitor starts with: SOL for their accounts, and test dollars.
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, TOKEN_PROGRAM_ADDRESS } from '@allowance-vault/client';
import {
  AccountRole,
  address,
  getStructEncoder,
  getU32Encoder,
  getU64Encoder,
  getU8Encoder,
  type AccountMeta,
  type Address,
  type Instruction,
} from '@solana/kit';

const SYSTEM_PROGRAM_ADDRESS = address('11111111111111111111111111111111');
const TRANSFER = 2;
/** Fails if the account exists. The idempotent form is 1. */
const CREATE = 0;
const MINT_TO = 7;

const payer = (account: Address): AccountMeta => ({
  address: account,
  role: AccountRole.WRITABLE_SIGNER,
});
const signer = (account: Address): AccountMeta => ({
  address: account,
  role: AccountRole.READONLY_SIGNER,
});
const writable = (account: Address): AccountMeta => ({
  address: account,
  role: AccountRole.WRITABLE,
});
const readonly = (account: Address): AccountMeta => ({
  address: account,
  role: AccountRole.READONLY,
});

export interface GiftSize {
  readonly lamports: bigint;
  /** In base units of the demo's token. */
  readonly tokens: bigint;
}

export interface Gift extends GiftSize {
  readonly sponsor: Address;
  readonly mintAuthority: Address;
  readonly mint: Address;
  readonly receiver: Address;
  /** The receiver's associated token account for the mint. */
  readonly tokenAccount: Address;
}

/**
 * Opening the token account fails when it is already there, and the transaction with it. So of two
 * gifts asked for at once only one can land.
 */
export function giftInstructions(gift: Gift): Instruction[] {
  const { sponsor, mintAuthority, mint, receiver, tokenAccount } = gift;
  return [
    {
      programAddress: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
      accounts: [
        payer(sponsor),
        writable(tokenAccount),
        readonly(receiver),
        readonly(mint),
        readonly(SYSTEM_PROGRAM_ADDRESS),
        readonly(TOKEN_PROGRAM_ADDRESS),
      ],
      data: new Uint8Array([CREATE]),
    },
    {
      programAddress: SYSTEM_PROGRAM_ADDRESS,
      accounts: [payer(sponsor), writable(receiver)],
      data: getStructEncoder([
        ['tag', getU32Encoder()],
        ['lamports', getU64Encoder()],
      ]).encode({ tag: TRANSFER, lamports: gift.lamports }),
    },
    {
      programAddress: TOKEN_PROGRAM_ADDRESS,
      accounts: [writable(mint), writable(tokenAccount), signer(mintAuthority)],
      data: getStructEncoder([
        ['tag', getU8Encoder()],
        ['amount', getU64Encoder()],
      ]).encode({ tag: MINT_TO, amount: gift.tokens }),
    },
  ];
}
