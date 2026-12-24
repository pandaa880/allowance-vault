/** What the CLI prints. Stored text is never written to a terminal as it is. */
import type { ListedClaim } from './application/claim-list.js';

/** Control and format characters (ANSI escapes, bidi overrides, zero width) and line breaks. */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

const escapeUnits = (char: string): string =>
  Array.from(
    { length: char.length },
    (_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, '0')}`,
  ).join('');

export const safeText = (text: string): string => text.replace(UNSAFE, escapeUnits);

/**
 * Amounts become digit strings. JSON escapes line breaks inside strings, so every real line break
 * left is layout; the rest is escaped the JSON way and reads back unchanged.
 */
export const toSafeJson = (value: unknown): string =>
  JSON.stringify(
    value,
    (_key, item: unknown) => (typeof item === 'bigint' ? item.toString() : item),
    2,
  )
    .split('\n')
    .map(safeText)
    .join('\n');

const minutes = (ms: number): string => `${Math.floor(ms / 60_000)}m`;

const claimLine = (claim: ListedClaim): string =>
  [
    claim.health.padEnd(6),
    claim.state.padEnd(14),
    `age ${minutes(claim.ageMs)}`,
    `amount ${claim.amount}`,
    `proposal ${claim.proposalId}`,
    `claim ${claim.claimId}`,
    `to ${safeText(claim.recipientName ?? '-')}`,
  ].join('  ');

export const claimsText = (claims: readonly ListedClaim[]): string =>
  claims.length ? claims.map(claimLine).join('\n') : 'no claims';
