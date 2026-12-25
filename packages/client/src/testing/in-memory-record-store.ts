// For tests only: it forgets everything on a crash, which a real store must not.
import type { Signature } from '@solana/kit';
import type { LandingRecord, RecordStore, SaveResult } from '../landing/ports.js';

interface Entry {
  readonly record: LandingRecord;
  state: 'open' | 'resumed' | 'closed';
}

/** Each step reads and writes without awaiting in between, which makes it atomic here. */
export class InMemoryRecordStore implements RecordStore {
  private readonly entries = new Map<Signature, Entry>();

  async save(record: LandingRecord): Promise<SaveResult> {
    const earlier = this.entries.get(record.signature);
    if (earlier !== undefined) return { kind: 'already_recorded', record: earlier.record };
    this.entries.set(record.signature, { record, state: 'open' });
    return { kind: 'saved' };
  }

  async closeAsRejected(signature: Signature): Promise<'closed' | 'resumed'> {
    const entry = this.entry(signature);
    if (entry.state === 'resumed') return 'resumed';
    entry.state = 'closed';
    return 'closed';
  }

  async markResumed(signature: Signature): Promise<'resumed' | 'closed'> {
    const entry = this.entry(signature);
    if (entry.state === 'closed') return 'closed';
    entry.state = 'resumed';
    return 'resumed';
  }

  get(signature: Signature): LandingRecord | undefined {
    return this.entries.get(signature)?.record;
  }

  private entry(signature: Signature): Entry {
    const entry = this.entries.get(signature);
    if (entry === undefined) throw new Error(`there is no record of ${signature}`);
    return entry;
  }
}
