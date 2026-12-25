import { address, getAddressEncoder, getProgramDerivedAddress, type Address } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import * as addresses from '../src/addresses.js';
import { ALLOWANCE_VAULT_PROGRAM_ADDRESS } from '../src/generated/index.js';

const SENDER = address('Vote111111111111111111111111111111111111111');
const ALLOWANCE = address('Stake11111111111111111111111111111111111111');
const bytes = (text: string) => new TextEncoder().encode(text);
const key = (value: Address) => getAddressEncoder().encode(value);

async function derived(seeds: Parameters<typeof getProgramDerivedAddress>[0]['seeds']) {
  const [pda] = await getProgramDerivedAddress({
    programAddress: ALLOWANCE_VAULT_PROGRAM_ADDRESS,
    seeds,
  });
  return pda;
}

// The seeds are written out here from the program's source, apart from the code under test.
describe('program addresses', () => {
  it('derives an allowance from its sender and a little-endian id', async () => {
    const id = new Uint8Array([2, 1, 0, 0, 0, 0, 0, 0]);

    expect(await addresses.findAllowanceAddress(SENDER, 258n)).toBe(
      await derived([bytes('allowance'), key(SENDER), id]),
    );
  });

  it('derives the accounts that hang off an allowance', async () => {
    expect(await addresses.findVaultAddress(ALLOWANCE)).toBe(
      await derived([bytes('vault'), key(ALLOWANCE)]),
    );
    expect(await addresses.findRentReserveAddress(ALLOWANCE)).toBe(
      await derived([bytes('rent'), key(ALLOWANCE)]),
    );
    expect(await addresses.findPendingChangeAddress(ALLOWANCE)).toBe(
      await derived([bytes('change'), key(ALLOWANCE)]),
    );
    expect(await addresses.findRouteAddress(ALLOWANCE, 3)).toBe(
      await derived([bytes('route'), key(ALLOWANCE), new Uint8Array([3])]),
    );
    expect(await addresses.findClaimAddress(ALLOWANCE, 5n)).toBe(
      await derived([bytes('claim'), key(ALLOWANCE), new Uint8Array([5, 0, 0, 0, 0, 0, 0, 0])]),
    );
  });

  it('derives the program-wide accounts', async () => {
    expect(await addresses.findConfigAddress()).toBe(await derived([bytes('config')]));
    expect(await addresses.findEventAuthorityAddress()).toBe(
      await derived([bytes('__event_authority')]),
    );
  });

  it('derives the program data account under the upgradeable loader', async () => {
    const [expected] = await getProgramDerivedAddress({
      programAddress: address('BPFLoaderUpgradeab1e11111111111111111111111'),
      seeds: [key(ALLOWANCE_VAULT_PROGRAM_ADDRESS)],
    });

    expect(await addresses.findProgramDataAddress()).toBe(expected);
  });

  it("derives a wallet's token account from the wallet, the token program and the mint", async () => {
    const [expected] = await getProgramDerivedAddress({
      programAddress: address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'),
      seeds: [
        key(SENDER),
        key(address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')),
        key(ALLOWANCE),
      ],
    });

    expect(await addresses.findTokenAccountAddress(SENDER, ALLOWANCE)).toBe(expected);
  });

  it.each([-1, 256, 1.5])('refuses route number %s', async (number) => {
    await expect(addresses.findRouteAddress(ALLOWANCE, number)).rejects.toThrow(/range|whole/);
  });
});
