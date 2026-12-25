// A JSON-RPC node over the fake chain, reached through kit's own HTTP transport, so the real
// adapter parses every answer.
import {
  address,
  createSolanaRpc,
  getBase58Decoder,
  getBase64Decoder,
  type Address,
} from '@solana/kit';
import { vi } from 'vitest';
import { z } from 'zod';
import { createChainRpc } from '../../src/infrastructure/rpc/chain-rpc.js';
import type { FakeChain, FakeInstruction, FakeTransaction } from './fake-chain.js';
import { newAddress } from './ids.js';

export const GENESIS = newAddress();

const requestSchema = z.object({ method: z.string(), params: z.array(z.unknown()).default([]) });
const configSchema = z
  .object({
    commitment: z.string().optional(),
    before: z.string().optional(),
    limit: z.number().optional(),
    searchTransactionHistory: z.boolean().optional(),
  })
  .default({});

export interface Call {
  readonly method: string;
  readonly params: unknown[];
}

export class FakeNode {
  genesis: string = GENESIS;
  /** Transactions this node's history no longer, or does not yet, hold. */
  readonly hidden = new Set<string>();
  /** Listed, but `getTransaction` answers `null`. */
  readonly missing = new Set<string>();
  readonly calls: Call[] = [];
  /** Runs before each answer; may change the chain, wait, or throw as a broken node would. */
  before: (call: Call) => void | Promise<void> = () => undefined;
  /** May replace an answer's `result`. */
  answer: (call: Call, result: unknown) => unknown = (_call, result) => result;

  constructor(readonly chain: FakeChain) {}

  private listed(account: string, before: string | undefined, limit: number) {
    const newestFirst = this.chain.transactions
      .filter((tx) => tx.mentions.some((m) => m === account) && !this.hidden.has(tx.signature))
      .toReversed();
    const from =
      before === undefined ? 0 : newestFirst.findIndex((tx) => tx.signature === before) + 1;
    return newestFirst.slice(from, from + limit).map((tx) => ({
      signature: tx.signature,
      slot: Number(tx.slot),
      err: tx.err,
      memo: null,
      blockTime: null,
      confirmationStatus: 'finalized',
    }));
  }

  private find(signature: unknown): FakeTransaction | undefined {
    if (this.hidden.has(String(signature)) || this.missing.has(String(signature))) return undefined;
    return this.chain.transactions.find((tx) => tx.signature === signature);
  }

  private transaction(signature: unknown) {
    const tx = this.find(signature);
    return tx === undefined ? null : transactionJson(tx);
  }

  private account(key: unknown) {
    const found = this.chain.accounts.get(address(String(key)));
    if (found === undefined) return null;
    const data = [getBase64Decoder().decode(found.data), 'base64'];
    return {
      owner: found.owner,
      data,
      lamports: 1,
      executable: false,
      rentEpoch: 0,
      space: found.data.length,
    };
  }

  private status(signature: unknown) {
    const tx = this.find(signature);
    if (tx === undefined) return null;
    return {
      slot: Number(tx.slot),
      err: tx.err,
      confirmations: null,
      confirmationStatus: 'finalized',
    };
  }

  private result({ method, params }: Call): unknown {
    const context = { slot: Number(this.chain.slot) };
    switch (method) {
      case 'getGenesisHash':
        return this.genesis;
      case 'getSignaturesForAddress': {
        const config = configSchema.parse(params[1]);
        return this.listed(String(params[0]), config.before, config.limit ?? 1000);
      }
      case 'getTransaction':
        return this.transaction(params[0]);
      case 'getMultipleAccounts':
        return {
          context,
          value: z
            .array(z.string())
            .parse(params[0])
            .map((a) => this.account(a)),
        };
      case 'getSignatureStatuses':
        return {
          context,
          value: z
            .array(z.string())
            .parse(params[0])
            .map((s) => this.status(s)),
        };
      default:
        throw new Error(`the fake node has no ${method}`);
    }
  }

  async handle(body: string): Promise<Response> {
    const call = requestSchema.parse(JSON.parse(body));
    this.calls.push(call);
    await this.before(call);
    const result = this.answer(call, this.result(call));
    return Response.json({ jsonrpc: '2.0', id: '1', result });
  }

  /** Replaces `fetch` for this test and returns the real adapter in front of this node. */
  connect() {
    vi.stubGlobal('fetch', (_url: unknown, init: { body: string }) => this.handle(init.body));
    return createChainRpc(createSolanaRpc('http://node.invalid'));
  }
}

function transactionJson(tx: FakeTransaction) {
  const readonly: Address[] = [];
  const programs = [...tx.outer, ...tx.inner.flatMap((group) => group.instructions)].map(
    (instruction) => instruction.programId,
  );
  const stat = [...new Set([...tx.mentions, ...programs])].filter((a) => !tx.loaded.includes(a));
  const keys = [...stat, ...tx.loaded];
  const instruction = ({ programId, data }: FakeInstruction) => ({
    programIdIndex: keys.indexOf(programId),
    accounts: [0],
    data: getBase58Decoder().decode(data),
    stackHeight: 2,
  });
  return {
    slot: Number(tx.slot),
    blockTime: null,
    version: 0,
    transaction: {
      signatures: [tx.signature],
      message: {
        accountKeys: stat,
        instructions: tx.outer.map(instruction),
      },
    },
    meta: {
      err: tx.err,
      fee: 5000,
      logMessages: [] as string[],
      innerInstructions: tx.inner.map((group) => ({
        index: group.index,
        instructions: group.instructions.map(instruction),
      })),
      loadedAddresses: { writable: tx.loaded, readonly },
    },
  };
}
