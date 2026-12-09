export const PARTNER_ERROR_CODES = [
  'validation_error',
  'idempotency_conflict',
  'in_progress',
  'not_found',
  'quote_not_found',
  'quote_expired',
  'quote_already_used',
  'invalid_state',
  'internal_error',
] as const;

export type PartnerErrorCode = (typeof PARTNER_ERROR_CODES)[number];

export interface PartnerErrorBody {
  readonly error: {
    readonly code: PartnerErrorCode | (string & {});
    readonly message: string;
  };
}

/** Caller or configuration bug (invalid URL, negative timeout, malformed intent). */
export class InvalidRequest extends Error {
  override readonly name = 'InvalidRequest';
}

/** Webhook setup bug (bad secret, empty retry policy). Distinct from HTTP request validation. */
export class WebhookConfigError extends Error {
  override readonly name = 'WebhookConfigError';
}

export type SubmitError =
  | { readonly kind: 'IdempotencyConflict'; readonly message: string }
  | {
      readonly kind: 'InProgress';
      readonly retryAfterSeconds: number | null;
      readonly message: string;
    }
  | { readonly kind: 'ValidationError'; readonly message: string }
  /** Definite refusal before any debit (ADR 0014): the caller may re-quote and try again. */
  | { readonly kind: 'QuoteExpired'; readonly message: string }
  | { readonly kind: 'Timeout'; readonly message: string }
  | { readonly kind: 'TransportError'; readonly message: string }
  | {
      readonly kind: 'UnexpectedStatus';
      readonly status: number;
      readonly code: string | null;
      readonly message: string;
    }
  | { readonly kind: 'MalformedResponse'; readonly status: number; readonly message: string };

export type QuoteError =
  | { readonly kind: 'ValidationError'; readonly message: string }
  | { readonly kind: 'Timeout'; readonly message: string }
  | { readonly kind: 'TransportError'; readonly message: string }
  | {
      readonly kind: 'UnexpectedStatus';
      readonly status: number;
      readonly code: string | null;
      readonly message: string;
    }
  | { readonly kind: 'MalformedResponse'; readonly status: number; readonly message: string };

export type ReverseError =
  | { readonly kind: 'NotFound'; readonly message: string }
  | { readonly kind: 'InvalidState'; readonly message: string };

export type EnquireError =
  | { readonly kind: 'NotFound'; readonly reference: string; readonly message: string }
  | { readonly kind: 'Timeout'; readonly message: string }
  | { readonly kind: 'TransportError'; readonly message: string }
  | {
      readonly kind: 'UnexpectedStatus';
      readonly status: number;
      readonly code: string | null;
      readonly message: string;
    }
  | { readonly kind: 'MalformedResponse'; readonly status: number; readonly message: string };
