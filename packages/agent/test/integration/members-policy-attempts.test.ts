import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AgentTx, ModelAttempt } from '../../src/application/ports.js';
import type { MemberInput } from '../../src/domain/member.js';
import type { Policy } from '../../src/domain/policy.js';
import { agentQueries } from '../../src/infrastructure/pg/queries.js';
import { attacks, CHECK_VIOLATION, UNIQUE_VIOLATION } from '../support/sql.js';
import {
  decision,
  insertProposal,
  newSender,
  rowsOf,
  storedProposal,
  useStore,
} from '../support/world.js';

const { pool, store } = useStore();

const member = (extra: Partial<MemberInput> = {}): MemberInput => ({
  id: randomUUID(),
  firstName: 'Aarav',
  aliases: [],
  removed: false,
  ...extra,
});

const unit = <T>(senderId: string, work: (tx: AgentTx) => Promise<T>) =>
  store.withSenderLock(senderId, work);

const save = async (senderId: string, ...members: MemberInput[]) =>
  unit(senderId, async (tx) => {
    for (const input of members) await tx.saveMember(input);
    return (await tx.readSnapshot()).members;
  });

const policy = (extra: Partial<Policy> = {}): Policy => ({
  perPayoutLimit: 9_223_372_036_854_775_807n,
  perRecipientPeriodLimit: 9_007_199_254_740_993n,
  duplicateWindowMs: 86_400_000,
  rateTtlMs: 2_592_000_000,
  enabledRoutes: ['PARTNER'],
  rate: { paisePerUsdc: '8450', setAt: 1_800_000_000_000 },
  ...extra,
});

describe('members', () => {
  it('M1 a rename keeps every old name as an alias', async () => {
    const senderId = newSender();
    const id = randomUUID();
    const members = await save(
      senderId,
      member({ id, firstName: 'Aarav', aliases: ['Aaru'] }),
      member({ id, firstName: 'Arjun' }),
      member({ id, firstName: 'Ari' }),
    );
    expect(members).toEqual([
      { id, firstName: 'Ari', aliases: ['Aarav', 'Aaru', 'Arjun'], removed: false },
    ]);
  });

  it('M2 a removed member is still listed', async () => {
    const id = randomUUID();
    const members = await save(newSender(), member({ id }), member({ id, removed: true }));
    expect(members).toMatchObject([{ id, firstName: 'Aarav', removed: true }]);
  });

  it.each([
    ['blank', '   '],
    ['empty', ''],
    ['a zero-width space', 'Aa\u200Brav'],
    ['a bidirectional override', 'Aa\u202Erav'],
    ['a control character', 'Aarav\u0007'],
    ['a newline', 'Aarav\nPriya'],
    ['a variation selector', 'Aarav\uFE0F'],
  ])('M4 refuses a name with %s', async (_name, bad) => {
    const senderId = newSender();
    for (const input of [member({ firstName: bad }), member({ aliases: [bad] })]) {
      await expect(unit(senderId, (tx) => tx.saveMember(input))).resolves.toEqual({
        ok: false,
        error: { kind: 'InvalidMember' },
      });
    }
    expect(await rowsOf(pool, senderId)).toMatchObject({ members: 0 });
  });

  it.each([
    ['a blank first name', '  ', []],
    ['a control character', 'A\u0007', []],
    ['a control character in an alias', 'A', ['b\u0007']],
    ['an empty alias', 'A', ['']],
  ])('M4 the database refuses %s', async (_name, firstName, aliases) => {
    await expect(
      pool.query(agentQueries.insertMemberVersion, [
        newSender(),
        randomUUID(),
        firstName,
        aliases,
        false,
      ]),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  it('M5 each word of a long first name is also an alias', async () => {
    const [saved] = await save(newSender(), member({ firstName: 'Mary Anne', aliases: ['Mimi'] }));
    expect(saved).toMatchObject({ firstName: 'Mary Anne', aliases: ['Mimi', 'Mary', 'Anne'] });
  });

  it('M6 another sender’s rows are never in the snapshot', async () => {
    const theirs = await storedProposal(store);
    await unit(theirs.senderId, async (tx) => {
      await tx.saveMember(member());
      await tx.savePolicy(policy());
      await tx.appendDecision(decision(theirs.proposalId, 'denied'));
    });
    const snapshot = await unit(newSender(), (tx) => tx.readSnapshot());
    expect(snapshot).toMatchObject({ members: [], policy: null, proposals: [] });

    const mine = newSender();
    const own = await unit(mine, async (tx) => {
      const proposal = await insertProposal(tx);
      return { proposal, snapshot: await tx.readSnapshot() };
    });
    expect(own.snapshot.proposals).toEqual([own.proposal]);
    await expect(unit(mine, (tx) => tx.findPolicy(1))).resolves.toBeUndefined();
  });
});

describe('policy', () => {
  it('P1 the snapshot has the newest and old versions stay readable', async () => {
    const senderId = newSender();
    const first = policy();
    const second = policy({ perPayoutLimit: 5n, rate: null });
    await unit(senderId, async (tx) => {
      expect(await tx.savePolicy(first)).toBe(1);
      expect(await tx.savePolicy(second)).toBe(2);
    });
    await unit(senderId, async (tx) => {
      expect((await tx.readSnapshot()).policy).toMatchObject({ version: 2, policy: second });
      expect(await tx.findPolicy(1)).toEqual(first);
      expect(await tx.findPolicy(3)).toBeUndefined();
    });
  });

  it('P2 bigint limits and the rate come back exact', async () => {
    const senderId = newSender();
    await unit(senderId, (tx) => tx.savePolicy(policy()));
    await expect(unit(senderId, (tx) => tx.findPolicy(1))).resolves.toEqual(policy());
  });

  const stored = {
    perPayoutLimit: '1',
    perRecipientPeriodLimit: '1',
    duplicateWindowMs: 1,
    rateTtlMs: 1,
    enabledRoutes: ['PARTNER'],
    rate: null,
  };

  it.each([
    ['a numeric limit', { ...stored, perPayoutLimit: 1 }],
    ['a negative limit', { ...stored, perPayoutLimit: '-1' }],
    ['an unbuilt route', { ...stored, enabledRoutes: ['WALLET'] }],
    ['an extra field', { ...stored, extra: true }],
    ['no rate field', { ...stored, rate: undefined }],
  ])('P2 rejects stored JSON with %s on read', async (_name, json) => {
    const senderId = newSender();
    await pool.query(attacks.rawPolicy, [senderId, JSON.stringify(json)]);
    await expect(unit(senderId, (tx) => tx.findPolicy(1))).rejects.toThrow(expect.anything());
    await expect(unit(senderId, (tx) => tx.readSnapshot())).rejects.toThrow(expect.anything());
  });

  it('refuses to store an invalid policy', async () => {
    const senderId = newSender();
    await expect(
      unit(senderId, (tx) => tx.savePolicy(policy({ perPayoutLimit: -1n }))),
    ).rejects.toThrow(/invalid policy/);
    expect(await rowsOf(pool, senderId)).toMatchObject({ policies: 0 });
  });
});

const attempt = (proposalId: string, number: number): ModelAttempt => ({
  proposalId,
  attempt: number,
  modelId: 'model-1',
  outcome: 'invalid',
  response: '{}',
});

describe('model attempts', () => {
  it('A1 stores attempts 1 and 2 and refuses a second attempt 1', async () => {
    const { senderId, proposalId } = await storedProposal(store);
    await unit(senderId, async (tx) => {
      await tx.addModelAttempt(attempt(proposalId, 1));
      await tx.addModelAttempt(attempt(proposalId, 2));
    });
    await expect(
      unit(senderId, (tx) => tx.addModelAttempt(attempt(proposalId, 1))),
    ).rejects.toMatchObject({ code: UNIQUE_VIOLATION });
    await expect(
      unit(senderId, (tx) => tx.addModelAttempt(attempt(proposalId, 3))),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    expect(await rowsOf(pool, senderId)).toMatchObject({ attempts: 2 });
  });
});
