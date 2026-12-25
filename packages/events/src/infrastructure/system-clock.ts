import { setTimeout } from 'node:timers/promises';
import type { ReaderClock } from '../application/read-chain.js';

export const readerClock: ReaderClock = {
  now: () => performance.now(),
  async sleep(milliseconds, signal) {
    try {
      await setTimeout(milliseconds, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  },
};
