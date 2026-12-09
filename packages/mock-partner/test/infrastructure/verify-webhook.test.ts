import { Webhook } from 'standardwebhooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateWebhookSecret, verifyWebhook, type WebhookEvent } from '../../src/index.js';
import { signWebhook, webhookHeaders } from '../support/webhook.js';

const BASE = 1_700_000_000_000;
const NOW_SECONDS = BASE / 1000;

type PaidOrFailedEvent = Exclude<WebhookEvent, { readonly type: 'payout.reversed' }>;

function makeEvent(overrides: Partial<PaidOrFailedEvent> = {}): PaidOrFailedEvent {
  return {
    id: 'evt_verify_1',
    type: 'payout.paid',
    createdAt: BASE,
    data: {
      payoutId: 'po_verify_1',
      reference: 'claim-verify-1',
      status: 'paid',
      amount: '150000',
      currency: 'INR',
    },
    ...overrides,
  };
}

function signed(
  secret: string,
  body: string,
  id = 'evt_verify_1',
  timestampMs = BASE,
): Record<string, string> {
  return webhookHeaders(id, timestampMs, signWebhook(secret, id, timestampMs, body));
}

beforeEach(() => {
  vi.useFakeTimers({ now: BASE });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('verifyWebhook', () => {
  it('V1 accepts a valid event and returns the parsed value', () => {
    const secret = generateWebhookSecret();
    const event = makeEvent();
    const body = JSON.stringify(event);

    const result = verifyWebhook(body, signed(secret, body), secret);

    expect(result).toEqual({ ok: true, value: event });
  });

  it('V2 rejects a body changed by one character after signing', () => {
    const secret = generateWebhookSecret();
    const body = JSON.stringify(makeEvent());
    const headers = signed(secret, body);

    expect(verifyWebhook(body.replace('150000', '150001'), headers, secret)).toEqual({
      ok: false,
      error: 'bad_signature',
    });
  });

  it('V3 rejects a re-serialised body, proving the raw bytes are signed', () => {
    const secret = generateWebhookSecret();
    const event = makeEvent();
    const body = JSON.stringify(event);
    const headers = signed(secret, body);
    const reserialised = JSON.stringify({
      data: event.data,
      createdAt: event.createdAt,
      type: event.type,
      id: event.id,
    });

    expect(verifyWebhook(reserialised, headers, secret)).toEqual({
      ok: false,
      error: 'bad_signature',
    });
  });

  it('V4 rejects a signature made with a different secret', () => {
    const signingSecret = generateWebhookSecret();
    const verifyingSecret = generateWebhookSecret();
    const body = JSON.stringify(makeEvent());

    expect(verifyWebhook(body, signed(signingSecret, body), verifyingSecret)).toEqual({
      ok: false,
      error: 'bad_signature',
    });
  });

  it('V5 rejects a changed webhook-id header', () => {
    const secret = generateWebhookSecret();
    const body = JSON.stringify(makeEvent());
    const headers = signed(secret, body, 'evt_original');
    headers['webhook-id'] = 'evt_tampered';

    expect(verifyWebhook(body, headers, secret)).toEqual({
      ok: false,
      error: 'bad_signature',
    });
  });

  it('V6 reports missing_headers when any one required header is absent', () => {
    const secret = generateWebhookSecret();
    const body = JSON.stringify(makeEvent());
    const headers = signed(secret, body);

    for (const name of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
      const partial: Record<string, string> = { ...headers };
      delete partial[name];
      expect(verifyWebhook(body, partial, secret)).toEqual({
        ok: false,
        error: 'missing_headers',
      });
    }
  });

  it('V7 accepts mixed-case header names', () => {
    const secret = generateWebhookSecret();
    const event = makeEvent();
    const body = JSON.stringify(event);
    const lower = signed(secret, body);

    const mixed = {
      'Webhook-Id': lower['webhook-id'] ?? '',
      'Webhook-Timestamp': lower['webhook-timestamp'] ?? '',
      'Webhook-Signature': lower['webhook-signature'] ?? '',
    };

    expect(verifyWebhook(body, mixed, secret)).toEqual({ ok: true, value: event });
  });

  it('V8 rejects a non-numeric timestamp header as bad_signature', () => {
    const secret = generateWebhookSecret();
    const body = JSON.stringify(makeEvent());
    const headers = signed(secret, body);
    headers['webhook-timestamp'] = 'not-a-number';

    expect(verifyWebhook(body, headers, secret)).toEqual({
      ok: false,
      error: 'bad_signature',
    });
  });

  it('V9 rejects a timestamp 5 min + 1 s old but accepts exactly 5 min old', () => {
    const secret = generateWebhookSecret();
    const body = JSON.stringify(makeEvent());

    const staleMs = (NOW_SECONDS - 301) * 1000;
    expect(verifyWebhook(body, signed(secret, body, 'evt_verify_1', staleMs), secret)).toEqual({
      ok: false,
      error: 'stale_timestamp',
    });

    const freshMs = (NOW_SECONDS - 300) * 1000;
    expect(verifyWebhook(body, signed(secret, body, 'evt_verify_1', freshMs), secret).ok).toBe(
      true,
    );
  });

  it('V10 rejects a timestamp 5 min + 1 s in the future', () => {
    const secret = generateWebhookSecret();
    const body = JSON.stringify(makeEvent());
    const futureMs = (NOW_SECONDS + 301) * 1000;

    expect(verifyWebhook(body, signed(secret, body, 'evt_verify_1', futureMs), secret)).toEqual({
      ok: false,
      error: 'stale_timestamp',
    });
  });

  it('V11 accepts either secret during rotation and rejects a third', () => {
    const oldSecret = generateWebhookSecret();
    const newSecret = generateWebhookSecret();
    const thirdSecret = generateWebhookSecret();
    const body = JSON.stringify(makeEvent());

    const oldSignature = signWebhook(oldSecret, 'evt_verify_1', BASE, body);
    const newSignature = signWebhook(newSecret, 'evt_verify_1', BASE, body);
    const headers = {
      'webhook-id': 'evt_verify_1',
      'webhook-timestamp': String(NOW_SECONDS),
      'webhook-signature': `${oldSignature} ${newSignature}`,
    };

    expect(verifyWebhook(body, headers, oldSecret).ok).toBe(true);
    expect(verifyWebhook(body, headers, newSecret).ok).toBe(true);
    expect(verifyWebhook(body, headers, thirdSecret)).toEqual({
      ok: false,
      error: 'bad_signature',
    });
  });

  it('V12 rejects a correctly signed body that is not JSON', () => {
    const secret = generateWebhookSecret();
    const body = 'this body is not json';

    expect(verifyWebhook(body, signed(secret, body), secret)).toEqual({
      ok: false,
      error: 'invalid_payload',
    });
  });

  it('V13 rejects correctly signed JSON that fails the event schema', () => {
    const secret = generateWebhookSecret();
    const event = makeEvent();
    const bodies = [
      JSON.stringify({ ...event, type: 'payout.reversed' }),
      JSON.stringify({
        id: event.id,
        type: event.type,
        createdAt: event.createdAt,
        data: {
          payoutId: event.data.payoutId,
          status: event.data.status,
          amount: event.data.amount,
          currency: event.data.currency,
        },
      }),
      JSON.stringify({ ...event, data: { ...event.data, amount: 150000 } }),
      JSON.stringify({ ...event, extraTopLevelKey: 'nope' }),
    ];

    for (const body of bodies) {
      expect(verifyWebhook(body, signed(secret, body), secret)).toEqual({
        ok: false,
        error: 'invalid_payload',
      });
    }
  });

  it('V14 every refusal is ok:false with no value property', () => {
    const secret = generateWebhookSecret();
    const otherSecret = generateWebhookSecret();
    const body = JSON.stringify(makeEvent());
    const validHeaders = signed(secret, body);
    const missingHeader: Record<string, string> = { ...validHeaders };
    delete missingHeader['webhook-signature'];
    const staleMs = (NOW_SECONDS - 301) * 1000;

    const refusals = [
      verifyWebhook(body.replace('150000', '150001'), validHeaders, secret),
      verifyWebhook(body, signed(otherSecret, body), secret),
      verifyWebhook(body, missingHeader, secret),
      verifyWebhook(body, signed(secret, body, 'evt_verify_1', staleMs), secret),
    ];

    for (const result of refusals) {
      expect(result.ok).toBe(false);
      expect(result).not.toHaveProperty('value');
    }
  });
});

describe('verifyWebhook conjunction with the library signer', () => {
  it('the helper and the package signer agree on the wire format', () => {
    const secret = generateWebhookSecret();
    const body = JSON.stringify(makeEvent());
    const signature = new Webhook(secret).sign('evt_verify_1', new Date(BASE), body);
    const headers = webhookHeaders('evt_verify_1', BASE, signature);

    expect(verifyWebhook(body, headers, secret).ok).toBe(true);
  });
});
