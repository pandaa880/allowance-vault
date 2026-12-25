// The address of every account, from the same inputs the program derives it from.
import {
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
  getU64Encoder,
  getU8Encoder,
  type Address,
  type ReadonlyUint8Array,
} from '@solana/kit';
import {
  ALLOWANCE_SEED,
  ALLOWANCE_VAULT_PROGRAM_ADDRESS,
  findClaimPda,
  findConfigPda,
  findPendingChangePda,
  findRentReservePda,
  findVaultPda,
  ROUTE_SEED,
} from './generated/index.js';

export const TOKEN_PROGRAM_ADDRESS = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const ASSOCIATED_TOKEN_PROGRAM_ADDRESS = address(
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
);
export const UPGRADEABLE_LOADER_ADDRESS = address('BPFLoaderUpgradeab1e11111111111111111111111');

const key = (value: Address) => getAddressEncoder().encode(value);

async function derive(
  seeds: ReadonlyArray<ReadonlyUint8Array | string>,
  programAddress: Address = ALLOWANCE_VAULT_PROGRAM_ADDRESS,
): Promise<Address> {
  const [derived] = await getProgramDerivedAddress({ programAddress, seeds: [...seeds] });
  return derived;
}

const first = async <T>(pda: Promise<readonly [T, unknown]>): Promise<T> => (await pda)[0];

export async function findAllowanceAddress(sender: Address, id: bigint): Promise<Address> {
  return derive([ALLOWANCE_SEED, key(sender), getU64Encoder().encode(id)]);
}

export async function findRouteAddress(allowance: Address, number: number): Promise<Address> {
  // The codec refuses what is out of range, but not a fraction.
  if (!Number.isInteger(number)) throw new RangeError('a route number is a whole number');
  return derive([ROUTE_SEED, key(allowance), getU8Encoder().encode(number)]);
}

export const findVaultAddress = (allowance: Address): Promise<Address> =>
  first(findVaultPda({ allowance }));

export const findRentReserveAddress = (allowance: Address): Promise<Address> =>
  first(findRentReservePda({ allowance }));

export const findClaimAddress = (allowance: Address, number: bigint): Promise<Address> =>
  first(findClaimPda({ allowance, number }));

export const findPendingChangeAddress = (allowance: Address): Promise<Address> =>
  first(findPendingChangePda({ allowance }));

export const findConfigAddress = (): Promise<Address> => first(findConfigPda());

/** Every instruction that emits an event takes this and the program itself. */
export const findEventAuthorityAddress = (): Promise<Address> => derive(['__event_authority']);

/** The loader's record of the program, which `createConfig` reads the upgrade authority from. */
export const findProgramDataAddress = (): Promise<Address> =>
  derive([key(ALLOWANCE_VAULT_PROGRAM_ADDRESS)], UPGRADEABLE_LOADER_ADDRESS);

/** The wallet's associated token account for a classic Token mint. */
export const findTokenAccountAddress = (wallet: Address, mint: Address): Promise<Address> =>
  derive([key(wallet), key(TOKEN_PROGRAM_ADDRESS), key(mint)], ASSOCIATED_TOKEN_PROGRAM_ADDRESS);
