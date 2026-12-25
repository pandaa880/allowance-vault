import {
  AccountRole,
  address,
  addSignersToTransactionMessage,
  blockhash,
  generateKeyPairSigner,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
} from '@solana/kit';
import { describe, expect, it } from 'vitest';
import { ALLOWANCE_VAULT_PROGRAM_ADDRESS } from '../src/generated/index.js';
import { getComputeUnitLimitInstruction } from '../src/landing/compute-budget.js';
import type { PrepareRpc, Simulation } from '../src/landing/ports.js';
import { prepare } from '../src/landing/prepare.js';

const WRITTEN = address('Vote111111111111111111111111111111111111111');
const READ = address('Stake11111111111111111111111111111111111111');

class FakePrepareRpc implements PrepareRpc {
  simulation: Simulation = { unitsConsumed: 10_000n, error: null, logs: [] };
  fees: bigint[] = [5n];
  readonly calls: string[] = [];
  feeAccounts: ReadonlyArray<Address> = [];

  async simulate(): Promise<Simulation> {
    this.calls.push('simulate');
    return this.simulation;
  }

  async getRecentPriorityFees(accounts: ReadonlyArray<Address>): Promise<bigint[]> {
    this.calls.push('fees');
    this.feeAccounts = accounts;
    return this.fees;
  }

  async getLatestBlockhash() {
    this.calls.push('blockhash');
    return {
      blockhash: blockhash('4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM'),
      lastValidBlockHeight: 321n,
      contextSlot: 654n,
    };
  }
}

const instruction: Instruction = {
  programAddress: ALLOWANCE_VAULT_PROGRAM_ADDRESS,
  accounts: [
    { address: WRITTEN, role: AccountRole.WRITABLE },
    { address: READ, role: AccountRole.READONLY },
  ],
};

async function prepared(rpc: FakePrepareRpc, feePayer: Address) {
  return prepare({ rpc, feePayer, instructions: [instruction], maxPriorityFeeLamports: 1000n });
}

describe('prepare', () => {
  it('sets the limit, the price and the blockhash, and leaves signing to the caller', async () => {
    const rpc = new FakePrepareRpc();
    const feePayer = await generateKeyPairSigner();

    const result = await prepared(rpc, feePayer.address);

    if (!result.ok) throw new Error('should prepare');
    expect(result).toMatchObject({
      computeUnitLimit: 12_000,
      microLamportsPerUnit: 5n,
      priorityFeeLamports: 1n,
      blockhashSlot: 654n,
    });
    expect(result.message.lifetimeConstraint.lastValidBlockHeight).toBe(321n);
    expect(result.message.feePayer).toEqual({ address: feePayer.address });
    expect(result.message.instructions.map((i) => i.data?.[0])).toEqual([2, 3, undefined]);
    // The blockhash is taken last, so it is as fresh as it can be.
    expect(rpc.calls).toEqual(['simulate', 'fees', 'blockhash']);

    const signed = await signTransactionMessageWithSigners(
      addSignersToTransactionMessage([feePayer], result.message),
    );
    expect(signed.signatures[feePayer.address]).toBeTruthy();
  });

  it('asks for the recent fees of the written accounts only', async () => {
    const rpc = new FakePrepareRpc();
    const feePayer = (await generateKeyPairSigner()).address;

    await prepared(rpc, feePayer);

    expect(rpc.feeAccounts).toEqual([feePayer, WRITTEN]);
  });

  it('reports a failed simulation as the named error and fetches nothing else', async () => {
    const rpc = new FakePrepareRpc();
    rpc.simulation = {
      unitsConsumed: 900n,
      error: { InstructionError: [2, { Custom: 6033 }] },
      logs: ['Program log: refused'],
    };

    const result = await prepared(rpc, (await generateKeyPairSigner()).address);

    expect(result).toMatchObject({
      ok: false,
      failure: { kind: 'program', name: 'CapExceeded' },
      logs: ['Program log: refused'],
    });
    expect(rpc.calls).toEqual(['simulate']);
  });

  it('fails loudly when the node does not say how many units were used', async () => {
    const rpc = new FakePrepareRpc();
    rpc.simulation = { unitsConsumed: undefined, error: null, logs: [] };

    await expect(prepared(rpc, (await generateKeyPairSigner()).address)).rejects.toThrow(/units/);
  });

  it.each([
    ['a negative margin', { computeUnitMarginPercent: -1 }],
    ['a fractional margin', { computeUnitMarginPercent: 2.5 }],
    ['a negative fee cap', { maxPriorityFeeLamports: -1n }],
    [
      'a compute budget instruction of its own',
      { instructions: [getComputeUnitLimitInstruction(5000)] },
    ],
  ])('refuses %s before calling the node', async (_name, change) => {
    const rpc = new FakePrepareRpc();
    const feePayer = (await generateKeyPairSigner()).address;
    const input = {
      rpc,
      feePayer,
      instructions: [instruction],
      maxPriorityFeeLamports: 1000n,
      ...change,
    };

    await expect(prepare(input)).rejects.toThrow(/margin|cap|compute budget/);
    expect(rpc.calls).toEqual([]);
  });

  it('refuses a simulation that used no units', async () => {
    const rpc = new FakePrepareRpc();
    rpc.simulation = { unitsConsumed: 0n, error: null, logs: [] };

    await expect(prepared(rpc, (await generateKeyPairSigner()).address)).rejects.toThrow(/units/);
  });
});
