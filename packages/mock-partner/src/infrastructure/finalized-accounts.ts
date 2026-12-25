// The partner's only read of the chain: finalized, and parsed, since kit does not check answers.
import {
  getBase64Encoder,
  isAddress,
  type Address,
  type GetMultipleAccountsApi,
  type Rpc,
} from '@solana/kit';
import { z } from 'zod';
import type { FinalizedAccounts } from '../application/ports.js';

const DEFAULT_TIMEOUT_MS = 10_000;

const answerSchema = z.object({
  context: z.object({ slot: z.bigint().nonnegative() }),
  value: z.array(
    z
      .object({
        owner: z.custom<Address>((value) => typeof value === 'string' && isAddress(value)),
        data: z.tuple([z.string(), z.literal('base64')]),
      })
      .nullable(),
  ),
});

/** `rpc` must reach one node, not a load balancer. A call that takes too long throws. */
export function createFinalizedAccounts(
  rpc: Rpc<GetMultipleAccountsApi>,
  { requestTimeoutMs = DEFAULT_TIMEOUT_MS }: { readonly requestTimeoutMs?: number } = {},
): FinalizedAccounts {
  return {
    async read(addresses, { minContextSlot }, signal) {
      const timeout = AbortSignal.timeout(requestTimeoutMs);
      const answer = await rpc
        .getMultipleAccounts([...addresses], {
          commitment: 'finalized',
          encoding: 'base64',
          ...(minContextSlot !== undefined && { minContextSlot }),
        })
        .send({ abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      const { context, value } = answerSchema.parse(answer);
      if (value.length !== addresses.length) {
        throw new Error('not one answer for each account asked for');
      }
      if (minContextSlot !== undefined && context.slot < minContextSlot) {
        throw new Error('accounts from an older slot than asked for');
      }
      const accounts = value.map(
        (found) =>
          found && {
            owner: found.owner,
            data: new Uint8Array(getBase64Encoder().encode(found.data[0])),
          },
      );
      return { slot: context.slot, accounts };
    },
  };
}
