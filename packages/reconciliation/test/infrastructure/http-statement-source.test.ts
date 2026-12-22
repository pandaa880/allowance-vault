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

  it('M7 a failed request is an error, not an empty statement', async () => {
    await expect(source(new Response('', { status: 503 })).statement(0, 1)).rejects.toThrow(
      'status 503',
    );
  });
});
