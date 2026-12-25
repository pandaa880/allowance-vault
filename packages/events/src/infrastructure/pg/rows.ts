// Rows are parsed, never trusted.
import { isAddress, isSignature, type Address, type Signature } from '@solana/kit';
import { z } from 'zod';
import type { TrackedAllowance, Cursor } from '../../application/ports.js';
import { allowanceOf, decodeEventData, type ChainEvent } from '../../domain/chain-events.js';

const addressColumn = z.custom<Address>((v) => typeof v === 'string' && isAddress(v));
const signatureColumn = z.custom<Signature>((v) => typeof v === 'string' && isSignature(v));
/** `numeric` arrives as text. */
const slotColumn = z
  .string()
  .regex(/^\d+$/)
  .transform((text) => BigInt(text));

export const lockRows = z.tuple([z.object({ done: z.boolean() })]);

export const clusterRows = z.array(z.object({ genesis_hash: z.string() }));

const allowanceRow = z
  .object({
    address: addressColumn,
    cursor_signature: signatureColumn.nullable(),
    cursor_slot: slotColumn.nullable(),
    trusted: z.boolean(),
    matched_at_ms: z.number().int().nullable(),
    age_ms: z.number().int().nullable(),
    tracked_age_ms: z.number().int(),
  })
  .transform((row) => {
    const { cursor_signature: signature, cursor_slot: slot } = row;
    const cursor: Cursor | null = signature === null || slot === null ? null : { signature, slot };
    return {
      address: row.address,
      cursor,
      trusted: row.trusted,
      matchedAt: row.matched_at_ms,
      ageMs: row.age_ms,
      trackedAgeMs: row.tracked_age_ms,
    } satisfies TrackedAllowance;
  });

export const allowanceRows = z.array(allowanceRow);

export const cursorRows = z.array(z.object({ signature: signatureColumn, slot: slotColumn }));

export const eventRows = z.array(
  z.object({
    signature: signatureColumn,
    outer_index: z.number().int(),
    inner_index: z.number().int(),
    allowance: addressColumn,
    slot: slotColumn,
    name: z.string(),
    data: z.instanceof(Uint8Array),
  }),
);

/** The stored bytes are decoded again, and must say what the columns say. */
export function toEvent(row: z.infer<typeof eventRows>[number]): ChainEvent {
  const bytes = new Uint8Array(row.data);
  const body = decodeEventData(bytes);
  if (body.name !== row.name || allowanceOf(body) !== row.allowance) {
    throw new Error(`the stored event of ${row.signature} does not match its bytes`);
  }
  const key = {
    signature: row.signature,
    outerIndex: row.outer_index,
    innerIndex: row.inner_index,
  };
  return { key, slot: row.slot, allowance: row.allowance, body, bytes };
}
