// Bounds on the settings, so a typing mistake cannot empty the key.
import { z } from 'zod';

const between = (least: bigint, most: bigint) => z.bigint().min(least).max(most);

export const sponsorLimits = z.strictObject({
  /** For one transaction, on top of the signature fees. At most 0.0001 SOL. */
  maxPriorityFeeLamports: between(0n, 100_000n),
  gift: z.strictObject({
    /** At most 0.05 SOL, a tenth of what the key may hold (ADR 0020). */
    lamports: between(1n, 50_000_000n),
    /** At most 10,000 test dollars. */
    tokens: between(1n, 10_000_000_000n),
  }),
});

export type SponsorLimits = z.infer<typeof sponsorLimits>;
