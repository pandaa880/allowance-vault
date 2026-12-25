import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  decodeEvents,
  EVENT_DECODERS,
  type ChainTransaction,
  type Instruction,
} from '../../src/domain/chain-events.js';
import { EventDecodeError } from '../../src/domain/errors.js';
import { eventData, sampleEvents, wrapEvent, type SampleName } from '../support/event-bytes.js';
import { PROGRAM } from '../support/fake-chain.js';
import { newAddress, newSignature } from '../support/ids.js';

const allowance = newAddress();
const other = newAddress();

const idl = z
  .object({ events: z.array(z.object({ name: z.string(), discriminator: z.array(z.number()) })) })
  .parse(
    JSON.parse(
      readFileSync(new URL('../../../client/idl/allowance_vault.json', import.meta.url), 'utf8'),
    ),
  );

const emit = (name: SampleName, programId = PROGRAM): Instruction => ({
  programId,
  data: eventData(allowance, other, name),
});

const transaction = (inner: ChainTransaction['inner'], failed = false): ChainTransaction => ({
  signature: newSignature(),
  slot: 5n,
  failed,
  inner,
});

const decode = (...instructions: Instruction[]) =>
  decodeEvents(transaction([{ outerIndex: 0, instructions }]), PROGRAM);

describe('the decoder table', () => {
  it('has every event of the committed IDL, with its discriminator', () => {
    const table = EVENT_DECODERS.map(({ name, discriminator }) => ({
      name,
      discriminator: [...discriminator],
    })).toSorted((a, b) => a.name.localeCompare(b.name));

    expect(table).toEqual(idl.events.toSorted((a, b) => a.name.localeCompare(b.name)));
  });

  it.each(idl.events.map((event) => event.name))('decodes %s under its own name', (name) => {
    const data = wrapEvent(
      z
        .custom<ArrayLike<number>>()
        .parse(Object.entries(sampleEvents(allowance, other)).find(([key]) => key === name)?.[1]),
    );

    const [event] = decode({ programId: PROGRAM, data });

    expect(event?.body.name).toBe(name);
    const belongs = !['ConfigCreated', 'ProgramPauseSet', 'ProgramPauseLifted'].includes(name);
    expect(event?.allowance).toBe(belongs ? allowance : null);
  });
});

describe('what counts as an event', () => {
  it('keys each by signature, outer index and inner position', () => {
    const tx = transaction([
      { outerIndex: 1, instructions: [emit('Funded', other), emit('Funded')] },
      { outerIndex: 3, instructions: [emit('ClaimRequested'), emit('ClaimApproved')] },
    ]);

    const events = decodeEvents(tx, PROGRAM);

    expect(events.map((e) => [e.body.name, e.key.outerIndex, e.key.innerIndex])).toEqual([
      ['Funded', 1, 1],
      ['ClaimRequested', 3, 0],
      ['ClaimApproved', 3, 1],
    ]);
    expect(events.every((e) => e.key.signature === tx.signature && e.slot === 5n)).toBe(true);
  });

  it('takes nothing from a transaction that failed', () => {
    const tx = transaction([{ outerIndex: 0, instructions: [emit('Funded')] }], true);

    expect(decodeEvents(tx, PROGRAM)).toEqual([]);
  });

  it('takes nothing from another program or without the tag', () => {
    const untagged = eventData(allowance, other, 'Funded').subarray(8);

    expect(decode(emit('Funded', other), { programId: PROGRAM, data: untagged })).toEqual([]);
  });

  it.each([
    ['unknown_event', wrapEvent(new Uint8Array(40).fill(3))],
    ['unknown_event', wrapEvent([])],
    ['trailing_bytes', new Uint8Array([...eventData(allowance, other, 'Funded'), 0])],
    ['undecodable', eventData(allowance, other, 'Funded').subarray(0, 40)],
  ])('stops with %s', (reason, data) => {
    expect(() => decode({ programId: PROGRAM, data })).toThrow(
      expect.objectContaining({ name: 'EventDecodeError', reason }),
    );
    expect(() => decode({ programId: PROGRAM, data })).toThrow(EventDecodeError);
  });
});
