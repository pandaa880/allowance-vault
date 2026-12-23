import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { NewDecision } from '../../src/application/ports.js';
import { awaiting, rawInsert, statesOf, storedProposal, useStore } from '../support/world.js';

const { pool, store } = useStore();

const REFUSED = { message: expect.stringContaining('differs from the approved decision') };

/** A `permitted` at seq 2 approving the waiting seq 1, with `extra` changed. */
const approve = async (extra: Partial<NewDecision>) => {
  const target = await storedProposal(store);
  const { after } = await awaiting(pool, target);
  return { target, insert: rawInsert(pool, target, 2, after('permitted', extra)) };
};

describe('an approval permits only what was shown', () => {
  it.each<[string, Partial<NewDecision>]>([
    ['recipient id', { recipient: { id: randomUUID(), name: 'Aarav' } }],
    ['recipient name', { recipient: { id: randomUUID(), name: 'Priya' } }],
    ['period', { period: '2027-02' }],
    ['scope', { scope: 'period-2027-02' }],
    ['policy hash', { policyHash: 'b'.repeat(64) }],
    ['policy version', { policyVersion: 2 }],
    ['rate', { rate: '8451' }],
    ['a reason never shown', { verdict: 'needs_approval', reasons: ['duplicate'] }],
  ])('refuses a changed %s', async (_field, extra) => {
    const { target, insert } = await approve(extra);
    await expect(insert).rejects.toMatchObject(REFUSED);
    expect(await statesOf(pool, target.proposalId)).toHaveLength(1);
  });

  it('refuses a changed route, already as a route the parent did not ask for', async () => {
    const { target, insert } = await approve({ route: 'WALLET' });
    await expect(insert).rejects.toMatchObject({
      message: expect.stringContaining('route differs'),
    });
    expect(await statesOf(pool, target.proposalId)).toHaveLength(1);
  });

  it('accepts the same payout, with a reason gone or kept', async () => {
    const gone = await approve({});
    await expect(gone.insert).resolves.toBeDefined();
    const kept = await approve({ verdict: 'needs_approval', reasons: ['no_earlier_payout'] });
    await expect(kept.insert).resolves.toBeDefined();
  });
});
