/** The scope a reversal restores against: the sender's period that is open now. */
import { isSenderId, periodAt, scopeOf } from '../domain/period.js';
import type { AgentStore } from './ports.js';

const PERIOD_SCOPE = /^(.+):p\d+$/;

/** A claim of no known sender, or of one with no policy, keeps its own scope. */
export const currentScopeFor =
  (store: AgentStore) =>
  async ({ scope }: { readonly scope: string }): Promise<string> => {
    const senderId = PERIOD_SCOPE.exec(scope)?.[1];
    if (!senderId || !isSenderId(senderId)) return scope;
    const { now, policy } = await store.withSenderLock(senderId, (tx) => tx.readSnapshot());
    return policy ? scopeOf(senderId, periodAt(now, policy.firstSavedAt)) : scope;
  };
