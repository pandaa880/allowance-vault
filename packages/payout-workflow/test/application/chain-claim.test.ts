import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { chainScope, ledgerClaimId } from '../../src/application/chain-claim.js';

const ADDRESS = 'Vote111111111111111111111111111111111111111';
const OTHER = 'Stake11111111111111111111111111111111111111';

/** Every digit but the version (12) and the one holding the variant bits (16). */
const untouched = (hex: string): string => hex.slice(0, 12) + hex.slice(13, 16) + hex.slice(17, 32);

describe('ledgerClaimId', () => {
  it('is fixed for an address', () => {
    expect(ledgerClaimId(ADDRESS)).toBe('edd4fd0b-86f1-8ca2-8fbb-bb9f6db7137c');
  });

  it('is the first 128 bits of the hash, marked as a version 8 UUID', () => {
    const id = ledgerClaimId(ADDRESS);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const digest = createHash('sha256').update(`allowance-vault:claim:${ADDRESS}`).digest('hex');
    const hex = id.replaceAll('-', '');
    expect(untouched(hex)).toBe(untouched(digest));
  });

  it('differs for another address', () => {
    expect(ledgerClaimId(OTHER)).not.toBe(ledgerClaimId(ADDRESS));
  });
});

describe('chainScope', () => {
  it('names the allowance and the period', () => {
    expect(chainScope(ADDRESS, 7n)).toBe(`${ADDRESS}:p7`);
  });
});
