// How the ledger names a claim that lives on chain (ADR 0018, part B). Not for workflow code: the
// sandbox has no Node APIs.
import { createHash } from 'node:crypto';

/** The first 128 bits of a hash of the address, marked as a version 8 UUID (RFC 9562). */
export function ledgerClaimId(address: string): string {
  const bytes = createHash('sha256').update(`allowance-vault:claim:${address}`).digest();
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x80, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString('hex', 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** One ledger scope per allowance and period. The program sets the period; we only read it. */
export const chainScope = (allowance: string, periodIndex: bigint): string =>
  `${allowance}:p${periodIndex}`;

/** As a string, so that Postgres can match the same scopes. */
export const CHAIN_SCOPE_PATTERN = '^([1-9A-HJ-NP-Za-km-z]{32,44}):p[0-9]+$';
const CHAIN_SCOPE = new RegExp(CHAIN_SCOPE_PATTERN);

/** The allowance of a chain scope; `null` for a scope of any other kind. */
export const parseChainScope = (scope: string): string | null =>
  CHAIN_SCOPE.exec(scope)?.[1] ?? null;
