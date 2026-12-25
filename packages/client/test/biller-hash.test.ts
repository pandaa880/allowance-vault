import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { billerHash } from '../src/index.js';

const SALT = new Uint8Array(32).map((_, index) => index);
const DETAILS = 'UPI:amma@okbank — 電気';

/** The ADR's formula, written again with another library. */
const independent = (salt: Uint8Array, details: string) =>
  createHash('sha256')
    .update('allowance-vault:biller:v1')
    .update(new Uint8Array([0]))
    .update(salt)
    .update(details, 'utf8')
    .digest('hex');

const hex = async (salt: Uint8Array, details: string) =>
  Buffer.from(await billerHash(salt, details)).toString('hex');

describe('billerHash', () => {
  it('matches the fixed vector', async () => {
    const expected = independent(SALT, DETAILS);

    expect(await hex(SALT, DETAILS)).toBe(expected);
    expect(expected).toBe('ef0f8d79fbea8cf45f10e2b658638b63b2165d117e86e6ce211003ddcf058a32');
  });

  it('differs for the same biller under another salt', async () => {
    expect(await hex(SALT, DETAILS)).not.toBe(await hex(new Uint8Array(32), DETAILS));
  });

  it.each([0, 31, 33])('refuses a salt of %i bytes', async (length) => {
    await expect(billerHash(new Uint8Array(length), DETAILS)).rejects.toThrow(RangeError);
  });

  it('refuses empty details', async () => {
    await expect(billerHash(SALT, '')).rejects.toThrow(RangeError);
  });

  it('refuses a lone surrogate, which UTF-8 would silently replace', async () => {
    await expect(billerHash(SALT, 'a\uD800')).rejects.toThrow(RangeError);
  });
});
