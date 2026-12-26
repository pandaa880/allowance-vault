import {
  createKeyPairFromPrivateKeyBytes,
  generateKeyPair,
  getAddressFromPublicKey,
  type Address,
} from '@solana/kit';

export const SEED_BYTES = 32;

type DemoKey = { readonly address: Address; readonly keyPair: CryptoKeyPair };
type LinkableDemoKey = DemoKey & { readonly seed: Uint8Array<ArrayBuffer> };

const withAddress = async (keyPair: CryptoKeyPair): Promise<DemoKey> => ({
  address: await getAddressFromPublicKey(keyPair.publicKey),
  keyPair,
});

/** A key that no script can copy, ours included. */
export async function createSenderKey(): Promise<DemoKey> {
  return withAddress(await generateKeyPair(false));
}

/** A key whose seed is kept as well, because a person link carries it (ADR 0020). */
export async function createLinkableKey(): Promise<LinkableDemoKey> {
  const seed = crypto.getRandomValues(new Uint8Array(SEED_BYTES));
  const key = await withAddress(await createKeyPairFromPrivateKeyBytes(seed, false));
  return { ...key, seed };
}

/** Older browsers lack Ed25519; the demo then stops rather than keep a copyable key. */
export async function supportsDemoKeys(): Promise<boolean> {
  if (!globalThis.isSecureContext || !globalThis.indexedDB) return false;
  try {
    await Promise.all([createSenderKey(), createLinkableKey()]);
    return true;
  } catch {
    return false;
  }
}
