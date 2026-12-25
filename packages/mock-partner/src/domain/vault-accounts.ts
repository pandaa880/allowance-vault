// Accounts are decoded with the generated client, after the owner and the discriminator.
import {
  ALLOWANCE_DISCRIMINATOR,
  ALLOWANCE_VAULT_PROGRAM_ADDRESS,
  CLAIM_DISCRIMINATOR,
  getAllowanceDecoder,
  getClaimDecoder,
  getRouteDecoder,
  ROUTE_DISCRIMINATOR,
  TOKEN_PROGRAM_ADDRESS,
  type Allowance,
  type Claim,
  type Route,
} from '@allowance-vault/client';
import {
  containsBytes,
  getAddressDecoder,
  type Address,
  type Decoder,
  type ReadonlyUint8Array,
} from '@solana/kit';

export interface RawAccount {
  readonly owner: Address;
  readonly data: Uint8Array;
}

/** `undefined` for another program's account, another type or bytes that do not decode. */
function decodeOurs<T>(
  account: RawAccount,
  discriminator: ReadonlyUint8Array,
  decoder: Decoder<T>,
): T | undefined {
  if (account.owner !== ALLOWANCE_VAULT_PROGRAM_ADDRESS) return undefined;
  if (!containsBytes(account.data, discriminator, 0)) return undefined;
  try {
    return decoder.decode(account.data);
  } catch {
    return undefined;
  }
}

export const decodeClaim = (account: RawAccount): Claim | undefined =>
  decodeOurs(account, CLAIM_DISCRIMINATOR, getClaimDecoder());

export const decodeAllowance = (account: RawAccount): Allowance | undefined =>
  decodeOurs(account, ALLOWANCE_DISCRIMINATOR, getAllowanceDecoder());

export const decodeRoute = (account: RawAccount): Route | undefined =>
  decodeOurs(account, ROUTE_DISCRIMINATOR, getRouteDecoder());

const SYSTEM_PROGRAM = '11111111111111111111111111111111';

/** No account, or what is left when somebody sends SOL to a closed one. */
export const isClosed = (account: RawAccount | null): account is null =>
  account === null || (account.owner === SYSTEM_PROGRAM && account.data.length === 0);

const TOKEN_ACCOUNT_BYTES = 165;
const STATE_AT = 108;
const INITIALIZED = 1;

/** A usable token account of this mint and owner. A frozen one could not pay a refund. */
export function isTokenAccountOf(
  account: RawAccount | null,
  { mint, owner }: { readonly mint: Address; readonly owner: Address },
): boolean {
  if (account?.owner !== TOKEN_PROGRAM_ADDRESS) return false;
  const { data } = account;
  if (data.length !== TOKEN_ACCOUNT_BYTES || data[STATE_AT] !== INITIALIZED) return false;
  const at = (offset: number) => getAddressDecoder().decode(data, offset);
  return at(0) === mint && at(32) === owner;
}
