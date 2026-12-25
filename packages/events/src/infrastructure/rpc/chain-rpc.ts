// The only file that knows kit's RPC here. Everything is asked at `finalized` and parsed: kit does
// not check answers, and a missing field must count as no answer.
import {
  getBase58Encoder,
  getBase64Encoder,
  isAddress,
  isSignature,
  type Address,
  type GetGenesisHashApi,
  type GetMultipleAccountsApi,
  type GetSignaturesForAddressApi,
  type GetSignatureStatusesApi,
  type GetTransactionApi,
  type Rpc,
  type Signature,
} from '@solana/kit';
import { z } from 'zod';
import type { ChainRpc } from '../../application/ports.js';
import type { ChainTransaction } from '../../domain/chain-events.js';
import { NodeAnswerError } from '../../domain/errors.js';

export type ChainApi = GetGenesisHashApi &
  GetMultipleAccountsApi &
  GetSignaturesForAddressApi &
  GetSignatureStatusesApi &
  GetTransactionApi;

export interface ChainRpcOptions {
  /** A call that takes longer counts as no answer. */
  readonly requestTimeoutMs: number;
}

const DEFAULT_OPTIONS: ChainRpcOptions = { requestTimeoutMs: 10_000 };
/** The newest we know how to read; a newer one stops the reader. */
const MAX_TRANSACTION_VERSION = 1;

const count = z.bigint().nonnegative();
const index = z.number().int().nonnegative();
const addressSchema = z.custom<Address>((value) => typeof value === 'string' && isAddress(value));
const signatureSchema = z.custom<Signature>(
  (value) => typeof value === 'string' && isSignature(value),
);
/** Present, even when it is `null`, and nothing that could pass for a failure by mistake. */
const errorField = z.union([
  z.null(),
  z.string().regex(/\S/),
  z.record(z.string(), z.unknown()).refine((error) => Object.keys(error).length > 0),
]);
const base58Data = z
  .string()
  .regex(/^[1-9A-HJ-NP-Za-km-z]*$/)
  .transform((text) => new Uint8Array(getBase58Encoder().encode(text)));
const base64Data = z
  .string()
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)
  .transform((text) => new Uint8Array(getBase64Encoder().encode(text)));

const signaturesSchema = z.array(
  z.object({
    signature: signatureSchema,
    slot: count,
    err: errorField,
    confirmationStatus: z.literal('finalized'),
  }),
);

const transactionSchema = z
  .object({
    slot: count,
    transaction: z.object({
      signatures: z.tuple([signatureSchema], signatureSchema),
      message: z.object({
        accountKeys: z.array(addressSchema),
        instructions: z.array(z.unknown()),
      }),
    }),
    meta: z.object({
      err: errorField,
      innerInstructions: z
        .array(
          z.object({
            index,
            instructions: z.array(z.object({ programIdIndex: index, data: base58Data })),
          }),
        )
        .nullish(),
      loadedAddresses: z
        .object({
          writable: z.array(addressSchema),
          readonly: z.array(addressSchema),
        })
        .nullish(),
    }),
  })
  .nullable();

const accountsSchema = z.object({
  context: z.object({ slot: count }),
  value: z.array(
    z.object({ owner: addressSchema, data: z.tuple([base64Data, z.literal('base64')]) }).nullable(),
  ),
});

const statusSchema = z.object({
  context: z.object({ slot: count }),
  value: z.tuple([
    z
      .object({
        slot: count,
        confirmationStatus: z.enum(['processed', 'confirmed', 'finalized']).nullable(),
        err: errorField,
      })
      .nullable(),
  ]),
});

function parse<T>(schema: z.ZodType<T>, answer: unknown, method: string): T {
  const parsed = schema.safeParse(answer);
  if (!parsed.success) {
    throw new NodeAnswerError(`unusable answer to ${method}`, { cause: parsed.error });
  }
  return parsed.data;
}

/** Resolves every program index against the written keys, then the loaded ones. */
function toTransaction(
  signature: Signature,
  found: NonNullable<z.infer<typeof transactionSchema>>,
): ChainTransaction {
  const { slot, transaction, meta } = found;
  if (transaction.signatures[0] !== signature) {
    throw new NodeAnswerError('the node answered with another transaction');
  }
  // One that failed before it ran has no record of inner calls, and anyone can send one that names
  // an allowance. A failed one has no events, so it is passed whatever it lacks.
  if (meta.err !== null) return { signature, slot, failed: true, inner: [] };
  // Here a missing record means the node does not keep inner calls, where every event is.
  if (!meta.innerInstructions || !meta.loadedAddresses) {
    throw new NodeAnswerError('a transaction without its inner calls or loaded addresses');
  }
  const { accountKeys, instructions } = transaction.message;
  const { writable, readonly } = meta.loadedAddresses;
  const keys = [...accountKeys, ...writable, ...readonly];
  const inner = meta.innerInstructions.map((group) => {
    if (group.index >= instructions.length) {
      throw new NodeAnswerError('inner instructions of an instruction that is not there');
    }
    const calls = group.instructions.map(({ programIdIndex, data }) => {
      const programId = keys[programIdIndex];
      if (programId === undefined) throw new NodeAnswerError('a program that is not in the keys');
      return { programId, data };
    });
    return { outerIndex: group.index, instructions: calls };
  });
  return { signature, slot, failed: false, inner };
}

/** Give one node, one that keeps transaction history, and not a load balancer. */
export function createChainRpc(
  rpc: Rpc<ChainApi>,
  options: ChainRpcOptions = DEFAULT_OPTIONS,
): ChainRpc {
  const limited = (signal?: AbortSignal) => {
    const timeout = AbortSignal.timeout(options.requestTimeoutMs);
    return { abortSignal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]) };
  };

  return {
    async getGenesisHash(signal) {
      const answer = await rpc.getGenesisHash().send(limited(signal));
      return parse(addressSchema, answer, 'getGenesisHash');
    },

    async getSignatures(address, { before, limit }, signal) {
      const answer = await rpc
        .getSignaturesForAddress(address, {
          commitment: 'finalized',
          limit,
          ...(before !== undefined && { before }),
        })
        .send(limited(signal));
      return parse(signaturesSchema, answer, 'getSignaturesForAddress').map(
        ({ signature, slot, err }) => ({ signature, slot, failed: err !== null }),
      );
    },

    async getTransaction(signature, signal) {
      const answer = await rpc
        .getTransaction(signature, {
          commitment: 'finalized',
          encoding: 'json',
          maxSupportedTransactionVersion: MAX_TRANSACTION_VERSION,
        })
        .send(limited(signal));
      const found = parse(transactionSchema, answer, 'getTransaction');
      return found === null ? null : toTransaction(signature, found);
    },

    async getAccounts(addresses, { minContextSlot }, signal) {
      const answer = await rpc
        .getMultipleAccounts(addresses, {
          commitment: 'finalized',
          encoding: 'base64',
          ...(minContextSlot !== undefined && { minContextSlot }),
        })
        .send(limited(signal));
      const { context, value } = parse(accountsSchema, answer, 'getMultipleAccounts');
      if (value.length !== addresses.length) {
        throw new NodeAnswerError('not one answer for each account asked for');
      }
      if (minContextSlot !== undefined && context.slot < minContextSlot) {
        throw new NodeAnswerError('accounts from an older slot than asked for');
      }
      const accounts = value.map((found) => found && { owner: found.owner, data: found.data[0] });
      return { slot: context.slot, accounts };
    },

    async getSignatureStatus(signature, signal) {
      const answer = await rpc
        .getSignatureStatuses([signature], { searchTransactionHistory: true })
        .send(limited(signal));
      const {
        context,
        value: [found],
      } = parse(statusSchema, answer, 'getSignatureStatuses');
      const status = found && {
        slot: found.slot,
        finalized: found.confirmationStatus === 'finalized',
      };
      return { contextSlot: context.slot, status };
    },
  };
}
