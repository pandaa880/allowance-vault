import type { Address } from '@solana/kit';

const SHOWN = 4;

/** First and last characters: enough to compare two addresses by eye, not enough to trust one. */
export const shortAddress = (address: Address): string =>
  `${address.slice(0, SHOWN)}…${address.slice(-SHOWN)}`;
