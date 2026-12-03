import { afterEach, describe, expect, it } from 'vitest';
import {
  InMemoryPayoutStore,
  InvalidRequest,
  MockPartnerClient,
  type FetchLike,
  type PartnerPort,
} from '../../src/index.js';
import { startTestPartner, type StartedTestPartner } from '../support/http-server.js';

let runningServer: StartedTestPartner | undefined;

afterEach(async () => {
  if (runningServer) {
    const server = runningServer;
    runningServer = undefined;
    await server.close();
  }
});

const badSchemaFetch: FetchLike = async () =>
  new Response(JSON.stringify({ unexpected: true }), {
    status: 201,
    headers: { 'content-type': 'application/json' },
  });

const nonJsonFetch: FetchLike = async () => new Response('not json', { status: 200 });

function streamErrorResponse(error: unknown, status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(error);
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('MockPartnerClient (against real in-process @hono/node-server)', () => {
  it('submits a payout and enquires it cleanly', async () => {
    runningServer = await startTestPartner({ mode: 'strong', now: () => 42_000 });
    const client: PartnerPort = new MockPartnerClient({
      baseUrl: runningServer.baseUrl,
      timeoutMs: 2_000,
    });

    const submitResult = await client.submit({
      idempotencyKey: 'client-key-1',
      amount: '150000',
      currency: 'INR',
      reference: 'claim-client-1',
    });

    expect(submitResult.ok).toBe(true);
    if (!submitResult.ok) return;
    expect(submitResult.value).toMatchObject({
      reference: 'claim-client-1',
      status: 'paid',
    });
    expect(submitResult.value.payoutId.length).toBeGreaterThan(0);

    const enquireResult = await client.enquire('claim-client-1');
    expect(enquireResult).toEqual({
      ok: true,
      value: {
        id: submitResult.value.payoutId,
        amount: '150000',
        currency: 'INR',
        reference: 'claim-client-1',
        status: 'paid',
        metadata: { claimId: 'claim-client-1' },
        createdAt: 42_000,
      },
    });
  });

  it('handles idempotent replay and returns typed IdempotencyConflict on body mismatch', async () => {
    runningServer = await startTestPartner({ mode: 'strong' });
    const client = new MockPartnerClient({
      baseUrl: runningServer.baseUrl,
      timeoutMs: 2_000,
    });

    const first = await client.submit({
      idempotencyKey: 'client-key-replay',
      amount: '50000',
      currency: 'INR',
      reference: 'claim-replay',
    });
    const replay = await client.submit({
      idempotencyKey: 'client-key-replay',
      amount: '50000',
      currency: 'INR',
      reference: 'claim-replay',
    });

    expect(first).toEqual(replay);

    const conflict = await client.submit({
      idempotencyKey: 'client-key-replay',
      amount: '99999',
      currency: 'INR',
      reference: 'claim-replay',
    });
    expect(conflict).toMatchObject({
      ok: false,
      error: { kind: 'IdempotencyConflict' },
    });
  });

  it('returns typed InProgress error with Retry-After when duplicate arrives during flight', async () => {
    let markEntered: (() => void) | undefined;
    let releaseFirst: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    runningServer = await startTestPartner({
      mode: 'strong',
      onExecute: async () => {
        markEntered?.();
        await gate;
      },
    });
    const client = new MockPartnerClient({
      baseUrl: runningServer.baseUrl,
      timeoutMs: 2_000,
    });

    const firstPromise = client.submit({
      idempotencyKey: 'client-inflight',
      amount: '1000',
      currency: 'INR',
      reference: 'claim-inflight',
    });
    await entered;

    const secondResult = await client.submit({
      idempotencyKey: 'client-inflight',
      amount: '1000',
      currency: 'INR',
      reference: 'claim-inflight',
    });

    expect(secondResult).toMatchObject({
      ok: false,
      error: { kind: 'InProgress', retryAfterSeconds: 1 },
    });

    releaseFirst?.();
    const firstResult = await firstPromise;
    expect(firstResult.ok).toBe(true);
  });

  it('returns typed Timeout error when server hangs past client timeoutMs', async () => {
    const store = new InMemoryPayoutStore();
    let markCompleted: (() => void) | undefined;
    const completed = new Promise<void>((resolve) => {
      markCompleted = resolve;
    });
    const originalComplete = store.completeIdempotencyKey.bind(store);
    store.completeIdempotencyKey = async (key, startedAt, responseStatus, responseBody) => {
      await originalComplete(key, startedAt, responseStatus, responseBody);
      markCompleted?.();
    };

    runningServer = await startTestPartner({ mode: 'strong', timeout: 'hang', store });
    const deterministicTimeoutFetch: FetchLike = (input, init) => {
      const controller = new AbortController();
      const signal = init?.signal
        ? AbortSignal.any([init.signal, controller.signal])
        : controller.signal;
      if (init?.method === 'POST') {
        void completed.then(() => {
          controller.abort(new DOMException('client timed out', 'TimeoutError'));
        });
      }
      return globalThis.fetch(input, { ...init, signal });
    };

    const client = new MockPartnerClient({
      baseUrl: runningServer.baseUrl,
      timeoutMs: 5_000,
      fetch: deterministicTimeoutFetch,
    });

    const result = await client.submit({
      idempotencyKey: 'client-timeout',
      amount: '42000',
      currency: 'INR',
      reference: 'claim-timeout',
    });

    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'Timeout' },
    });

    const enquiry = await client.enquire('claim-timeout');
    expect(enquiry.ok).toBe(true);
  });

  it('returns typed TransportError when server drops the connection', async () => {
    runningServer = await startTestPartner({ mode: 'strong', timeout: 'drop' });
    const client = new MockPartnerClient({
      baseUrl: runningServer.baseUrl,
      timeoutMs: 2_000,
    });

    const result = await client.submit({
      idempotencyKey: 'client-drop',
      amount: '42000',
      currency: 'INR',
      reference: 'claim-drop',
    });

    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'TransportError' },
    });
  });

  it('returns typed NotFound error on enquire for unknown reference', async () => {
    runningServer = await startTestPartner({ mode: 'strong' });
    const client = new MockPartnerClient({
      baseUrl: runningServer.baseUrl,
      timeoutMs: 2_000,
    });

    const result = await client.enquire('missing-claim');
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'NotFound', reference: 'missing-claim' },
    });
  });

  it('returns typed UnexpectedStatus on 5xx responses', async () => {
    runningServer = await startTestPartner({
      mode: 'strong',
      onExecute: async () => {
        throw new Error('server exploded');
      },
    });
    const client = new MockPartnerClient({
      baseUrl: runningServer.baseUrl,
      timeoutMs: 2_000,
    });

    const result = await client.submit({
      idempotencyKey: 'client-500',
      amount: '1000',
      currency: 'INR',
      reference: 'claim-500',
    });
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'UnexpectedStatus', status: 500, code: 'internal_error' },
    });
  });

  it('returns typed MalformedResponse when response body fails JSON or zod parsing', async () => {
    const client = new MockPartnerClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 1_000,
      fetch: badSchemaFetch,
    });

    const submitResult = await client.submit({
      idempotencyKey: 'k-malformed',
      amount: '1000',
      currency: 'INR',
      reference: 'claim-malformed',
    });
    expect(submitResult).toMatchObject({
      ok: false,
      error: { kind: 'MalformedResponse', status: 201 },
    });

    const enquireClient = new MockPartnerClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 1_000,
      fetch: nonJsonFetch,
    });

    const enquireResult = await enquireClient.enquire('claim-malformed');
    expect(enquireResult).toMatchObject({
      ok: false,
      error: { kind: 'MalformedResponse', status: 200 },
    });

    const non2xxNonJsonClient = new MockPartnerClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 1_000,
      fetch: async () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
    });
    expect(
      await non2xxNonJsonClient.submit({
        idempotencyKey: 'k-502-html',
        amount: '1000',
        currency: 'INR',
        reference: 'claim-502',
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'MalformedResponse', status: 502 },
    });
  });

  it('maps body-read errors in #readJson to Timeout, MalformedResponse (SyntaxError), or TransportError', async () => {
    const intent = {
      idempotencyKey: 'k-read-err',
      amount: '1000',
      currency: 'INR',
      reference: 'claim-read-err',
    };

    const timeoutBodyClient = new MockPartnerClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 1_000,
      fetch: async () => streamErrorResponse(new DOMException('body timed out', 'TimeoutError')),
    });
    expect(await timeoutBodyClient.submit(intent)).toMatchObject({
      ok: false,
      error: { kind: 'Timeout' },
    });

    const abortBodyClient = new MockPartnerClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 1_000,
      fetch: async () => streamErrorResponse(new DOMException('body aborted', 'AbortError')),
    });
    expect(await abortBodyClient.enquire('claim-read-err')).toMatchObject({
      ok: false,
      error: { kind: 'Timeout' },
    });

    const transportBodyClient = new MockPartnerClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 1_000,
      fetch: async () => streamErrorResponse(new TypeError('stream reset')),
    });
    expect(await transportBodyClient.submit(intent)).toMatchObject({
      ok: false,
      error: { kind: 'TransportError' },
    });
  });

  it('maps ValidationError on 400 and InProgress with missing or non-numeric Retry-After to null', async () => {
    const intent = {
      idempotencyKey: 'k-unit-errors',
      amount: '1000',
      currency: 'INR',
      reference: 'claim-unit-errors',
    };

    const validationClient = new MockPartnerClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 1_000,
      fetch: async () =>
        new Response(
          JSON.stringify({ error: { code: 'validation_error', message: 'invalid field' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
    });
    expect(await validationClient.submit(intent)).toEqual({
      ok: false,
      error: { kind: 'ValidationError', message: 'invalid field' },
    });

    const missingRetryAfterClient = new MockPartnerClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 1_000,
      fetch: async () =>
        new Response(JSON.stringify({ error: { code: 'in_progress', message: 'still running' } }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
    });
    expect(await missingRetryAfterClient.submit(intent)).toEqual({
      ok: false,
      error: { kind: 'InProgress', retryAfterSeconds: null, message: 'still running' },
    });

    const nonNumericRetryAfterClient = new MockPartnerClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 1_000,
      fetch: async () =>
        new Response(JSON.stringify({ error: { code: 'in_progress', message: 'still running' } }), {
          status: 409,
          headers: { 'content-type': 'application/json', 'Retry-After': 'Wed, 21 Oct 2015' },
        }),
    });
    expect(await nonNumericRetryAfterClient.submit(intent)).toEqual({
      ok: false,
      error: { kind: 'InProgress', retryAfterSeconds: null, message: 'still running' },
    });
  });

  it('returns UnexpectedStatus, Timeout, and TransportError from enquire (and bounds cyclic cause walk)', async () => {
    const unexpectedClient = new MockPartnerClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 1_000,
      fetch: async () =>
        new Response(JSON.stringify({ error: { code: 'internal_error', message: 'db down' } }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        }),
    });
    expect(await unexpectedClient.enquire('claim-500')).toEqual({
      ok: false,
      error: { kind: 'UnexpectedStatus', status: 500, code: 'internal_error', message: 'db down' },
    });

    const timeoutClient = new MockPartnerClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 1_000,
      fetch: async () => {
        throw new DOMException('request timed out', 'TimeoutError');
      },
    });
    expect(await timeoutClient.enquire('claim-timeout')).toMatchObject({
      ok: false,
      error: { kind: 'Timeout' },
    });

    const transportClient = new MockPartnerClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 1_000,
      fetch: async () => {
        throw new TypeError('connection refused');
      },
    });
    expect(await transportClient.enquire('claim-drop')).toMatchObject({
      ok: false,
      error: { kind: 'TransportError' },
    });

    const cyclicError = new TypeError('cyclic failure');
    Object.defineProperty(cyclicError, 'cause', { value: cyclicError });
    const cyclicClient = new MockPartnerClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 1_000,
      fetch: async () => {
        throw cyclicError;
      },
    });
    expect(await cyclicClient.enquire('claim-cyclic')).toMatchObject({
      ok: false,
      error: { kind: 'TransportError', message: 'cyclic failure' },
    });
  });

  it('throws InvalidRequest for programmer errors (invalid config or malformed arguments)', async () => {
    expect(() => new MockPartnerClient({ baseUrl: 'not-a-url', timeoutMs: 1000 })).toThrow(
      InvalidRequest,
    );
    expect(() => new MockPartnerClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 0 })).toThrow(
      InvalidRequest,
    );

    const client = new MockPartnerClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 1000 });
    await expect(client.enquire('')).rejects.toBeInstanceOf(InvalidRequest);
    await expect(
      client.submit({
        idempotencyKey: '',
        amount: '100',
        currency: 'INR',
        reference: 'claim-1',
      }),
    ).rejects.toBeInstanceOf(InvalidRequest);
  });

  it('forces metadata.claimId to the reference instead of trusting a caller-supplied value', async () => {
    runningServer = await startTestPartner({ mode: 'strong' });
    const client = new MockPartnerClient({
      baseUrl: runningServer.baseUrl,
      timeoutMs: 2_000,
    });

    const result = await client.submit({
      idempotencyKey: 'client-key-claimid',
      amount: '12000',
      currency: 'INR',
      reference: 'claim-authoritative',
      metadata: { claimId: 'caller-supplied', note: 'kept' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const stored =
      await runningServer.partner.store.findLatestPayoutByReference('claim-authoritative');
    expect(stored?.metadata).toEqual({ claimId: 'claim-authoritative', note: 'kept' });
  });
});
