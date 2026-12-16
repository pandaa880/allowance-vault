import { Webhook } from 'standardwebhooks';
import type { PayoutEventSink } from '../application/ports.js';
import type { WebhookEvent } from '../application/schemas.js';
import { WebhookConfigError } from '../domain/errors.js';
import type { Payout } from '../domain/payout.js';
import type { FetchLike } from './mock-partner-client.js';
import { assertValidWebhookSecret } from './webhook-secret.js';

/** Retry delays between delivery attempts; the last entry repeats for later attempts. */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [
  5_000,
  5 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
  5 * 60 * 60_000,
  10 * 60 * 60_000,
];
export const DEFAULT_MAX_AGE_MS = 72 * 60 * 60_000;
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 10_000;
/** Default cap on retained delivery records. */
export const DEFAULT_MAX_DELIVERIES = 500;

export type DeliveryState = 'pending' | 'delivered' | 'exhausted';

export interface WebhookDelivery {
  readonly eventId: string;
  readonly attempts: number;
  readonly state: DeliveryState;
  /** Why the most recent attempt failed, when it did; absent after a success. */
  readonly lastError?: string;
}

export interface WebhookSenderConfig {
  readonly url: string;
  readonly secret: string;
  readonly fetch?: FetchLike;
  readonly now?: () => number;
  readonly schedule?: (fn: () => void | Promise<void>, ms: number) => void;
  readonly newEventId?: () => string;
  readonly retryDelaysMs?: readonly number[];
  readonly maxAgeMs?: number;
  readonly attemptTimeoutMs?: number;
  /**
   * Cap on retained delivery records. When the list grows past this, the oldest finished
   * (`delivered` or `exhausted`) records are dropped first. A `pending` record is never dropped,
   * so the list can stay above the cap while more than this many deliveries are still retrying.
   */
  readonly maxDeliveries?: number;
}

export interface WebhookSender extends PayoutEventSink {
  publish(payout: Payout): void;
  deliveries(): readonly WebhookDelivery[];
}

interface InternalDelivery {
  readonly eventId: string;
  readonly body: string;
  readonly firstAttemptAt: number;
  attempts: number;
  state: DeliveryState;
  lastError: string | undefined;
}

/** Result of one delivery attempt: no throw, just success or a reason safe to expose. */
type PostOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: string };

function buildEvent(payout: Payout, eventId: string, createdAt: number): WebhookEvent | undefined {
  const data = {
    payoutId: payout.id,
    reference: payout.reference,
    amount: payout.amount,
    currency: payout.currency,
  };
  if (payout.status === 'paid') {
    return { id: eventId, type: 'payout.paid', createdAt, data: { ...data, status: 'paid' } };
  }
  if (payout.status === 'failed') {
    return { id: eventId, type: 'payout.failed', createdAt, data: { ...data, status: 'failed' } };
  }
  const { status, reversalReason: reason, reversedAt } = payout;
  if (status === 'reversed' && reason !== undefined && reversedAt !== undefined) {
    return {
      id: eventId,
      type: 'payout.reversed',
      createdAt,
      data: { ...data, status, reason, reversedAt },
    };
  }
  return undefined;
}

function defaultSchedule(fn: () => void | Promise<void>, ms: number): void {
  setTimeout(() => {
    void fn();
  }, ms);
}

/**
 * Signs every attempt with the current timestamp over the same body and webhook-id, so a receiver
 * can dedupe retries by id while still rejecting a replayed old signature.
 */
export function createWebhookSender(config: WebhookSenderConfig): WebhookSender {
  assertValidWebhookSecret(config.secret);
  const webhook = new Webhook(config.secret);
  const doFetch = config.fetch ?? globalThis.fetch;
  const now = config.now ?? Date.now;
  const schedule = config.schedule ?? defaultSchedule;
  const newEventId = config.newEventId ?? ((): string => crypto.randomUUID());
  const retryDelaysMs = config.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  if (retryDelaysMs.length === 0) {
    throw new WebhookConfigError('retryDelaysMs must contain at least one delay');
  }
  const maxAgeMs = config.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const attemptTimeoutMs = config.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
  const maxDeliveries = config.maxDeliveries ?? DEFAULT_MAX_DELIVERIES;
  if (!Number.isSafeInteger(maxDeliveries) || maxDeliveries <= 0) {
    throw new WebhookConfigError('maxDeliveries must be a positive safe integer');
  }

  const deliveriesList: InternalDelivery[] = [];

  /**
   * Drops the oldest finished records until the list fits. A `pending` record is never dropped, so
   * a burst of retries can leave the list above the cap. Removing a record only forgets it for
   * `deliveries()`; a scheduled retry still holds its own reference and keeps delivering.
   */
  function prune(): void {
    while (deliveriesList.length > maxDeliveries) {
      const index = deliveriesList.findIndex(
        (delivery) => delivery.state === 'delivered' || delivery.state === 'exhausted',
      );
      if (index === -1) {
        return;
      }
      deliveriesList.splice(index, 1);
    }
  }

  function markFinished(delivery: InternalDelivery, state: 'delivered' | 'exhausted'): void {
    delivery.state = state;
    prune();
  }

  function nextDelay(attempts: number): number | undefined {
    return retryDelaysMs[Math.min(attempts - 1, retryDelaysMs.length - 1)];
  }

  async function postOnce(
    delivery: InternalDelivery,
    timestampSeconds: number,
    signature: string,
  ): Promise<PostOutcome> {
    try {
      const response = await doFetch(config.url, {
        method: 'POST',
        headers: {
          'webhook-id': delivery.eventId,
          'webhook-timestamp': String(timestampSeconds),
          'webhook-signature': signature,
          'content-type': 'application/json',
        },
        body: delivery.body,
        signal: AbortSignal.timeout(attemptTimeoutMs),
      });
      // Every non-2xx status is retried, including 4xx: the receiver may be mid-deploy.
      if (response.status >= 200 && response.status < 300) {
        return { ok: true };
      }
      return { ok: false, reason: `http ${response.status}` };
    } catch (error) {
      // Rejected fetch (connection refused) and a timed-out abort both count as a failed attempt.
      // Record only the error name: a message can carry the URL, headers or secret.
      if (
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
      ) {
        return { ok: false, reason: 'timeout' };
      }
      if (error instanceof Error) {
        return { ok: false, reason: `network: ${error.name}` };
      }
      return { ok: false, reason: 'network: unknown' };
    }
  }

  function scheduleRetry(delivery: InternalDelivery): void {
    const delay = nextDelay(delivery.attempts);
    if (delay === undefined) {
      markFinished(delivery, 'exhausted');
      return;
    }
    const nextStartAt = now() + delay;
    if (nextStartAt - delivery.firstAttemptAt > maxAgeMs) {
      markFinished(delivery, 'exhausted');
      return;
    }
    schedule(() => attempt(delivery), delay);
  }

  async function attempt(delivery: InternalDelivery): Promise<void> {
    const startedAt = now();
    delivery.attempts += 1;
    const timestampSeconds = Math.floor(startedAt / 1000);
    const signature = webhook.sign(
      delivery.eventId,
      new Date(timestampSeconds * 1000),
      delivery.body,
    );
    const outcome = await postOnce(delivery, timestampSeconds, signature);
    if (outcome.ok) {
      delivery.lastError = undefined;
      markFinished(delivery, 'delivered');
      return;
    }
    delivery.lastError = outcome.reason;
    scheduleRetry(delivery);
  }

  return {
    // Synchronous, no network: the caller has already saved the payout, so a slow or failing
    // receiver must never delay or fail that response. The first attempt runs through `schedule(0)`.
    publish(payout) {
      const eventId = newEventId();
      const createdAt = now();
      const event = buildEvent(payout, eventId, createdAt);
      if (!event) {
        return;
      }
      const delivery: InternalDelivery = {
        eventId,
        body: JSON.stringify(event),
        firstAttemptAt: createdAt,
        attempts: 0,
        state: 'pending',
        lastError: undefined,
      };
      deliveriesList.push(delivery);
      prune();
      schedule(() => attempt(delivery), 0);
    },

    deliveries() {
      return deliveriesList.map((delivery) => ({
        eventId: delivery.eventId,
        attempts: delivery.attempts,
        state: delivery.state,
        ...(delivery.lastError !== undefined ? { lastError: delivery.lastError } : {}),
      }));
    },
  };
}
