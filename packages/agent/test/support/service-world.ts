/** The service over a real store and a real ledger; only the model, starter and clock are fakes. */
import { randomUUID } from 'node:crypto';
import {
  createPgLedger,
  createPgLedgerReader,
  createPgPool,
  migrate,
} from '@allowance-vault/ledger';
import { afterAll, beforeAll, expect } from 'vitest';
import type {
  AgentServiceDeps,
  AgentStore,
  AgentTx,
  ModelInput,
  PayoutStart,
} from '../../src/application/ports.js';
import { createAgentService } from '../../src/application/service.js';
import type { SettingsInput } from '../../src/application/settings.js';
import { PgAgentStore } from '../../src/infrastructure/pg/pg-agent-store.js';
import { databaseUrl } from './db.js';
import { newSender, statesOf, useStore } from './world.js';

export const FUNDED = 10_000_000n;
export const RATE = '8469';

export const answerJson = (recipient: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    intent: 'payout_request',
    recipient,
    risk: 'none',
    confidence: 'high',
    ...extra,
  });

/** `store` with a database clock that a test can move forward. */
const clocked = (store: AgentStore, clock: { offset: number }): AgentStore => ({
  senderIds: () => store.senderIds(),
  withSenderLock: (senderId, work) =>
    store.withSenderLock(senderId, (tx) => {
      const moved: AgentTx = Object.create(tx);
      moved.readSnapshot = async () => {
        const snapshot = await tx.readSnapshot();
        return { ...snapshot, now: snapshot.now + clock.offset };
      };
      // A deadline is set from the database clock too, so it has to move with it.
      moved.insertOrFindProposal = (proposal) =>
        tx.insertOrFindProposal({ ...proposal, deadlineMs: proposal.deadlineMs + clock.offset });
      return work(moved);
    }),
});

const succeeds = async (result: Promise<{ ok: boolean }>) => expect((await result).ok).toBe(true);

const messageOf = (amount: bigint, text = 'send Aarav money') => ({
  kind: 'message',
  message: text,
  amount: amount.toString(),
  route: 'PARTNER',
});

export function useService(url: string = databaseUrl) {
  const { pool, store } = useStore(url);
  // A pool of its own: see `AgentServiceDeps.ledger`.
  const ledgerPool = createPgPool(url);
  const ledger = createPgLedger(ledgerPool);
  const reader = createPgLedgerReader(ledgerPool);
  /**
   * Shows whether the caller still holds the sender lock. It also queues behind other callers, so
   * it waits longer than a busy machine needs, and less than a test may take.
   */
  const probe = new PgAgentStore(pool, { lockTimeout: '3s' });
  beforeAll(async () => {
    await migrate(ledgerPool);
  });
  afterAll(async () => {
    await ledgerPool.end();
  });

  const fund = async (scope: string, amount: bigint = FUNDED): Promise<void> => {
    const funded = await ledger.fundAllowance({
      idempotencyKey: randomUUID(),
      scope,
      currency: 'USDC',
      amount,
    });
    if (!funded.ok) throw new Error(funded.error.kind);
  };

  /** What the payout workflow does to the ledger, one step at a time. */
  const workflow = (claimId: string, scope: string, amount: bigint) => {
    const record = { claimId, scope, currency: 'USDC', amount } as const;
    const posting = () => ({ ...record, idempotencyKey: randomUUID() });
    return {
      open: () => succeeds(ledger.openClaim(record)),
      reserve: () => succeeds(ledger.reserveClaim(posting())),
      reserved: () => succeeds(ledger.applyClaimEvent(claimId, { type: 'reserved' })),
      async pay() {
        await succeeds(ledger.settleClaim(posting()));
        await succeeds(
          ledger.applyClaimEvent(claimId, { type: 'partner_paid', receiptVerified: true }),
        );
      },
      async fail() {
        await succeeds(ledger.applyClaimEvent(claimId, { type: 'partner_failed' }));
        await succeeds(ledger.releaseClaim(posting()));
      },
      moneyBack: () =>
        succeeds(
          ledger.reverseClaim({
            claimId,
            partnerPayoutId: randomUUID(),
            currentScope: scope,
            adjustmentReason: 'bank_return',
          }),
        ),
      async settled() {
        await this.open();
        await this.reserve();
        await this.reserved();
        await this.pay();
      },
    };
  };

  /** A funded sender with a policy and two members, Aarav and Priya. */
  async function sender(options: Partial<SettingsInput> & { funded?: bigint | null } = {}) {
    const senderId = newSender();
    const scope = `${senderId}:p0`;
    const aarav = randomUUID();
    const priya = randomUUID();
    const clock = { offset: 0 };
    const model = {
      calls: [] as ModelInput[],
      respond: (_input: ModelInput, _call: number): string | null | Promise<string | null> =>
        answerJson(aarav),
    };
    const starter = {
      calls: [] as PayoutStart[],
      reply: 'started' as 'started' | 'duplicate' | 'throw',
      /** The proposal's states as another connection saw them when `start` was called. */
      seen: [] as unknown[],
      proposalOf: new Map<string, string>(),
    };
    const deps: AgentServiceDeps = {
      store: clocked(store, clock),
      ledger: reader,
      model: {
        async ask(input) {
          model.calls.push(input);
          // Fails if the caller still holds the sender lock.
          await probe.withSenderLock(senderId, async () => {});
          const response = await model.respond(input, model.calls.length);
          return { modelId: 'fake-1', response };
        },
      },
      starter: {
        async start(payout) {
          starter.calls.push(payout);
          await probe.withSenderLock(senderId, async () => {});
          const proposalId = starter.proposalOf.get(payout.claimId);
          if (proposalId) starter.seen.push(await statesOf(pool, proposalId));
          if (starter.reply === 'throw') throw new Error(`no start for ${payout.claimId}`);
          return starter.reply;
        },
      },
      modelTimeoutMs: 1_000,
    };
    const service = createAgentService(deps);
    const { funded = FUNDED, ...settings } = options;
    if (funded !== null) await fund(scope, funded);
    const save = async (changed: Partial<SettingsInput> = {}) => {
      const saved = await service.saveSettings(senderId, {
        perPayoutLimit: 1_000_000n,
        perRecipientPeriodLimit: 5_000_000n,
        enabledRoutes: ['PARTNER'],
        rate: { paisePerUsdc: RATE },
        ...settings,
        ...changed,
      });
      expect(saved.ok).toBe(true);
    };
    await save();
    const member = (id: string, firstName: string, removed = false) =>
      service.saveMember(senderId, { id, firstName, aliases: [], removed });
    await member(aarav, 'Aarav');
    await member(priya, 'Priya');

    const submit = async (request: unknown, requestId: string = randomUUID()) => {
      const result = await service.propose({ senderId, requestId, request });
      if (!result.ok) throw new Error(result.error.kind);
      return result.value;
    };
    const receiptOf = async (proposalId: string) => {
      const result = await service.receipt(senderId, proposalId);
      if (!result.ok) throw new Error(result.error.kind);
      return result.value;
    };
    const approve = (p: { proposalId: string; decisionId: string | null }) =>
      service.approve(senderId, p.proposalId, p.decisionId ?? '');
    /** Submits a first payout and approves it: a `permitted` claim the ledger has not seen. */
    const permitted = async (amount: bigint, text?: string) => {
      const waiting = await submit(messageOf(amount, text));
      expect(waiting.state).toBe('awaiting_approval');
      const approved = await approve(waiting);
      if (!approved.ok) throw new Error(approved.error.kind);
      const { claimId } = approved.value;
      if (!claimId) throw new Error('no claim id');
      return { ...approved.value, claimId, ledger: workflow(claimId, scope, amount) };
    };
    /** Aarav has been paid once, so his next small payout can be `auto`. */
    const paid = async (amount = 111_111n) => {
      const claim = await permitted(amount);
      await claim.ledger.settled();
      starter.calls.length = 0;
      model.calls.length = 0;
      return claim;
    };

    return {
      senderId,
      scope,
      aarav,
      priya,
      clock,
      model,
      starter,
      service,
      deps,
      save,
      member,
      message: messageOf,
      submit,
      approve,
      receiptOf,
      permitted,
      paid,
    };
  }

  return { pool, store, ledger, fund, sender, workflow };
}

export type Sender = Awaited<ReturnType<ReturnType<typeof useService>['sender']>>;
