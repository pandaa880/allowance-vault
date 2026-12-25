import { describe, expect, it } from 'vitest';
import { createExpirer, type ExpireAnswer } from '../../src/application/expirer.js';
import type { ServiceReport } from '../../src/application/ports.js';
import { approved, event, newAddress, requested, START } from '../support/history.js';

const EXPIRES = START + 600n;
/** Five minutes after the expiry, as the brief says it: not the code's own constant. */
const DUE_MS = Number(EXPIRES) * 1000 + 5 * 60_000;

const expired = async (): Promise<ExpireAnswer> => 'expired';

const fail = async () => Promise.reject(new Error('the node is down'));

function setup(
  more: (allowance: ReturnType<typeof newAddress>) => ReturnType<typeof event>[] = () => [],
) {
  const allowance = newAddress();
  const claim = newAddress();
  const at = { allowance, claim, expiresAt: EXPIRES };
  const events = [requested(at), ...more(allowance)];
  const sent: string[] = [];
  const reports: ServiceReport[] = [];
  let now = DUE_MS;
  let answer = expired;
  const expirer = createExpirer({
    store: {
      allowances: async () => [
        {
          address: allowance,
          cursor: null,
          trusted: false,
          matchedAt: null,
          ageMs: null,
          trackedAgeMs: 0,
        },
      ],
      events: async () => events,
    },
    expire: async ({ address }) => {
      sent.push(address);
      return answer();
    },
    now: () => now,
    report: (report) => reports.push(report),
  });
  const pass = async () => {
    await expirer.pass();
    await expirer.idle();
  };
  return {
    allowance,
    claim,
    events,
    sent,
    reports,
    expirer,
    pass,
    at: (ms: number) => void (now = ms),
    answering: (next: () => Promise<ExpireAnswer>) => void (answer = next),
  };
}

describe('the expirer', () => {
  it('waits for five minutes after the expiry: not at 4:59, at 5:00', async () => {
    const t = setup();

    t.at(DUE_MS - 1_000);
    await t.pass();
    expect(t.sent).toEqual([]);

    t.at(DUE_MS);
    await t.pass();
    expect(t.sent).toEqual([t.claim]);
  });

  it('counts from the approval`s expiry, which the guardian starts again', async () => {
    const t = setup();
    t.events.push(approved({ allowance: t.allowance, claim: t.claim, expiresAt: EXPIRES + 60n }));

    await t.pass();
    expect(t.sent).toEqual([]);
    t.at(DUE_MS + 60_000);
    await t.pass();
    expect(t.sent).toEqual([t.claim]);
  });

  it.each([
    'ClaimRejected',
    'ClaimCancelled',
    'ClaimExpired',
    'ClaimRefunded',
    'ClaimReleased',
    'ClaimClosed',
  ] as const)('leaves a claim with %s alone', async (name) => {
    const t = setup();
    t.events.push(event(t.allowance, name, { claim: t.claim }));

    await t.pass();

    expect(t.sent).toEqual([]);
  });

  it.each(['too_early', 'already_ended'] as const)('reports nothing on %s', async (answer) => {
    const t = setup();
    t.answering(async () => answer);

    await t.pass();

    expect(t.sent).toHaveLength(1);
    expect(t.reports).toEqual([]);
  });

  it('reports a failing node, and tries again on the next pass', async () => {
    const t = setup();
    t.answering(async () => Promise.reject(new Error('the node is down')));

    await t.pass();
    t.answering(async () => 'expired');
    await t.pass();

    expect(t.sent).toHaveLength(2);
    expect(t.reports).toMatchObject([{ kind: 'failed', part: 'expirer', claim: t.claim }]);
  });

  it('has at most one attempt under way for a claim', async () => {
    const t = setup();
    const gate = Promise.withResolvers<ExpireAnswer>();
    t.answering(() => gate.promise);

    await t.expirer.pass();
    await t.expirer.pass();
    await Promise.resolve();
    expect(t.sent).toHaveLength(1);

    gate.resolve('expired');
    await t.expirer.idle();
    await t.pass();
    expect(t.sent).toHaveLength(2);
  });

  it('reports a failing claim once until it succeeds again, and none caused by the stop', async () => {
    const t = setup();
    t.answering(fail);
    await t.pass();
    await t.pass();
    expect(t.reports).toHaveLength(1);

    t.answering(expired);
    await t.pass();
    t.answering(fail);
    await t.pass();
    expect(t.reports).toHaveLength(2);

    t.answering(expired);
    await t.pass();
    const stop = new AbortController();
    t.answering(async () => {
      stop.abort();
      throw new Error('aborted');
    });
    await t.expirer.pass(stop.signal);
    await t.expirer.idle();
    expect(t.reports).toHaveLength(2);
  });
});
