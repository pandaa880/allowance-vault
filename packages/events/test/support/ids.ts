// Distinct, repeatable addresses and signatures: no key material is needed to read.
import {
  getAddressDecoder,
  getBase58Decoder,
  signature,
  type Address,
  type Signature,
} from '@solana/kit';

let counter = 0;

function bytes(length: number): Uint8Array {
  counter += 1;
  const out = new Uint8Array(length).fill(7);
  new DataView(out.buffer).setUint32(0, counter);
  return out;
}

export const newAddress = (): Address => getAddressDecoder().decode(bytes(32));
export const newSignature = (): Signature => signature(getBase58Decoder().decode(bytes(64)));
