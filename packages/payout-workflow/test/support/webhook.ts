import { createHmac } from 'node:crypto';
import { createWebhookSender, type Payout } from '@allowance-vault/mock-partner';

export interface SignedWebhook {
  readonly body: string;
  readonly headers: Record<string, string>;
}

/** The Standard Webhooks v1 signature over an arbitrary body (same scheme the partner uses). */
export function signBody(
  secret: string,
  body: string,
  webhookId: string,
  timestampMs: number,
): string {
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const toSign = `${webhookId}.${Math.floor(timestampMs / 1000)}.${body}`;
  return `v1,${createHmac('sha256', key).update(toSign).digest('base64')}`;
}

/** A signed request for an arbitrary body, for crafting invalid-payload and tampering cases. */
export function signedBody(
  secret: string,
  body: string,
  timestampMs = Date.now(),
  webhookId = 'evt_test',
): SignedWebhook {
  return {
    body,
    headers: {
      'webhook-id': webhookId,
      'webhook-timestamp': String(Math.floor(timestampMs / 1000)),
      'webhook-signature': signBody(secret, body, webhookId, timestampMs),
      'content-type': 'application/json',
    },
  };
}

/**
 * Signs a webhook exactly as the mock partner would, without sockets: the sender's `fetch` is
 * intercepted to capture the signed request, and its `schedule` runs the attempt immediately.
 */
export function signedWebhook(
  secret: string,
  payout: Payout,
  nowMs = Date.now(),
  eventId = 'evt_test',
): SignedWebhook {
  let captured: { init: RequestInit } | undefined;
  const sender = createWebhookSender({
    url: 'http://receiver.test/webhooks/partner',
    secret,
    now: () => nowMs,
    newEventId: () => eventId,
    schedule: (fn) => {
      void fn();
    },
    fetch: async (_url, init) => {
      if (init) captured = { init };
      return new Response('ok');
    },
  });
  sender.publish(payout);
  if (!captured) throw new Error('webhook sender did not capture a request');
  const { body, headers } = captured.init;
  if (typeof body !== 'string') throw new Error('webhook sender sent a non-string body');
  return { body, headers: Object.fromEntries(new Headers(headers)) };
}

export function paidPayout(
  reference: string,
  amount: string,
  payoutId = 'po_webhook_1',
  currency = 'USDC',
): Payout {
  return {
    id: payoutId,
    amount,
    currency,
    reference,
    status: 'paid',
    metadata: { claimId: reference },
    createdAt: Date.now(),
  };
}

export function failedPayout(
  reference: string,
  amount: string,
  payoutId = 'po_webhook_1',
  currency = 'USDC',
): Payout {
  return {
    id: payoutId,
    amount,
    currency,
    reference,
    status: 'failed',
    metadata: { claimId: reference },
    createdAt: Date.now(),
  };
}

export function reversedPayout(
  reference: string,
  amount: string,
  reason: 'bank_return' | 'partner_recall' | 'other',
  payoutId = 'po_webhook_1',
  currency = 'USDC',
): Payout {
  return {
    id: payoutId,
    amount,
    currency,
    reference,
    status: 'reversed',
    metadata: { claimId: reference },
    createdAt: Date.now(),
    reversedAt: Date.now(),
    reversalReason: reason,
  };
}
