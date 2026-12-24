import { ID_PATTERN } from './ids.js';

/** A period is 30 days from the sender's first policy save (ADR 0015). */
export const PERIOD_MS = 30 * 24 * 60 * 60_000;

/** The longest sender id that still leaves room for `:p<index>` in the ledger's 128-byte scope. */
export const MAX_SENDER_ID_LENGTH = 120;

export const isSenderId = (senderId: string): boolean =>
  ID_PATTERN.test(senderId) && senderId.length <= MAX_SENDER_ID_LENGTH;

/** `anchor` and `now` are Unix ms from the database clock. */
export const periodAt = (now: number, anchor: number): string =>
  `p${Math.floor((now - anchor) / PERIOD_MS)}`;

export const scopeOf = (senderId: string, period: string): string => `${senderId}:${period}`;
