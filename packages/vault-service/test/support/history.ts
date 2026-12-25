// Stored events as the reader keeps them, for the tests that need no chain.
import * as vault from '@allowance-vault/client';
import type { ChainEvent, ChainEventBody, EventName } from '@allowance-vault/events/chain';
import { getAddressDecoder, getBase58Decoder, signature, type Address } from '@solana/kit';
import { randomBytes } from 'node:crypto';
import type { ClaimHistory } from '../../src/domain/claim-history.js';

export const newAddress = (): Address => getAddressDecoder().decode(randomBytes(32));

export const START = 1_700_000_000n;
export const LENGTH = 2_592_000n;

/** A test gives only what the service reads, so the shape is taken on trust. */
const isBody = (body: { name: EventName; data: object }): body is ChainEventBody =>
  body.data !== null;

function bodyOf(name: EventName, data: object): ChainEventBody {
  const body = { name, data };
  if (!isBody(body)) throw new Error('not an event');
  return body;
}

/** Only the fields the service reads are given; the rest of an event is left out. */
export function event(
  allowance: Address,
  name: EventName,
  data: Record<string, unknown>,
  slot = 100n,
): ChainEvent {
  return {
    key: {
      signature: signature(getBase58Decoder().decode(randomBytes(64))),
      outerIndex: 0,
      innerIndex: 0,
    },
    slot,
    allowance,
    body: bodyOf(name, { allowance, ...data }),
    bytes: new Uint8Array(),
  };
}

export const created = (allowance: Address, cap: bigint, time = START, anchor = START) =>
  event(allowance, 'AllowanceCreated', {
    cap,
    time,
    periodAnchor: anchor,
    periodLength: LENGTH,
  });

export interface ClaimEvents {
  readonly allowance: Address;
  readonly claim: Address;
  readonly number?: bigint;
  readonly amount?: bigint;
  readonly billerHash?: Uint8Array;
  readonly periodIndex?: bigint;
  readonly expiresAt?: bigint;
  readonly slot?: bigint;
}

const HASH = new Uint8Array(32).fill(7);

export function requested(at: ClaimEvents): ChainEvent {
  const { allowance, claim, number = 0n, amount = 120n, billerHash = HASH } = at;
  return event(
    allowance,
    'ClaimRequested',
    {
      claim,
      number,
      route: newAddress(),
      amount,
      billerHash,
      periodIndex: at.periodIndex ?? 0n,
      rulesVersion: 1n,
      expiresAt: at.expiresAt ?? START + 86_400n,
      time: START,
    },
    at.slot,
  );
}

export function approved(at: ClaimEvents): ChainEvent {
  const { allowance, claim, number = 0n, amount = 120n, billerHash = HASH } = at;
  return event(
    allowance,
    'ClaimApproved',
    {
      claim,
      number,
      amount,
      billerHash,
      rulesVersion: 1n,
      expiresAt: at.expiresAt ?? START + 86_400n,
      time: START,
    },
    at.slot,
  );
}

export const TERMS = { attester: newAddress(), settlement: newAddress() };

/** A claim history that can be started. */
export function claimHistory(allowance: Address = newAddress()): ClaimHistory {
  return {
    address: newAddress(),
    allowance,
    number: 0n,
    route: newAddress(),
    amount: 120n,
    billerHash: HASH,
    periodIndex: 3n,
    rulesVersion: 1n,
    requested: { slot: 100n, expiresAt: START + 86_400n },
    approved: { slot: 101n, expiresAt: START + 86_400n, amount: 120n, billerHash: HASH },
    releasedSlot: null,
    ending: null,
    closed: false,
  };
}

export const PARTNER_KIND = vault.RouteKind.AdBankWire;
