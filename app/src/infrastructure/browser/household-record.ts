import { address } from '@solana/kit';
import * as z from 'zod/mini';

import type { Household } from '../../domain/household';

const storedAddress = z.pipe(
  z.string(),
  z.transform((value) => address(value)),
);
const privateKey = z
  .instanceof(CryptoKey)
  .check(
    z.refine((key) => key.type === 'private' && !key.extractable, 'must be a non-extractable key'),
  );
const keyPair = z.object({ publicKey: z.instanceof(CryptoKey), privateKey });

const senderKey = z.strictObject({ address: storedAddress, keyPair });
const linkableKey = z.extend(senderKey, { seed: z.instanceof(Uint8Array) });

/** What the browser's database holds. A sender seed has no field here, so none can be stored. */
export const householdRecord = z.strictObject({
  version: z.literal(1),
  sender: senderKey,
  family: linkableKey,
  guardian: linkableKey,
});
export type HouseholdRecord = z.infer<typeof householdRecord>;

export const householdOf = ({ sender, family, guardian }: HouseholdRecord): Household => ({
  sender: sender.address,
  family: family.address,
  guardian: guardian.address,
});
