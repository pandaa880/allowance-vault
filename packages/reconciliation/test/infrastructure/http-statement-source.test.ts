import { describe, expect, it } from 'vitest';
import {
  createHttpStatementSource,
  parseStatement,
  StatementError,
} from '../../src/infrastructure/http-statement-source.js';

const good = JSON.stringify({
  type: 'payout',
  status: 'paid',
  payoutId: 'po_1',
  reference: 'ref-1',
  amount: '9007199254740993',
  currency: 'USDC',
  at: 5,
});

const source = (response: Response) =>
  createHttpStatementSource({ baseUrl: 'http://partner.test', fetch: async () => response });

describe('statement source', () => {
  it('M7 parses amounts as exact bigints', () => {
    expect(parseStatement(`${good}\n`)[0]?.amount).toBe(9_007_199_254_740_993n);
  });

  it.each([
    ['not JSON', `${good}\nnope\n`],
    ['a blank line', `${good}\n\n${good}\n`],
    ['a number amount', `${good.replace('"9007199254740993"', '12')}\n`],
    ['a status that contradicts the type', `${good.replace('"paid"', '"reversed"')}\n`],
    ['a body cut before the final newline', `${good}\n${good}`],
  ])('M7 %s fails the whole statement', (_name, body) => {
    expect(() => parseStatement(body)).toThrow(StatementError);
  });

  it('M7 names the bad line', () => {
    expect(() => parseStatement(`${good}\n{}\n`)).toThrow('statement line 2 is malformed');
  });

  it('R9 gives up on a partner that never answers', async () => {
    const silent = createHttpStatementSource({
      baseUrl: 'http://partner.test',
      timeoutMs: 20,
      fetch: (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    });
    await expect(silent.statement(0, 1)).rejects.toThrow(StatementError);
  });

  it('R9 gives up on a body that never ends', async () => {
    const stalled = createHttpStatementSource({
      baseUrl: 'http://partner.test',
      timeoutMs: 20,
      fetch: async () => new Response(new ReadableStream()),
    });
    await expect(stalled.statement(0, 1)).rejects.toThrow(StatementError);
  });

  it('R9 refuses a body over the size cap, and takes one at the cap', async () => {
    const body = `${good}\n`;
    const capped = (maxBytes: number) =>
      createHttpStatementSource({
        baseUrl: 'http://partner.test',
        maxBytes,
        fetch: async () => new Response(body),
      }).statement(0, 1);
    await expect(capped(body.length)).resolves.toHaveLength(1);
    await expect(capped(body.length - 1)).rejects.toThrow('larger than');
  });

  it.each([201, 206])('R9 refuses status %i and cancels its body', async (status) => {
    let cancelled = false;
    const body = new ReadableStream({
      cancel: () => {
        cancelled = true;
      },
    });
    await expect(source(new Response(body, { status })).statement(0, 1)).rejects.toThrow(
      `status ${status}`,
    );
    expect(cancelled).toBe(true);
  });

  it('R9 refuses bytes that are not UTF-8 instead of replacing them', async () => {
    const bytes = new TextEncoder().encode(`${good}\n`);
    bytes[bytes.indexOf('-'.charCodeAt(0))] = 0xff;
    await expect(source(new Response(bytes)).statement(0, 1)).rejects.toThrow(StatementError);
  });

  it('M7 a failed request is an error, not an empty statement', async () => {
    await expect(source(new Response('', { status: 503 })).statement(0, 1)).rejects.toThrow(
      'status 503',
    );
  });
});
