import { Webhook } from 'standardwebhooks';
import { vi } from 'vitest';
import type { FetchLike, Payout } from '../../src/index.js';

export interface WebhookRequest {
  readonly url: string;
  readonly body: string;
  readonly headers: Record<string, string>;
  readonly signal: AbortSignal | undefined;
  readonly atMs: number;
}

export type WebhookResponder = (
  request: WebhookRequest,
  attempt: number,
) => Response | Promise<Response>;

export interface RecordingFetch {
  readonly fetch: FetchLike;
  readonly requests: WebhookRequest[];
}

export function createRecordingFetch(responder: WebhookResponder): RecordingFetch {
  const requests: WebhookRequest[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const request: WebhookRequest = {
      url,
      body: typeof init?.body === 'string' ? init.body : '',
      headers,
      signal: init?.signal ?? undefined,
      atMs: Date.now(),
    };
    requests.push(request);
    return responder(request, requests.length);
  };
  return { fetch, requests };
}

export interface ManualScheduler {
  readonly schedule: (fn: () => void | Promise<void>, ms: number) => void;
  /** Runs every task already due at the current clock, without moving the clock. */
  flush(): Promise<void>;
  advanceBy(ms: number): Promise<void>;
  pendingCount(): number;
}

/**
 * Drives injected `schedule` callbacks against the fake Vitest clock: each due task runs at the
 * instant it was scheduled for, so attempt timestamps stay exact.
 */
export function createManualScheduler(): ManualScheduler {
  interface Task {
    readonly at: number;
    readonly seq: number;
    readonly fn: () => void | Promise<void>;
  }
  const tasks: Task[] = [];
  let seq = 0;

  function takeDue(target: number): Task | undefined {
    const next = tasks
      .toSorted((a, b) => a.at - b.at || a.seq - b.seq)
      .find((task) => task.at <= target);
    if (!next) {
      return undefined;
    }
    const [task] = tasks.splice(tasks.indexOf(next), 1);
    return task;
  }

  return {
    schedule(fn, ms) {
      tasks.push({ at: Date.now() + ms, seq: seq++, fn });
    },
    async flush() {
      for (;;) {
        const task = tasks
          .toSorted((a, b) => a.at - b.at || a.seq - b.seq)
          .find((candidate) => candidate.at <= Date.now());
        if (!task) {
          break;
        }
        tasks.splice(tasks.indexOf(task), 1);
        await task.fn();
      }
    },
    async advanceBy(ms) {
      const target = Date.now() + ms;
      for (;;) {
        const task = takeDue(target);
        if (!task) {
          break;
        }
        vi.setSystemTime(task.at);
        await task.fn();
      }
      vi.setSystemTime(target);
    },
    pendingCount() {
      return tasks.length;
    },
  };
}

export function makePayout(overrides: Partial<Payout> = {}): Payout {
  return {
    id: 'po_test_1',
    amount: '150000',
    currency: 'INR',
    reference: 'claim-1',
    status: 'paid',
    metadata: { claimId: 'claim-1' },
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

export function signWebhook(secret: string, id: string, timestampMs: number, body: string): string {
  return new Webhook(secret).sign(id, new Date(timestampMs), body);
}

export function webhookHeaders(
  id: string,
  timestampMs: number,
  signature: string,
): Record<string, string> {
  return {
    'webhook-id': id,
    'webhook-timestamp': String(Math.floor(timestampMs / 1000)),
    'webhook-signature': signature,
  };
}
