import { Hono, type Context } from 'hono';
import type { ClaimWorker } from '../application/claim-worker.js';
import type { PayoutStore } from '../application/ports.js';
import { createPayoutService, type HttpResponseResult } from '../application/payout-service.js';
import { parseReversalRequest } from '../application/schemas.js';
import type { ReverseError } from '../domain/errors.js';
import {
  TIMEOUT_FAULTS,
  type NewPayoutOutcome,
  type PartnerMode,
  type Payout,
  type ReversalReason,
  type TimeoutFault,
} from '../domain/payout.js';
import type { FxConfig } from '../domain/quote.js';
import type { Result } from '../domain/result.js';
import { createChainMode, type ChainModeConfig } from './chain-mode.js';
import { InMemoryPayoutStore } from './in-memory-payout-store.js';
import { createWebhookSender, type WebhookSenderConfig } from './webhook-sender.js';

// Structural typing keeps src/ independent of @types/node while still matching @hono/node-server HttpBindings.
interface NodeHttpBindings {
  readonly incoming?: {
    readonly socket?: {
      destroy(): void;
    };
  };
  readonly outgoing?: {
    destroy(): void;
  };
}

class FaultDroppedError extends Error {
  override readonly name = 'FaultDroppedError';
}

export interface MockPartnerConfig {
  readonly mode: PartnerMode;
  readonly now?: () => number;
  readonly keyTtlMs?: number;
  readonly enquiryNotFoundDelayMs?: number;
  readonly timeout?: TimeoutFault;
  readonly outcome?: NewPayoutOutcome;
  readonly webhook?: WebhookSenderConfig;
  readonly store?: PayoutStore;
  readonly newPayoutId?: () => string;
  readonly newQuoteId?: () => string;
  /** Rate, spread and quote lifetime; any field left out takes its default (ADR 0014). */
  readonly fx?: Partial<FxConfig>;
  /** Mounts `POST /_admin/payouts/:id/reverse`. Off by default. */
  readonly admin?: boolean;
  /**
   * Capture claims on chain before paying INR (ADR 0018). Start the handle's `claims.run`, or
   * nothing gets past `pending`.
   */
  readonly chain?: ChainModeConfig;
  readonly onExecute?: (ctx: {
    readonly reference: string;
    readonly idempotencyKey: string | undefined;
  }) => Promise<void>;
}

export interface MockPartnerHandle {
  readonly app: Hono<{ Bindings: NodeHttpBindings }>;
  readonly store: PayoutStore;
  /** Test hook: moves the base rate for quotes created afterwards; bound quotes keep theirs. */
  setBaseRate(paisePerUsdc: bigint): void;
  reversePayout(id: string, reason: ReversalReason): Promise<Result<Payout, ReverseError>>;
  forgetKey(key: string): Promise<void>;
  forgetReference(reference: string): Promise<void>;
  abortHangingRequests(): void;
  /** Only in chain mode. */
  readonly claims?: ClaimWorker;
}

function parseFaultHeader(raw: string | undefined): TimeoutFault | undefined | 'invalid' {
  if (raw === undefined) {
    return undefined;
  }
  const normalized = raw.trim();
  const matched = TIMEOUT_FAULTS.find((fault) => fault === normalized);
  return matched ?? 'invalid';
}

function invalidJsonResponse(c: Context): Response {
  return c.json(
    { error: { code: 'validation_error', message: 'request body must be valid JSON' } },
    400,
  );
}

function alreadySentResponse(): Response {
  return new Response(null, { headers: { 'x-hono-already-sent': 'true' } });
}

export function createMockPartner(config: MockPartnerConfig): MockPartnerHandle {
  const store = config.store ?? new InMemoryPayoutStore();
  const events = config.webhook ? createWebhookSender(config.webhook) : undefined;
  let counter = 0;
  const defaultNewId = (): string => {
    counter += 1;
    return `po_mock_${counter}`;
  };

  const chain =
    config.chain &&
    createChainMode(config.chain, {
      store,
      now: config.now ?? Date.now,
      outcome: config.outcome ?? 'paid',
      events,
    });

  const service = createPayoutService({
    mode: config.mode,
    store,
    newPayoutId: config.newPayoutId ?? defaultNewId,
    ...(config.newQuoteId ? { newQuoteId: config.newQuoteId } : {}),
    ...(config.fx ? { fx: config.fx } : {}),
    ...(config.now ? { now: config.now } : {}),
    ...(config.keyTtlMs !== undefined ? { keyTtlMs: config.keyTtlMs } : {}),
    ...(config.enquiryNotFoundDelayMs !== undefined
      ? { enquiryNotFoundDelayMs: config.enquiryNotFoundDelayMs }
      : {}),
    ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
    ...(config.outcome !== undefined ? { outcome: config.outcome } : {}),
    ...(events !== undefined ? { events } : {}),
    ...(chain ? { claims: chain.gate } : {}),
    ...(config.onExecute ? { onExecute: config.onExecute } : {}),
  });

  const hangingCleanups = new Set<() => void>();

  function abortHangingRequests(): void {
    for (const cleanup of hangingCleanups) {
      cleanup();
    }
  }

  function hangUntilAborted(signal: AbortSignal): Promise<Response> {
    if (signal.aborted) {
      return Promise.resolve(alreadySentResponse());
    }
    return new Promise<Response>((resolve) => {
      const finish = (): void => {
        hangingCleanups.delete(finish);
        signal.removeEventListener('abort', finish);
        resolve(alreadySentResponse());
      };
      hangingCleanups.add(finish);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  const app = new Hono<{ Bindings: NodeHttpBindings }>();

  app.onError((error, c) => {
    if (error instanceof FaultDroppedError) {
      throw error;
    }
    return c.json(
      {
        error: {
          code: 'internal_error',
          message: error instanceof Error ? error.message : 'internal server error',
        },
      },
      500,
    );
  });

  function sendOutcome(
    c: Context<{ Bindings: NodeHttpBindings }>,
    outcome: HttpResponseResult,
  ): Response | Promise<Response> {
    if (outcome.headers) {
      for (const [name, value] of Object.entries(outcome.headers)) {
        c.header(name, value);
      }
    }
    if (outcome.kind === 'json_error') {
      return c.json(outcome.body, outcome.status);
    }

    if (outcome.fault === 'none') {
      return c.json(outcome.body, outcome.status);
    }
    if (outcome.fault === 'drop') {
      const socket = c.env?.incoming?.socket;
      if (socket) {
        socket.destroy();
        return alreadySentResponse();
      }
      if (c.env?.outgoing) {
        c.env.outgoing.destroy();
        return alreadySentResponse();
      }
      throw new FaultDroppedError('connection dropped by mock partner');
    }
    return hangUntilAborted(c.req.raw.signal);
  }

  app.post('/payouts', async (c) => {
    const faultHeader = parseFaultHeader(c.req.header('X-Mock-Fault'));
    if (faultHeader === 'invalid') {
      return c.json(
        {
          error: {
            code: 'validation_error',
            message: 'X-Mock-Fault must be one of: none, drop, hang',
          },
        },
        400,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return invalidJsonResponse(c);
    }

    const outcome = await service.submitPayout({
      rawBody,
      idempotencyKey: c.req.header('Idempotency-Key'),
      faultHeader,
    });
    return sendOutcome(c, outcome);
  });

  app.post('/quotes', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return invalidJsonResponse(c);
    }
    return sendOutcome(c, await service.createQuote(rawBody));
  });

  app.get('/statements', async (c) => {
    const result = await service.statement(c.req.query('from'), c.req.query('to'));
    if (!result.ok) {
      return sendOutcome(c, result.response);
    }
    return c.body(result.body, 200, { 'content-type': 'application/x-ndjson' });
  });

  if (config.admin === true) {
    app.post('/_admin/payouts/:id/reverse', async (c) => {
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return invalidJsonResponse(c);
      }
      const parsed = parseReversalRequest(rawBody);
      if (!parsed.ok) {
        return c.json({ error: { code: 'validation_error', message: parsed.message } }, 400);
      }
      const reversed = await service.reversePayout(c.req.param('id'), parsed.data.reason);
      if (reversed.ok) {
        return c.json(reversed.value, 200);
      }
      return reversed.error.kind === 'NotFound'
        ? c.json({ error: { code: 'not_found', message: reversed.error.message } }, 404)
        : c.json({ error: { code: 'invalid_state', message: reversed.error.message } }, 409);
    });
  }

  app.get('/payouts/:id', async (c) => {
    const outcome = await service.getPayoutById(c.req.param('id'));
    return sendOutcome(c, outcome);
  });

  app.get('/payouts', async (c) => {
    const outcome = await service.getPayoutByReference(c.req.query('reference') ?? '');
    return sendOutcome(c, outcome);
  });

  return {
    app,
    store,
    setBaseRate: (paisePerUsdc) => service.setBaseRate(paisePerUsdc),
    reversePayout: (id, reason) => service.reversePayout(id, reason),
    forgetKey: (key) => service.forgetKey(key),
    forgetReference: (reference) => service.forgetReference(reference),
    abortHangingRequests,
    ...(chain ? { claims: chain.worker } : {}),
  };
}
