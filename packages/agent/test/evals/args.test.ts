import { describe, expect, it } from 'vitest';
import { BadArguments, readArgs } from '../../evals/args.js';

const read = (...argv: string[]) => readArgs(argv, 'here');

describe('the options of the live command', () => {
  it('default to one dollar and five samples', () => {
    expect(read()).toEqual({
      model: undefined,
      runLimit: 1_000_000_000_000n,
      samples: 5,
      outDir: 'here',
    });
  });

  it('read a decimal limit by its digits', () => {
    expect(read('--max-usd', '0.25').runLimit).toBe(250_000_000_000n);
    expect(read('--max-usd', '5').runLimit).toBe(5_000_000_000_000n);
  });

  it('take a quick check, a model and a folder', () => {
    expect(read('--samples', '1', '--model', 'deepseek-v4-pro')).toMatchObject({
      samples: 1,
      model: 'deepseek-v4-pro',
    });
    expect(read('--out', 'there').outDir).toBe('there');
  });

  it.each([
    ['--max-usd', '5.000000000001'],
    ['--max-usd', '0'],
    ['--max-usd', '-1'],
    ['--max-usd', '1e0'],
    ['--max-usd', '.5'],
    ['--samples', '2'],
    ['--samples', '05'],
    ['--model', 'other'],
    ['--samples', '1', '--out', 'there'],
    ['--reset'],
  ])('refuse %s %s', (...argv) => {
    expect(() => read(...argv)).toThrow(BadArguments);
  });
});
