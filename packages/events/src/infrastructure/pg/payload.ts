// An event's fields as JSON, for people and queries. Amounts and other u64 become strings.
import { isOption, unwrapOption } from '@solana/kit';
import type { ChainEventBody } from '../../domain/chain-events.js';

function toJson(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex');
  if (isOption(value)) return toJson(unwrapOption(value));
  return value;
}

export const toPayload = ({ data }: ChainEventBody): string =>
  JSON.stringify(
    Object.fromEntries(Object.entries(data).map(([key, value]) => [key, toJson(value)])),
  );
