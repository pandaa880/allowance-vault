import { describe, expect, it } from 'vitest';
import { parseCliArgs } from '../src/cli-args.js';

const args = (from: string, to = '2026-12-02', ...rest: string[]) =>
  parseCliArgs(['--from', from, '--to', to, ...rest]);

describe('command line', () => {
  it('reads unix ms, dates and date-times with an offset', () => {
    expect(args('0', '1700000000000')).toEqual({
      from: 0,
      to: 1_700_000_000_000,
      apply: false,
      format: 'md',
    });
    expect(args('2026-12-01', '2026-12-01T05:30:00+05:30', '--apply', '--format', 'json')).toEqual({
      from: Date.UTC(2026, 11, 1),
      to: Date.UTC(2026, 11, 1),
      apply: true,
      format: 'json',
    });
    expect(args('2028-02-29T00:00:00.000Z').from).toBe(Date.UTC(2028, 1, 29));
  });

  it.each([
    'yesterday',
    'Infinity',
    'NaN',
    '1e3',
    '-1',
    '8640000000000001',
    '9'.repeat(400),
    '2026-02-30',
    '2027-02-29',
    '2026-04-31T00:00:00Z',
    '2026-12-01T24:00:00Z',
    '2026-12-01T10:00:00',
    '2026-12-01 10:00:00Z',
    '12/01/2026',
  ])('refuses the time %s', (text) => {
    expect(() => args(text)).toThrow('--from');
  });

  it('takes --chain, and leaves it out otherwise', () => {
    expect(args('0', '1', '--chain').chain).toBe(true);
    expect(args('0', '1')).not.toHaveProperty('chain');
  });

  it('refuses an unknown format, a missing bound and an unknown option', () => {
    expect(() => args('0', '1', '--format', 'xml')).toThrow('--format');
    expect(() => parseCliArgs(['--from', '0'])).toThrow('--to');
    expect(() => args('0', '1', '--aply')).toThrow('--aply');
  });
});
