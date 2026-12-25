// Accounts are decoded with the generated client, after the owner and the discriminator.
import {
  ALLOWANCE_DISCRIMINATOR,
  ALLOWANCE_VAULT_PROGRAM_ADDRESS,
  CLAIM_DISCRIMINATOR,
  getAllowanceDecoder,
  getClaimDecoder,
  getRouteDecoder,
  ROUTE_DISCRIMINATOR,
  type Allowance,
  type Claim,
  type Route,
} from '@allowance-vault/client';
import { containsBytes, type Decoder, type ReadonlyUint8Array } from '@solana/kit';
import type { RawAccount } from './ports.js';

export type Decoded<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly reason: 'foreign_owner' | 'wrong_type' };

function decodeOurs<T>(
  account: RawAccount,
  discriminator: ReadonlyUint8Array,
  decoder: Decoder<T>,
): Decoded<T> {
  if (account.owner !== ALLOWANCE_VAULT_PROGRAM_ADDRESS) {
    return { ok: false, reason: 'foreign_owner' };
  }
  if (!containsBytes(account.data, discriminator, 0)) return { ok: false, reason: 'wrong_type' };
  try {
    return { ok: true, data: decoder.decode(account.data) };
  } catch {
    return { ok: false, reason: 'wrong_type' };
  }
}

export const decodeAllowance = (account: RawAccount): Decoded<Allowance> =>
  decodeOurs(account, ALLOWANCE_DISCRIMINATOR, getAllowanceDecoder());

export const decodeClaim = (account: RawAccount): Decoded<Claim> =>
  decodeOurs(account, CLAIM_DISCRIMINATOR, getClaimDecoder());

export const decodeRoute = (account: RawAccount): Decoded<Route> =>
  decodeOurs(account, ROUTE_DISCRIMINATOR, getRouteDecoder());
