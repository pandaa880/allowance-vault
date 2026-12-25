// Turns what a node says about a failed transaction into the program's own named error.
import { isSolanaError, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, type Address } from '@solana/kit';
import { z } from 'zod';
import idl from '../idl/allowance_vault.json' with { type: 'json' };
import { ALLOWANCE_VAULT_PROGRAM_ADDRESS } from './generated/index.js';

export type TransactionFailure =
  | {
      readonly kind: 'program';
      readonly code: number;
      readonly name: string;
      readonly message: string;
      readonly instructionIndex: number;
    }
  /** Not one of this program's errors; `detail` is what the node said. */
  | { readonly kind: 'unknown'; readonly detail: string };

const programErrors = new Map(
  z
    .array(z.object({ code: z.number(), name: z.string(), msg: z.string() }))
    .parse(idl.errors)
    .map((error) => [error.code, error]),
);

// kit reads some of a node's integers as bigints.
const integer = z
  .union([z.number().int().nonnegative(), z.bigint().nonnegative()])
  .transform(Number);
const customErrorSchema = z.object({
  InstructionError: z.tuple([integer, z.object({ Custom: integer })]),
});

function customError(error: unknown): { index: number; code: number } | undefined {
  if (isSolanaError(error, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM)) {
    return { index: error.context.index, code: error.context.code };
  }
  const parsed = customErrorSchema.safeParse(error);
  if (!parsed.success) return undefined;
  const [index, { Custom: code }] = parsed.data.InstructionError;
  return { index, code };
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  const json = JSON.stringify(error, (_key, value: unknown) =>
    typeof value === 'bigint' ? value.toString() : value,
  );
  return json ?? 'no error given';
}

/** `programs` holds the program of each instruction, so another program's code is not misread. */
export function decodeTransactionFailure(
  error: unknown,
  programs: ReadonlyArray<Address>,
): TransactionFailure {
  const custom = customError(error);
  const known = custom && programErrors.get(custom.code);
  if (!custom || !known || programs[custom.index] !== ALLOWANCE_VAULT_PROGRAM_ADDRESS) {
    return { kind: 'unknown', detail: describe(error) };
  }
  return {
    kind: 'program',
    code: known.code,
    name: known.name,
    message: known.msg,
    instructionIndex: custom.index,
  };
}
