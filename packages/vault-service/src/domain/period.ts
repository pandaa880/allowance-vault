// The period arithmetic of the program, as far as the ledger needs it. Pure.
import type { ChainEvent } from '@allowance-vault/events/chain';

export const periodIndexAt = (time: bigint, anchor: bigint, length: bigint): bigint =>
  (time - anchor) / length;

export interface Periods {
  readonly anchor: bigint;
  readonly length: bigint;
}

/** `null` without the creation: the start of the history is missing. */
export function periodsOf(events: ReadonlyArray<ChainEvent>): Periods | null {
  for (const { body } of events) {
    if (body.name !== 'AllowanceCreated') continue;
    return { anchor: body.data.periodAnchor, length: body.data.periodLength };
  }
  return null;
}

interface CapSet {
  readonly cap: bigint;
  readonly time: bigint;
}

const capsSet = (events: ReadonlyArray<ChainEvent>): CapSet[] =>
  events.flatMap(({ body }) => {
    const sets =
      body.name === 'AllowanceCreated' ||
      body.name === 'LimitsApplied' ||
      body.name === 'RulesTightened' ||
      body.name === 'TighteningUndone';
    return sets ? [{ cap: body.data.cap, time: body.data.time }] : [];
  });

const highest = (values: ReadonlyArray<bigint>): bigint =>
  values.reduce((most, value) => (value > most ? value : most), 0n);

/**
 * The most the period may be funded up to: the cap in force when it began and every cap set since.
 * A change made in the very second it began counts together with the cap before it, since the
 * order within a second is not known. `null` if the history of the allowance is incomplete.
 */
export function periodCap(events: ReadonlyArray<ChainEvent>, periodIndex: bigint): bigint | null {
  const periods = periodsOf(events);
  if (periods === null) return null;
  const start = periods.anchor + periodIndex * periods.length;
  const sets = capsSet(events);
  const before = sets.filter((set) => set.time < start);
  const last = highest(before.map((set) => set.time));
  const inForce = before.filter((set) => set.time === last);
  const since = sets.filter((set) => set.time >= start);
  return highest([...inForce, ...since].map((set) => set.cap));
}
