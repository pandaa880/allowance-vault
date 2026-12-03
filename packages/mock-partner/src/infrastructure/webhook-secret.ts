import { WebhookConfigError } from '../domain/errors.js';

export const WEBHOOK_SECRET_PREFIX = 'whsec_';
export const GENERATED_SECRET_BYTES = 32;
export const MIN_WEBHOOK_SECRET_BYTES = 24;

function base64Encode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/**
 * A malformed secret is a programmer error, so it throws. The message never contains the secret.
 * The 24-byte minimum matches the smallest key Standard Webhooks endpoints are expected to accept.
 */
export function assertValidWebhookSecret(secret: string): void {
  if (!secret.startsWith(WEBHOOK_SECRET_PREFIX)) {
    throw new WebhookConfigError(`webhook secret must start with "${WEBHOOK_SECRET_PREFIX}"`);
  }
  const encoded = secret.slice(WEBHOOK_SECRET_PREFIX.length);
  if (encoded.length === 0 || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new WebhookConfigError('webhook secret is not valid base64');
  }
  let decodedLength: number;
  try {
    decodedLength = atob(encoded).length;
  } catch {
    throw new WebhookConfigError('webhook secret is not valid base64');
  }
  if (decodedLength < MIN_WEBHOOK_SECRET_BYTES) {
    throw new WebhookConfigError(
      `webhook secret must decode to at least ${MIN_WEBHOOK_SECRET_BYTES} bytes`,
    );
  }
}

/** Generates a `whsec_` + base64 secret backed by 32 random bytes. */
export function generateWebhookSecret(): string {
  const bytes = new Uint8Array(GENERATED_SECRET_BYTES);
  crypto.getRandomValues(bytes);
  return `${WEBHOOK_SECRET_PREFIX}${base64Encode(bytes)}`;
}
