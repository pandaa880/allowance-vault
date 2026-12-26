import {
  createKeyPairFromPrivateKeyBytes,
  generateKeyPair,
  getAddressFromPublicKey,
} from '@solana/kit';
import { describe, expect, it } from 'vitest';

import { createLinkableKey, createSenderKey } from '../../src/infrastructure/browser/demo-keys';
import { householdOf, householdRecord } from '../../src/infrastructure/browser/household-record';

const validRecord = async () => ({
  version: 1,
  sender: await createSenderKey(),
  family: await createLinkableKey(),
  guardian: await createLinkableKey(),
});

describe('demo keys', () => {
  it('makes a sender key that cannot be copied and has no seed', async () => {
    const key = await createSenderKey();
    expect(key.keyPair.privateKey.extractable).toBe(false);
    expect(Object.keys(key).toSorted()).toEqual(['address', 'keyPair']);
    await expect(crypto.subtle.exportKey('pkcs8', key.keyPair.privateKey)).rejects.toThrow(
      /extractable/i,
    );
  });

  it('keeps the seed that a person link will need', async () => {
    const { address, keyPair, seed } = await createLinkableKey();
    expect(keyPair.privateKey.extractable).toBe(false);
    const rebuilt = await createKeyPairFromPrivateKeyBytes(seed);
    expect(await getAddressFromPublicKey(rebuilt.publicKey)).toBe(address);
  });
});

describe('household record', () => {
  it('reads back what was written, as addresses only', async () => {
    const record = await validRecord();
    expect(householdOf(householdRecord.parse(record))).toEqual({
      sender: record.sender.address,
      family: record.family.address,
      guardian: record.guardian.address,
    });
  });

  it('refuses a stored seed of the sender', async () => {
    const record = await validRecord();
    const leaky = { ...record, sender: { ...record.sender, seed: new Uint8Array(32) } };
    expect(householdRecord.safeParse(leaky).success).toBe(false);
  });

  it('refuses a private key that scripts could copy', async () => {
    const record = await validRecord();
    const copyable = { ...record.sender, keyPair: await generateKeyPair(true) };
    expect(householdRecord.safeParse({ ...record, sender: copyable }).success).toBe(false);
  });

  it('refuses a record of a version it does not know', async () => {
    expect(householdRecord.safeParse({ ...(await validRecord()), version: 2 }).success).toBe(false);
  });

  it('refuses a seed hidden next to the key pair, a short seed and a bad address', async () => {
    const record = await validRecord();
    const { sender, family } = record;
    const hidden = { ...sender, keyPair: { ...sender.keyPair, seed: new Uint8Array(32) } };
    const broken = [
      { ...record, sender: hidden },
      { ...record, family: { ...family, seed: new Uint8Array(31) } },
      { ...record, sender: { ...sender, address: 'not-an-address' } },
    ];
    expect(broken.map((value) => householdRecord.safeParse(value).success)).toEqual([
      false,
      false,
      false,
    ]);
  });
});
