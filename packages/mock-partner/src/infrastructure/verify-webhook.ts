import { Webhook, WebhookVerificationError } from 'standardwebhooks';
import { webhookEventSchema, type WebhookEvent } from '../application/schemas.js';
import { err, ok, type Result } from '../domain/result.js';
import { assertValidWebhookSecret } from './webhook-secret.js';

export type WebhookVerifyError =
  | 'missing_headers'
  | 'bad_signature'
  | 'stale_timestamp'
  | 'invalid_payload';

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

/**
 * Only a `WebhookVerificationError` is an expected refusal. Anything else is a bug and is
 * rethrown, so it cannot masquerade as a bad signature.
 *
 * The messages compared below are the library's exact wording. `standardwebhooks` is pinned to one
 * exact version; if an upgrade rewords any of them, tests V6, V9 and V10 fail, so this mapping is
 * re-checked before the pin moves.
 */
function mapVerificationError(error: unknown): WebhookVerifyError {
  if (!(error instanceof WebhookVerificationError)) {
    throw error;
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
  assertValidWebhookSecret(secret);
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
