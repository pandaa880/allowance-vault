// What a claim stores in place of the payee's details (ADR 0018).
import type { ReadonlyUint8Array } from '@solana/kit';

const DOMAIN = 'allowance-vault:biller:v1\0';
const SALT_BYTES = 32;

/**
 * `sha256(domain + 0x00 + salt + details)`, with the details as UTF-8. The salt has a fixed
 * length, so no two pairs give the same input. Errors never carry the details.
 */
export async function billerHash(salt: ReadonlyUint8Array, details: string): Promise<Uint8Array> {
  if (salt.length !== SALT_BYTES) throw new RangeError(`the salt must be ${SALT_BYTES} bytes`);
  if (details.length === 0) throw new RangeError('the payee details must not be empty');
  // UTF-8 replaces a lone surrogate, which would give two texts one hash.
  if (!details.isWellFormed()) throw new RangeError('the payee details are not valid text');
  const encoder = new TextEncoder();
  const input = new Uint8Array([...encoder.encode(DOMAIN), ...salt, ...encoder.encode(details)]);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', input));
}
