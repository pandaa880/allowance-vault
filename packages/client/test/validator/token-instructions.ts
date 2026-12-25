// The few System and Token instructions the test needs to set up a mint, encoded by hand.
import {
  AccountRole,
  address,
  getAddressEncoder,
  getStructEncoder,
  getU32Encoder,
  getU64Encoder,
  getU8Encoder,
  type AccountMeta,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type TransactionSigner,
} from '@solana/kit';
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  findTokenAccountAddress,
  TOKEN_PROGRAM_ADDRESS,
} from '../../src/index.js';

const SYSTEM_PROGRAM = address('11111111111111111111111111111111');
type SignedInstruction = Instruction<string, ReadonlyArray<AccountMeta | AccountSignerMeta>>;

const RENT_SYSVAR = address('SysvarRent111111111111111111111111111111111');
const MINT_SIZE = 82n;

const signing = (signer: TransactionSigner) => ({
  address: signer.address,
  signer,
  role: AccountRole.WRITABLE_SIGNER,
});
const writable = (account: Address) => ({ address: account, role: AccountRole.WRITABLE });
const readonly = (account: Address) => ({ address: account, role: AccountRole.READONLY });

export function transferSol(
  from: TransactionSigner,
  to: Address,
  lamports: bigint,
): SignedInstruction {
  const data = getStructEncoder([
    ['tag', getU32Encoder()],
    ['lamports', getU64Encoder()],
  ]).encode({ tag: 2, lamports });
  return { programAddress: SYSTEM_PROGRAM, accounts: [signing(from), writable(to)], data };
}

/** Creates a classic mint with 6 decimals, as USDC has. */
export function createMint(
  payer: TransactionSigner,
  mint: TransactionSigner,
  rentLamports: bigint,
): SignedInstruction[] {
  const create = getStructEncoder([
    ['tag', getU32Encoder()],
    ['lamports', getU64Encoder()],
    ['space', getU64Encoder()],
    ['owner', getAddressEncoder()],
  ]).encode({ tag: 0, lamports: rentLamports, space: MINT_SIZE, owner: TOKEN_PROGRAM_ADDRESS });
  // InitializeMint2: decimals, mint authority, and no freeze authority.
  const initialize = new Uint8Array([20, 6, ...getAddressEncoder().encode(payer.address), 0]);
  return [
    { programAddress: SYSTEM_PROGRAM, accounts: [signing(payer), signing(mint)], data: create },
    {
      programAddress: TOKEN_PROGRAM_ADDRESS,
      accounts: [writable(mint.address), readonly(RENT_SYSVAR)],
      data: initialize,
    },
  ];
}

export async function createTokenAccount(
  payer: TransactionSigner,
  owner: Address,
  mint: Address,
): Promise<SignedInstruction> {
  return {
    programAddress: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
    accounts: [
      signing(payer),
      writable(await findTokenAccountAddress(owner, mint)),
      readonly(owner),
      readonly(mint),
      readonly(SYSTEM_PROGRAM),
      readonly(TOKEN_PROGRAM_ADDRESS),
    ],
    data: new Uint8Array([1]),
  };
}

export function mintTo(
  authority: TransactionSigner,
  mint: Address,
  destination: Address,
  amount: bigint,
): SignedInstruction {
  const data = getStructEncoder([
    ['tag', getU8Encoder()],
    ['amount', getU64Encoder()],
  ]).encode({ tag: 7, amount });
  return {
    programAddress: TOKEN_PROGRAM_ADDRESS,
    accounts: [
      writable(mint),
      writable(destination),
      { address: authority.address, signer: authority, role: AccountRole.READONLY_SIGNER },
    ],
    data,
  };
}
