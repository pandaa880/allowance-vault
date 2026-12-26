import { isAddress, type Address } from '@solana/kit';
import * as z from 'zod/mini';

import type { Household } from '../../domain/household';
import { SEED_BYTES } from './demo-keys';

const storedAddress = z.custom<Address>((value) => typeof value === 'string' && isAddress(value));
const privateKey = z
  .instanceof(CryptoKey)
  .check(
    z.refine((key) => key.type === 'private' && !key.extractable, 'must be a non-extractable key'),
  );
const keyPair = z.strictObject({ publicKey: z.instanceof(CryptoKey), privateKey });

const senderKey = z.strictObject({ address: storedAddress, keyPair });
const linkableKey = z.extend(senderKey, {
  seed: z.instanceof(Uint8Array).check(z.refine((seed) => seed.length === SEED_BYTES)),
});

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
