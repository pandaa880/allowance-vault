// Fixes the compute limit, the price and the blockhash. Signing is the caller's next step.
import {
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  isWritableRole,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
} from '@solana/kit';
import { decodeTransactionFailure, type TransactionFailure } from '../errors.js';
import {
  getComputeUnitLimitInstruction,
  getComputeUnitPriceInstruction,
} from './compute-budget.js';
import { computeUnitLimit, priorityFeeLamports, unitPrice } from './fees.js';
import type { BlockhashLifetime, PrepareRpc } from './ports.js';

const DEFAULT_MARGIN_PERCENT = 20;
const MOST_COMPUTE_UNITS = 1_400_000;
/** The node replaces it before simulating. */
const PLACEHOLDER: BlockhashLifetime = {
  blockhash: blockhash('11111111111111111111111111111111'),
  lastValidBlockHeight: 0n,
};

export interface PrepareInput {
  readonly rpc: PrepareRpc;
  /** An address, not a signer. It can differ from the sender. */
  readonly feePayer: Address;
  readonly instructions: ReadonlyArray<Instruction>;
  /** The most the whole priority fee may cost. */
  readonly maxPriorityFeeLamports: bigint;
  readonly computeUnitMarginPercent?: number;
  readonly signal?: AbortSignal;
}

function buildMessage(
  input: PrepareInput,
  budget: { readonly units: number; readonly price: bigint },
  lifetime: BlockhashLifetime,
) {
  return pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(input.feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) =>
      appendTransactionMessageInstructions(
        [
          getComputeUnitLimitInstruction(budget.units),
          getComputeUnitPriceInstruction(budget.price),
          ...input.instructions,
        ],
        m,
      ),
  );
}

export type PreparedMessage = ReturnType<typeof buildMessage>;

export type PrepareResult =
  | {
      readonly ok: true;
      /** Unsigned. Attach the signers with `addSignersToTransactionMessage`, then sign. */
      readonly message: PreparedMessage;
      readonly computeUnitLimit: number;
      readonly microLamportsPerUnit: bigint;
      readonly priorityFeeLamports: bigint;
    }
  | {
      readonly ok: false;
      readonly failure: TransactionFailure;
      readonly logs: ReadonlyArray<string>;
    };

function writableAccounts(input: PrepareInput): Address[] {
  const written = input.instructions
    .flatMap((instruction) => instruction.accounts ?? [])
    .filter((account) => isWritableRole(account.role))
    .map((account) => account.address);
  // The node takes at most 128 addresses, far more than one transaction can write.
  return [...new Set([input.feePayer, ...written])].slice(0, 128);
}

/** Simulates with the largest limit, so the simulation cannot run out of units. */
async function simulate(input: PrepareInput) {
  const message = buildMessage(input, { units: MOST_COMPUTE_UNITS, price: 0n }, PLACEHOLDER);
  const wire = getBase64EncodedWireTransaction(compileTransaction(message));
  const simulation = await input.rpc.simulate(wire, input.signal);
  const programs = message.instructions.map((instruction) => instruction.programAddress);
  return { ...simulation, programs };
}

export async function prepare(input: PrepareInput): Promise<PrepareResult> {
  const { error, logs, programs, unitsConsumed } = await simulate(input);
  if (error !== null) {
    return { ok: false, failure: decodeTransactionFailure(error, programs), logs };
  }
  if (unitsConsumed === undefined) {
    throw new Error('the node did not say how many compute units the simulation used');
  }
  const units = computeUnitLimit(
    unitsConsumed,
    input.computeUnitMarginPercent ?? DEFAULT_MARGIN_PERCENT,
  );
  const fees = await input.rpc.getRecentPriorityFees(writableAccounts(input), input.signal);
  const price = unitPrice(fees, units, input.maxPriorityFeeLamports);
  const lifetime = await input.rpc.getLatestBlockhash(input.signal);
  return {
    ok: true,
    message: buildMessage(input, { units, price }, lifetime),
    computeUnitLimit: units,
    microLamportsPerUnit: price,
    priorityFeeLamports: priorityFeeLamports(price, units),
  };
}
