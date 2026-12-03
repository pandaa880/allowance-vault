import { Hono, type Context } from 'hono';
import type { PayoutStore } from '../application/ports.js';
import { createPayoutService, type HttpResponseResult } from '../application/payout-service.js';
import {
  TIMEOUT_FAULTS,
  type NewPayoutOutcome,
  type PartnerMode,
  type TimeoutFault,
} from '../domain/payout.js';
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
  readonly onExecute?: (ctx: {
    readonly reference: string;
    readonly idempotencyKey: string | undefined;
  }) => Promise<void>;
}

export interface MockPartnerHandle {
  readonly app: Hono<{ Bindings: NodeHttpBindings }>;
  readonly store: PayoutStore;
  forgetKey(key: string): Promise<void>;
  forgetReference(reference: string): Promise<void>;
  abortHangingRequests(): void;
}

function parseFaultHeader(raw: string | undefined): TimeoutFault | undefined | 'invalid' {
  if (raw === undefined) {
    return undefined;
  }
  const normalized = raw.trim();
  const matched = TIMEOUT_FAULTS.find((fault) => fault === normalized);
  return matched ?? 'invalid';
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

  const service = createPayoutService({
    mode: config.mode,
    store,
    newPayoutId: config.newPayoutId ?? defaultNewId,
    ...(config.now ? { now: config.now } : {}),
    ...(config.keyTtlMs !== undefined ? { keyTtlMs: config.keyTtlMs } : {}),
    ...(config.enquiryNotFoundDelayMs !== undefined
      ? { enquiryNotFoundDelayMs: config.enquiryNotFoundDelayMs }
      : {}),
    ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
    ...(config.outcome !== undefined ? { outcome: config.outcome } : {}),
    ...(events !== undefined ? { events } : {}),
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
      return c.json(
        {
          error: {
            code: 'validation_error',
            message: 'request body must be valid JSON',
          },
        },
        400,
      );
    }

    const outcome = await service.submitPayout({
      rawBody,
      idempotencyKey: c.req.header('Idempotency-Key'),
      faultHeader,
    });
    return sendOutcome(c, outcome);
  });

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
    forgetKey: (key) => service.forgetKey(key),
    forgetReference: (reference) => service.forgetReference(reference),
    abortHangingRequests,
  };
}
