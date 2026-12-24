/**
 * The worker's upkeep over a real store and ledger. The test database is shared, so each test
 * narrows the list of senders to its own.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { currentScopeFor } from '../../src/application/current-scope.js';
import { describeFailure } from '../../src/application/failures.js';
import { runEvery, runMaintenance } from '../../src/application/maintenance.js';
import type { AgentServiceDeps, PayoutStart } from '../../src/application/ports.js';
import { PERIOD_MS } from '../../src/domain/period.js';
import { useService, type Sender } from '../support/service-world.js';
import { newProposal, newSender } from '../support/world.js';

const HOUR = 60 * 60_000;
const { store, sender } = useService();

/** `s`'s dependencies, with the upkeep seeing only the given senders. */
const only = (s: Sender, senderIds: readonly string[]): AgentServiceDeps => ({
  ...s.deps,
  store: {
    withSenderLock: (id, work) => s.deps.store.withSenderLock(id, work),
    senderIds: async () => senderIds,
  },
});

const recording = () => {
  const calls: PayoutStart[] = [];
  return {
    calls,
    starter: {
      async start(payout: PayoutStart) {
        calls.push(payout);
        return 'started' as const;
      },
    },
  };
};

/** Permitted, and the start failed. */
async function unstarted(s: Sender) {
  s.starter.reply = 'throw';
  const claim = await s.permitted(111_111n);
  expect(claim.start).toBe('failed');
  return claim;
}

const stateOf = async (s: Sender, proposalId: string) =>
  (await s.receiptOf(proposalId)).decisions.at(-1)?.state;

describe('runMaintenance', () => {
  it('W1 starts the unstarted claim of every sender once', async () => {
    const [a, b] = [await sender(), await sender()];
    const claims = [await unstarted(a), await unstarted(b)];
    const { calls, starter } = recording();
    const deps = { ...only(a, [a.senderId, b.senderId]), starter };
    expect(await runMaintenance(deps, () => {})).toEqual({ failures: 0 });
    expect(calls.map((c) => c.claimId).toSorted()).toEqual(claims.map((c) => c.claimId).toSorted());
  });

  it('W2 carries on past a failing sender, and logs no message, name or model text', async () => {
    const [broken, fine] = [await sender(), await sender()];
    await unstarted(broken);
    const claim = await unstarted(fine);
    const { calls, starter } = recording();
    const base = only(broken, [broken.senderId, fine.senderId]);
    const lines: string[] = [];
    const deps: AgentServiceDeps = {
      ...base,
      starter,
      ledger: {
        claimTimes: (query) => base.ledger.claimTimes(query),
        async periodFacts(query) {
          if (query.scope.startsWith(broken.senderId)) {
            throw new Error('send Aarav money: {"recipient":"Aarav"}');
          }
          return base.ledger.periodFacts(query);
        },
      },
    };
    expect(await runMaintenance(deps, (line) => lines.push(line))).toEqual({ failures: 1 });
    expect(calls.map((c) => c.claimId)).toEqual([claim.claimId]);
    expect(lines).toEqual([`maintenance: sender ${broken.senderId} failed (Error)`]);
  });

  it('W2b counts a list of senders that cannot be read, without its message', async () => {
    const s = await sender();
    const lines: string[] = [];
    const deps: AgentServiceDeps = {
      ...s.deps,
      store: {
        ...only(s, []).store,
        senderIds: () => Promise.reject(new Error('postgres://user:secret@host')),
      },
    };
    expect(await runMaintenance(deps, (line) => lines.push(line))).toEqual({ failures: 1 });
    expect(lines).toEqual(['maintenance: cannot list senders (Error)']);
  });

  it('W3 closes an expired waiting proposal', async () => {
    const s = await sender();
    const waiting = await s.submit(s.message(111_111n));
    s.clock.offset = 25 * HOUR;
    await runMaintenance(only(s, [s.senderId]), () => {});
    expect(await stateOf(s, waiting.proposalId)).toBe('closed');
  });

  it('W6 has no trouble with a sender that only saved settings, and lists it', async () => {
    const s = await sender();
    const withProposal = newSender();
    await store.withSenderLock(withProposal, (tx) => tx.insertOrFindProposal(newProposal()));
    const all = await store.senderIds();
    expect(all).toEqual(expect.arrayContaining([s.senderId, withProposal]));
    expect(new Set(all).size).toBe(all.length);
    const lines: string[] = [];
    const report = await runMaintenance(only(s, [s.senderId]), (line) => lines.push(line));
    expect([report, lines]).toEqual([{ failures: 0 }, []]);
  });

  it('W7 never calls the model, even for a request still waiting for it', async () => {
    const s = await sender();
    const proposal = newProposal({ requestId: randomUUID(), deadlineMs: 1 });
    await store.withSenderLock(s.senderId, (tx) => tx.insertOrFindProposal(proposal));
    await delay(5);
    s.model.respond = () => {
      throw new Error('the model was asked');
    };
    expect(await runMaintenance(only(s, [s.senderId]), () => {})).toEqual({ failures: 0 });
    expect(s.model.calls).toEqual([]);
    expect(await stateOf(s, proposal.proposalId)).toBe('denied');
  });
});

describe('runMaintenance, stopped or failing', () => {
  it('W5c an abort during one sender leaves the next one alone', async () => {
    const [a, b] = [await sender(), await sender()];
    const first = await unstarted(a);
    await unstarted(b);
    const stop = new AbortController();
    const calls: string[] = [];
    const starter = {
      async start({ claimId }: PayoutStart) {
        calls.push(claimId);
        stop.abort();
        return 'started' as const;
      },
    };
    const deps = { ...only(a, [a.senderId, b.senderId]), starter };
    await runMaintenance(deps, () => {}, stop.signal);
    expect(calls).toEqual([first.claimId]);
  });

  it('counts the starts that failed again, by sender', async () => {
    const s = await sender();
    await unstarted(s);
    const lines: string[] = [];
    await runMaintenance(only(s, [s.senderId]), (line) => lines.push(line));
    expect(lines).toEqual([`maintenance: sender ${s.senderId}: 1 payout starts failed`]);
  });

  it('never logs an unsafe error name, even beside a safe code', () => {
    const error = Object.assign(new Error('x'), { name: 'postgres://u:secret@h', code: '08006' });
    expect(describeFailure(error)).toBe('unknown error');
    expect(describeFailure(Object.assign(new Error('x'), { code: '08006' }))).toBe('Error 08006');
  });
});

describe('runEvery', () => {
  it('W4 never overlaps ticks that outlast the interval', async () => {
    const stop = new AbortController();
    let running = 0;
    let most = 0;
    let ticks = 0;
    const tick = async () => {
      most = Math.max(most, (running += 1));
      await delay(30);
      running -= 1;
      if ((ticks += 1) === 3) stop.abort();
    };
    await runEvery(tick, 1, stop.signal);
    expect([most, ticks]).toEqual([1, 3]);
  });

  it('W5 on abort starts no tick, finishes the running one and resolves', async () => {
    const stop = new AbortController();
    const gate = Promise.withResolvers<void>();
    let started = 0;
    let resolved = false;
    const run = runEvery(
      () => {
        started += 1;
        return gate.promise;
      },
      1,
      stop.signal,
    ).then(() => (resolved = true));
    stop.abort();
    await delay(20);
    expect([started, resolved]).toEqual([1, false]);
    gate.resolve();
    await run;
    expect([started, resolved]).toEqual([1, true]);
  });

  it('W5b an abort between ticks does not wait out the interval', async () => {
    const stop = new AbortController();
    const run = runEvery(async () => {}, 60_000, stop.signal);
    await delay(10);
    stop.abort();
    await expect(run).resolves.toBeUndefined();
  });
});

describe('currentScopeFor', () => {
  it('names the period open now, and keeps the claim scope when there is no policy', async () => {
    const s = await sender();
    const scopeFor = currentScopeFor(s.deps.store);
    expect(await scopeFor({ scope: `${s.senderId}:p7` })).toBe(`${s.senderId}:p0`);
    s.clock.offset = PERIOD_MS;
    expect(await scopeFor({ scope: `${s.senderId}:p0` })).toBe(`${s.senderId}:p1`);
    const nobody = `${newSender()}:p4`;
    expect(await scopeFor({ scope: nobody })).toBe(nobody);
    expect(await scopeFor({ scope: 'period-2027-01' })).toBe('period-2027-01');
  });
});
