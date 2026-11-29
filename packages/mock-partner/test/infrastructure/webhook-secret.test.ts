import { describe, expect, it } from 'vitest';
import {
  createWebhookSender,
  generateWebhookSecret,
  verifyWebhook,
  WebhookConfigError,
} from '../../src/index.js';

const WEBHOOK_SECRET_PREFIX = 'whsec_';

function captureError(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    if (!(error instanceof Error)) {
      throw new Error('expected an Error subclass', { cause: error });
    }
    return error;
  }
  throw new Error('expected the call to throw');
}

describe('webhook secret generation', () => {
  it('S1 generateWebhookSecret returns whsec_ plus base64 of 32 bytes', () => {
    const secret = generateWebhookSecret();
    expect(secret.startsWith(WEBHOOK_SECRET_PREFIX)).toBe(true);
    const decoded = atob(secret.slice(WEBHOOK_SECRET_PREFIX.length));
    expect(decoded.length).toBe(32);
  });

  it('S2 two calls return different secrets', () => {
    expect(generateWebhookSecret()).not.toBe(generateWebhookSecret());
  });

  it('S3 rejects malformed secrets with WebhookConfigError without echoing the secret', () => {
    const malformed = [
      'not_a_webhook_secret',
      'whsec_####not base64####',
      `${WEBHOOK_SECRET_PREFIX}${btoa('0123456789')}`,
    ];

    for (const secret of malformed) {
      const verifyError = captureError(() => verifyWebhook('{}', {}, secret));
      expect(verifyError).toBeInstanceOf(WebhookConfigError);
      expect(verifyError.message).not.toContain(secret);

      const senderError = captureError(() =>
        createWebhookSender({
          url: 'https://receiver.test/webhook',
          secret,
          fetch: async () => new Response(null, { status: 204 }),
          now: () => Date.now(),
          schedule: () => undefined,
          newEventId: () => 'evt_bad',
        }),
      );
      expect(senderError).toBeInstanceOf(WebhookConfigError);
      expect(senderError.message).not.toContain(secret);
    }
  });
});
