import { generateKeyPairSync } from 'node:crypto';

const last32 = (key: Buffer) => [...key.subarray(key.length - 32)];

/** A throwaway key in the CLI's format: the 32-byte seed, then the public key. */
export function newKeyBytes(): number[] {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = last32(privateKey.export({ type: 'pkcs8', format: 'der' }));
  return [...seed, ...last32(publicKey.export({ type: 'spki', format: 'der' }))];
}
