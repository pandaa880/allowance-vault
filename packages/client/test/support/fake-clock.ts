import type { Clock } from '../../src/landing/ports.js';

/** Time moves only when the code under test sleeps, so no test ever waits. */
export class FakeClock implements Clock {
  time = 0;
  readonly sleeps: number[] = [];
  /** Runs after each sleep: a test moves its chain forward here. */
  onSleep: (sleepNumber: number) => void = () => {};

  now(): number {
    return this.time;
  }

  async sleep(milliseconds: number): Promise<void> {
    this.sleeps.push(milliseconds);
    this.time += milliseconds;
    this.onSleep(this.sleeps.length);
  }
}
