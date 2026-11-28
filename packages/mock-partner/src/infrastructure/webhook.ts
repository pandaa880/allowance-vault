import { Webhook, WebhookVerificationError } from 'standardwebhooks';
import { webhookEventSchema, type WebhookEvent } from '../application/schemas.js';
import { InvalidRequest } from '../domain/errors.js';
import type { Payout } from '../domain/payout.js';
import { err, ok, type Result } from '../domain/result.js';
import type { FetchLike } from './mock-partner-client.js';

export const WEBHOOK_SECRET_PREFIX = 'whsec_';
export const GENERATED_SECRET_BYTES = 32;
export const MIN_WEBHOOK_SECRET_BYTES = 24;

/** Retry delays between delivery attempts; the last entry repeats for later attempts. */
export const DEFAULT_RETRY_DELAYS_MS: readonly [number, number, number, number, number, number] = [
  5_000,
  5 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
  5 * 60 * 60_000,
  10 * 60 * 60_000,
];
export const DEFAULT_MAX_AGE_MS = 72 * 60 * 60_000;
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 10_000;

export type WebhookVerifyError =
  | 'missing_headers'
  | 'bad_signature'
  | 'stale_timestamp'
  | 'invalid_payload';

export type DeliveryState = 'pending' | 'delivered' | 'exhausted';

export interface WebhookDelivery {
  readonly eventId: string;
  readonly attempts: number;
  readonly state: DeliveryState;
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
}

export interface WebhookSender {
  enqueue(payout: Payout): Promise<void>;
  deliveries(): readonly WebhookDelivery[];
}

function base64DecodeLength(encoded: string): number {
  return atob(encoded).length;
}

/**
 * A malformed secret is a programmer error, so it throws. The message never contains the secret.
 * The 24-byte minimum matches the smallest key Standard Webhooks endpoints are expected to accept.
 */
function assertValidSecret(secret: string): void {
  if (typeof secret !== 'string' || !secret.startsWith(WEBHOOK_SECRET_PREFIX)) {
    throw new InvalidRequest(`webhook secret must start with "${WEBHOOK_SECRET_PREFIX}"`);
  }
  const encoded = secret.slice(WEBHOOK_SECRET_PREFIX.length);
  if (encoded.length === 0 || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new InvalidRequest('webhook secret is not valid base64');
  }
  let decodedLength: number;
  try {
    decodedLength = base64DecodeLength(encoded);
  } catch {
    throw new InvalidRequest('webhook secret is not valid base64');
  }
  if (decodedLength < MIN_WEBHOOK_SECRET_BYTES) {
    throw new InvalidRequest(
      `webhook secret must decode to at least ${MIN_WEBHOOK_SECRET_BYTES} bytes`,
    );
  }
}

function base64Encode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/** Generates a `whsec_` + base64 secret backed by 32 random bytes. */
export function generateWebhookSecret(): string {
  const bytes = new Uint8Array(GENERATED_SECRET_BYTES);
  crypto.getRandomValues(bytes);
  return `${WEBHOOK_SECRET_PREFIX}${base64Encode(bytes)}`;
}

function toHeaderRecord(
  headers: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const record: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) {
      record[name] = value;
    }
  }
  return record;
}

function mapVerificationError(error: unknown): WebhookVerifyError {
  if (!(error instanceof WebhookVerificationError)) {
    return 'bad_signature';
  }
  if (error.message === 'Missing required headers') {
    return 'missing_headers';
  }
  if (
    error.message === 'Message timestamp too old' ||
    error.message === 'Message timestamp too new'
  ) {
    return 'stale_timestamp';
  }
  return 'bad_signature';
}

/**
 * Verifies the signature over the exact raw body, then validates the parsed event with zod.
 * Expected refusals are Result values; only a malformed secret throws.
 */
export function verifyWebhook(
  rawBody: string,
  headers: Readonly<Record<string, string | undefined>>,
  secret: string,
): Result<WebhookEvent, WebhookVerifyError> {
  assertValidSecret(secret);
  const webhook = new Webhook(secret);

  try {
    webhook.verify(rawBody, toHeaderRecord(headers), { jsonParse: false });
  } catch (error) {
    return err(mapVerificationError(error));
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return err('invalid_payload');
  }

  const parsed = webhookEventSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return err('invalid_payload');
  }
  return ok(parsed.data);
}

interface InternalDelivery {
  readonly eventId: string;
  readonly body: string;
  attempts: number;
  state: DeliveryState;
  firstAttemptAt: number | null;
}

function buildEvent(payout: Payout, eventId: string, createdAt: number): WebhookEvent | undefined {
  if (payout.status !== 'paid' && payout.status !== 'failed') {
    return undefined;
  }
  return {
    id: eventId,
    type: payout.status === 'paid' ? 'payout.paid' : 'payout.failed',
    createdAt,
    data: {
      payoutId: payout.id,
      reference: payout.reference,
      status: payout.status,
      amount: payout.amount,
      currency: payout.currency,
    },
  };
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
  assertValidSecret(config.secret);
  const webhook = new Webhook(config.secret);
  const doFetch = config.fetch ?? globalThis.fetch;
  const now = config.now ?? Date.now;
  const schedule = config.schedule ?? defaultSchedule;
  const newEventId = config.newEventId ?? ((): string => crypto.randomUUID());
  const retryDelaysMs = config.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  if (retryDelaysMs.length === 0) {
    throw new InvalidRequest('retryDelaysMs must contain at least one delay');
  }
  const maxAgeMs = config.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const attemptTimeoutMs = config.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;

  const deliveriesList: InternalDelivery[] = [];

  function nextDelay(attempts: number): number | undefined {
    return retryDelaysMs[Math.min(attempts - 1, retryDelaysMs.length - 1)];
  }

  async function postOnce(
    delivery: InternalDelivery,
    timestampSeconds: number,
    signature: string,
  ): Promise<boolean> {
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
      return response.status >= 200 && response.status < 300;
    } catch {
      // Rejected fetch (connection refused) and a timed-out abort both count as a failed attempt.
      return false;
    }
  }

  function scheduleRetry(delivery: InternalDelivery): void {
    const delay = nextDelay(delivery.attempts);
    if (delay === undefined) {
      delivery.state = 'exhausted';
      return;
    }
    const nextStartAt = now() + delay;
    if (delivery.firstAttemptAt !== null && nextStartAt - delivery.firstAttemptAt > maxAgeMs) {
      delivery.state = 'exhausted';
      return;
    }
    schedule(() => attempt(delivery), delay);
  }

  async function attempt(delivery: InternalDelivery): Promise<void> {
    const startedAt = now();
    if (delivery.firstAttemptAt === null) {
      delivery.firstAttemptAt = startedAt;
    }
    delivery.attempts += 1;
    const timestampSeconds = Math.floor(startedAt / 1000);
    const signature = webhook.sign(
      delivery.eventId,
      new Date(timestampSeconds * 1000),
      delivery.body,
    );
    const delivered = await postOnce(delivery, timestampSeconds, signature);
    if (delivered) {
      delivery.state = 'delivered';
      return;
    }
    scheduleRetry(delivery);
  }

  return {
    async enqueue(payout) {
      const eventId = newEventId();
      const event = buildEvent(payout, eventId, now());
      if (!event) {
        return;
      }
      const delivery: InternalDelivery = {
        eventId,
        body: JSON.stringify(event),
        attempts: 0,
        state: 'pending',
        firstAttemptAt: null,
      };
      deliveriesList.push(delivery);
      await attempt(delivery);
    },

    deliveries() {
      return deliveriesList.map((delivery) => ({
        eventId: delivery.eventId,
        attempts: delivery.attempts,
        state: delivery.state,
      }));
    },
  };
}
