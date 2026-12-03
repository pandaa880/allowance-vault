import { parseCreatePayoutRequest, partnerErrorBodySchema } from './schemas.js';
import type { PartnerHttpStatus, PayoutEventSink, PayoutStore } from './ports.js';
import type { PartnerErrorBody, PartnerErrorCode } from '../domain/errors.js';
import {
  DEFAULT_KEY_TTL_MS,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  canonicalJson,
  type CreatePayoutRequest,
  type NewPayoutOutcome,
  type PartnerMode,
  type Payout,
  type TimeoutFault,
} from '../domain/payout.js';

export interface PayoutServiceConfig {
  readonly mode: PartnerMode;
  readonly store: PayoutStore;
  readonly newPayoutId: () => string;
  readonly now?: () => number;
  readonly keyTtlMs?: number;
  readonly enquiryNotFoundDelayMs?: number;
  readonly timeout?: TimeoutFault;
  readonly outcome?: NewPayoutOutcome;
  readonly events?: PayoutEventSink;
  readonly onExecute?: (ctx: {
    readonly reference: string;
    readonly idempotencyKey: string | undefined;
  }) => Promise<void>;
}

export interface SubmitPayoutCommand {
  readonly rawBody: unknown;
  readonly idempotencyKey: string | undefined;
  readonly faultHeader: TimeoutFault | undefined;
}

export type HttpResponseResult =
  | {
      readonly kind: 'json';
      readonly status: PartnerHttpStatus;
      readonly body: unknown;
      readonly headers?: Readonly<Record<string, string>>;
      readonly fault: TimeoutFault;
    }
  | {
      readonly kind: 'json_error';
      readonly status: PartnerHttpStatus;
      readonly body: PartnerErrorBody;
      readonly headers?: Readonly<Record<string, string>>;
    };

export interface PayoutService {
  submitPayout(cmd: SubmitPayoutCommand): Promise<HttpResponseResult>;
  getPayoutById(id: string): Promise<HttpResponseResult>;
  getPayoutByReference(reference: string): Promise<HttpResponseResult>;
  forgetKey(key: string): Promise<void>;
  forgetReference(reference: string): Promise<void>;
}

function makeErrorBody(code: PartnerErrorCode, message: string): PartnerErrorBody {
  return { error: { code, message } };
}

export function createPayoutService(config: PayoutServiceConfig): PayoutService {
  const now = config.now ?? Date.now;
  const keyTtlMs = config.keyTtlMs ?? DEFAULT_KEY_TTL_MS;
  const enquiryNotFoundDelayMs = config.enquiryNotFoundDelayMs ?? 0;
  const defaultTimeout = config.timeout ?? 'none';
  const outcome = config.outcome ?? 'paid';

  async function executeNewPayout(
    request: CreatePayoutRequest,
    idempotencyKey: string | undefined,
    registerDedupe: boolean,
  ): Promise<
    | { readonly status: 201; readonly body: Payout }
    | { readonly status: 500; readonly body: PartnerErrorBody }
  > {
    try {
      if (config.onExecute) {
        await config.onExecute({
          reference: request.reference,
          idempotencyKey,
        });
      }
      const payout: Payout = {
        id: config.newPayoutId(),
        amount: request.amount,
        currency: request.currency,
        reference: request.reference,
        status: outcome,
        metadata: request.metadata,
        createdAt: now(),
      };
      await config.store.savePayout(payout, { registerDedupe });
      // Publish after the payout is durably saved: a debit-then-timeout caller still gets its HTTP
      // silence, but the receiver learns the outcome from the event. `publish` only builds the event
      // and schedules the first attempt; network work runs later, so a slow or failing receiver
      // cannot delay this response or turn a saved debit into a 500.
      config.events?.publish(payout);
      return { status: 201, body: payout };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'internal partner error';
      return { status: 500, body: makeErrorBody('internal_error', message) };
    }
  }

  async function handleStrongSubmit(
    request: CreatePayoutRequest,
    idempotencyKey: string | undefined,
    fault: TimeoutFault,
  ): Promise<HttpResponseResult> {
    if (idempotencyKey === undefined) {
      // Matches Stripe v1: a POST without Idempotency-Key is accepted but gets no replay
      // protection, so a retry creates a second payout.
      const result = await executeNewPayout(request, undefined, false);
      if (result.status === 500) {
        return { kind: 'json_error', status: 500, body: result.body };
      }
      return { kind: 'json', status: 201, body: result.body, fault };
    }

    const canonicalRequest = canonicalJson(request);
    const startedAt = now();
    const claim = await config.store.claimIdempotencyKey(
      {
        key: idempotencyKey,
        canonicalRequest,
        createdAt: startedAt,
        expiresAt: startedAt + keyTtlMs,
      },
      startedAt,
    );

    if (claim.outcome === 'exists') {
      if (claim.record.canonicalRequest !== canonicalRequest) {
        return {
          kind: 'json_error',
          status: 409,
          body: makeErrorBody(
            'idempotency_conflict',
            'Idempotency-Key was already used with a different request payload',
          ),
        };
      }
      if (claim.record.state === 'in_progress') {
        return {
          kind: 'json_error',
          status: 409,
          headers: { 'Retry-After': '1' },
          body: makeErrorBody(
            'in_progress',
            'A request with this Idempotency-Key is currently in progress',
          ),
        };
      }
      if (claim.record.responseStatus >= 400) {
        const parsedError = partnerErrorBodySchema.safeParse(claim.record.responseBody);
        return {
          kind: 'json_error',
          status: claim.record.responseStatus,
          body: parsedError.success
            ? parsedError.data
            : makeErrorBody('internal_error', 'stored error response is invalid'),
        };
      }
      // A replay performs no new execution, so it must answer normally. The timeout fault only
      // simulates a failure after a fresh execution, never on the replay itself.
      return {
        kind: 'json',
        status: claim.record.responseStatus,
        body: claim.record.responseBody,
        fault: 'none',
      };
    }

    const result = await executeNewPayout(request, idempotencyKey, false);
    await config.store.completeIdempotencyKey(
      idempotencyKey,
      startedAt,
      result.status,
      result.body,
    );
    if (result.status === 500) {
      return { kind: 'json_error', status: 500, body: result.body };
    }
    return { kind: 'json', status: 201, body: result.body, fault };
  }

  async function handleWeakSubmit(
    request: CreatePayoutRequest,
    idempotencyKey: string | undefined,
    fault: TimeoutFault,
  ): Promise<HttpResponseResult> {
    // Intentional check-then-save race across await (ADR 0011): weak-mode reference dedupe can fail
    // under concurrency. Do not add locking here.
    const existing = await config.store.findDedupedPayoutByReference(request.reference);
    if (existing) {
      // A dedupe hit performs no new execution: answer normally, never apply the timeout fault.
      return { kind: 'json', status: 200, body: existing, fault: 'none' };
    }

    const result = await executeNewPayout(request, idempotencyKey, true);
    if (result.status === 500) {
      return { kind: 'json_error', status: 500, body: result.body };
    }
    return { kind: 'json', status: 201, body: result.body, fault };
  }

  return {
    async submitPayout(cmd) {
      if (config.mode === 'strong' && cmd.idempotencyKey !== undefined) {
        if (
          cmd.idempotencyKey.length === 0 ||
          cmd.idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
        ) {
          return {
            kind: 'json_error',
            status: 400,
            body: makeErrorBody(
              'validation_error',
              `Idempotency-Key must be between 1 and ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
            ),
          };
        }
      }

      const parsed = parseCreatePayoutRequest(cmd.rawBody);
      if (!parsed.ok) {
        return {
          kind: 'json_error',
          status: 400,
          body: makeErrorBody('validation_error', parsed.message),
        };
      }

      const fault = cmd.faultHeader ?? defaultTimeout;
      if (config.mode === 'strong') {
        return handleStrongSubmit(parsed.data, cmd.idempotencyKey, fault);
      }
      return handleWeakSubmit(parsed.data, cmd.idempotencyKey, fault);
    },

    async getPayoutById(id) {
      if (id.length === 0) {
        return {
          kind: 'json_error',
          status: 400,
          body: makeErrorBody('validation_error', 'payout id is required'),
        };
      }
      const payout = await config.store.findPayoutById(id);
      if (!payout) {
        return {
          kind: 'json_error',
          status: 404,
          body: makeErrorBody('not_found', `payout ${id} not found`),
        };
      }
      return { kind: 'json', status: 200, body: payout, fault: 'none' };
    },

    async getPayoutByReference(reference) {
      if (reference.length === 0) {
        return {
          kind: 'json_error',
          status: 400,
          body: makeErrorBody('validation_error', 'reference query parameter is required'),
        };
      }
      const payout = await config.store.findLatestPayoutByReference(reference);
      if (!payout) {
        return {
          kind: 'json_error',
          status: 404,
          body: makeErrorBody('not_found', `payout for reference ${reference} not found`),
        };
      }
      if (config.mode === 'weak' && now() - payout.createdAt < enquiryNotFoundDelayMs) {
        return {
          kind: 'json_error',
          status: 404,
          body: makeErrorBody('not_found', `payout for reference ${reference} not found`),
        };
      }
      return { kind: 'json', status: 200, body: payout, fault: 'none' };
    },

    forgetKey: (key) => config.store.forgetIdempotencyKey(key),
    forgetReference: (reference) => config.store.forgetReferenceDedupe(reference),
  };
}
