/** The command line and what gets printed, pure. */
import { describe, expect, it } from 'vitest';
import { parseCliArgs, UsageError } from '../../src/cli-args.js';
import { claimsText, safeText, toSafeJson } from '../../src/cli-render.js';

const HIDDEN = '\u001b[2J\u202e\u2066\u200b\u007f\u009b\u2028\r\n\u{e0041}';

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
    [[]],
    [['propose']],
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
