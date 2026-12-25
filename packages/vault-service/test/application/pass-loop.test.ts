import { describe, expect, it } from 'vitest';
import { createPassLoop } from '../../src/application/pass-loop.js';
import type { ServiceReport } from '../../src/application/ports.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

function setup(everyMs: number, failing = false) {
  const passes: string[] = [];
  const reports: ServiceReport[] = [];
  const gate = Promise.withResolvers<void>();
  const loop = createPassLoop({
    consumer: {
      pass: async () => {
        passes.push('consumer');
        if (failing) throw new Error('database down');
      },
    },
    expirer: { pass: async () => void passes.push('expirer'), idle: () => gate.promise },
    everyMs,
    report: (report) => reports.push(report),
  });
  const stop = new AbortController();
  return { loop, passes, reports, stop, finish: gate.resolve, running: loop.run(stop.signal) };
}

const consumed = (passes: string[]) => passes.filter((p) => p === 'consumer').length;

describe('the pass loop', () => {
  it('passes again when woken, and stops after the work under way', async () => {
    const t = setup(60_000);
    await tick();
    expect(consumed(t.passes)).toBe(1);

    t.loop.wake();
    await tick();
    expect(consumed(t.passes)).toBe(2);

    let ended = false;
    void t.running.then(() => (ended = true));
    t.stop.abort();
    await tick();
    expect(ended).toBe(false);
    t.finish();
    await t.running;
  });

  it('passes on its timer without being woken, also after a failed pass', async () => {
    const t = setup(1, true);
    await tick();

    expect(consumed(t.passes)).toBeGreaterThan(1);
    expect(t.reports[0]).toMatchObject({ kind: 'failed', part: 'consumer' });
    t.stop.abort();
    t.finish();
    await t.running;
  });
});
