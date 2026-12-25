// For tests only: it forgets everything on a crash, which a real store must not.
import type { Signature } from '@solana/kit';
import type { LandingRecord, RecordStore } from '../landing/ports.js';

export class InMemoryRecordStore implements RecordStore {
  private readonly records = new Map<Signature, LandingRecord>();

  async save(record: LandingRecord): Promise<'saved' | 'already_recorded'> {
    if (this.records.has(record.signature)) return 'already_recorded';
    this.records.set(record.signature, record);
    return 'saved';
  }

  get(signature: Signature): LandingRecord | undefined {
    return this.records.get(signature);
  }
}
