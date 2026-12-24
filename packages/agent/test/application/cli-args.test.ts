/** The command line and what gets printed, pure. */
import { describe, expect, it } from 'vitest';
import { parseCliArgs, UsageError } from '../../src/cli-args.js';
import { claimsText, safeText, toSafeJson } from '../../src/cli-render.js';

const HIDDEN = '\u001b[2J\u202e\u2066\u200b\u007f\u009b\u2028\r\n\u{e0041}';

const propose = (changed: Record<string, string> = {}) => {
  const options = { sender: 's', message: 'send Aarav money', amount: '25', ...changed };
  return parseCliArgs(['propose', ...Object.entries(options).map(([k, v]) => `--${k}=${v}`)]);
};

describe('parseCliArgs', () => {
  it('reads each command with its options', () => {
    expect(parseCliArgs(['claims', '--sender', 's'])).toEqual({
      command: 'claims',
      sender: 's',
      stuck: false,
      format: 'text',
    });
    expect(
      parseCliArgs(['approve', '--sender', 's', '--proposal', 'p', '--decision', 'd']),
    ).toEqual({ command: 'approve', sender: 's', proposal: 'p', decision: 'd' });
  });

  it.each([
    ['25', 25_000_000n],
    ['12.5', 12_500_000n],
    ['0.5', 500_000n],
    ['0.000001', 1n],
    ['9223372036854.775807', 9_223_372_036_854_775_807n],
  ])('reads the USDC amount %s', (amount, units) => {
    expect(propose({ amount })).toMatchObject({ amount: units });
  });

  it.each([
    '',
    '0',
    '0.000000',
    '007',
    '00.5',
    '1.0000001',
    '-5',
    '+5',
    '1e3',
    '1,5',
    '1_0',
    ' 5',
    '5 ',
    '5\n',
    '.5',
    '5.',
    '0x10',
    '\uff15',
    '9223372036854.775808',
    '9'.repeat(40),
  ])('refuses the amount %j', (amount) => {
    expect(() => propose({ amount })).toThrow('propose: missing or invalid --amount');
  });

  it.each([
    ['sender', 'a b'],
    ['sender', 'a'.repeat(121)],
    ['message', '  '],
    ['message', 'x'.repeat(501)],
    ['request', 'not-a-uuid'],
    ['route', 'WALLET'],
  ])('refuses a bad --%s without repeating it', (name, value) => {
    const refused = () => propose({ [name]: value });
    expect(refused).toThrow(UsageError);
    expect(refused).not.toThrow(value.trim() || 'blank');
  });

  it.each([
    [[]],
    [['propose']],
    [['migrate', '--sender', 's']],
    [['toString']],
    [['claims']],
    [['claims', '--sender']],
    [['claims', '--sender', '']],
    [['claims', '--sender', 's', '--nope']],
    [['claims', '--sender', 's', 'extra']],
    [['claims', '--sender', 's', '--format', 'xml']],
    [['receipt', '--sender', 's']],
    [['receipt', '--sender', 's', '--proposal', 'p', '--stuck']],
    [['approve', '--sender', 's', '--proposal', 'p']],
  ])('C4 refuses %j', (args) => {
    expect(() => parseCliArgs(args)).toThrow(UsageError);
  });
});

describe('printing', () => {
  it('C5 writes amounts as digit strings and escapes hidden characters', () => {
    const json = toSafeJson({ amount: 9_007_199_254_740_993n, name: `Aa${HIDDEN}rav` });
    expect(json.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    expect(JSON.parse(json)).toEqual({ amount: '9007199254740993', name: `Aa${HIDDEN}rav` });
    expect(safeText(HIDDEN)).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  });

  it('C5 keeps one line per claim whatever the stored name holds', () => {
    const line = claimsText([
      {
        proposalId: 'p',
        claimId: 'c',
        health: 'stuck',
        state: 'reserved',
        amount: 5n,
        recipientName: `Aarav${HIDDEN}`,
        sinceMs: 0,
        ageMs: 61_000,
        holdEndsAtMs: null,
      },
    ]);
    expect(line).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    expect(line).toContain('age 1m  amount 5');
  });
});
