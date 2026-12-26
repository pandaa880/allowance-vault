import { findEventAuthorityAddress } from '@allowance-vault/client';
import {
  assertIsFullySignedTransaction,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  signatureBytes,
  verifySignature,
  type KeyPairSigner,
  type ReadonlyUint8Array,
} from '@solana/kit';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { coSign, type Simulate } from '../src/index.js';
import { budget, wire } from './support/transactions.js';
import { createWorld, type World } from './support/vault-instructions.js';

let world: World;
beforeAll(async () => {
  world = await createWorld();
});

const works = () => vi.fn<Simulate>(async () => true);
const asked = (bytes: ReadonlyUint8Array, simulate: Simulate = works()) =>
  coSign(
    {
      sponsor: world.sponsor,
      rules: { mint: world.mint, maxPriorityFeeLamports: 10_000n },
      simulate,
    },
    bytes,
  );
const request = async (...signers: KeyPairSigner[]) =>
  wire(world.sponsor.address, [...budget(), await world.requestClaim()], signers);

describe('the sponsor signs', () => {
  it('adds its own signature and changes nothing else', async () => {
    const before = await request(world.family);
    const result = await asked(before);
    if (!result.ok) throw new Error(result.reason);

    const sent = getTransactionDecoder().decode(before);
    const signed = getTransactionDecoder().decode(result.wire);
    assertIsFullySignedTransaction(signed);
    expect(signed.messageBytes).toEqual(sent.messageBytes);
    expect(signed.signatures[world.family.address]).toEqual(sent.signatures[world.family.address]);
    const key = await getPublicKeyFromAddress(world.sponsor.address);
    const own = signatureBytes(signed.signatures[world.sponsor.address] ?? new Uint8Array());
    expect(await verifySignature(key, own, signed.messageBytes)).toBe(true);
  });

  it('gives the same bytes when asked again, so a lost answer costs nothing', async () => {
    const bytes = await request(world.family);
    expect(await asked(bytes)).toEqual(await asked(bytes));
  });
});

it('simulates exactly the bytes it was given, for whoever asked', async () => {
  const simulate = works();
  const bytes = await request(world.family);
  const { signal } = new AbortController();
  const rules = { mint: world.mint, maxPriorityFeeLamports: 10_000n };
  await coSign({ sponsor: world.sponsor, rules, simulate }, bytes, signal);
  expect(simulate).toHaveBeenCalledExactlyOnceWith(bytes, signal);
});

it('writes over whatever a stranger put in the place of its signature', async () => {
  const bytes = await request(world.family);
  const garbage = new Uint8Array(bytes).fill(9, 1, 1 + 64);
  expect(await asked(garbage)).toEqual(await asked(bytes));
});

describe('the sponsor refuses', () => {
  it('a missing signature, without asking the node', async () => {
    const simulate = works();
    expect(await asked(await request(), simulate)).toEqual({ ok: false, reason: 'not_signed' });
    expect(simulate).not.toHaveBeenCalled();
  });

  it('attack: a transaction changed after the family signed it', async () => {
    const bytes = await request(world.family);
    // The last bytes of the message are the claim's data: another biller hash.
    const changed = bytes.with(bytes.length - 2, 9);
    expect(await asked(changed)).toEqual({ ok: false, reason: 'not_signed' });
  });

  it('a signer that is not a public key', async () => {
    // Derived addresses are chosen to lie off the curve, so nobody can sign for them.
    const nobody = await findEventAuthorityAddress();
    const claim = await world.requestClaim();
    const accounts = claim.accounts.map(({ address, role }) => ({
      address: address === world.family.address ? nobody : address,
      role,
    }));
    const bytes = await wire(world.sponsor.address, [...budget(), { ...claim, accounts }]);
    const signed = bytes.fill(1, 1 + 64, 1 + 2 * 64);
    expect(await asked(signed)).toEqual({ ok: false, reason: 'not_signed' });
  });

  it('a transaction that breaks a rule, without asking the node', async () => {
    const simulate = works();
    const bytes = await wire(world.sponsor.address, [...budget(), await world.fund(world.sponsor)]);
    const refused = { ok: false, reason: 'sponsor_in_instruction' };
    expect(await asked(bytes, simulate)).toEqual(refused);
    expect(simulate).not.toHaveBeenCalled();
  });

  it('a transaction that would fail, and one the node says nothing about', async () => {
    const bytes = await request(world.family);
    expect(await asked(bytes, async () => false)).toEqual({ ok: false, reason: 'would_fail' });
    await expect(asked(bytes, () => Promise.reject(new Error('no answer')))).rejects.toThrow(
      'no answer',
    );
  });
});
