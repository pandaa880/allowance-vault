/** The live command's options. */
import { parseArgs } from 'node:util';
import { DEEPSEEK_MODELS } from '../src/infrastructure/model/deepseek-request.js';
import { SAMPLES } from './sample.js';
import { parseUsd } from './spend.js';

const USAGE = [
  `usage: evals:live [--model ${DEEPSEEK_MODELS.join('|')}] [--max-usd 1, at most 5]`,
  '[--samples 5|1] [--out <dir>, not with --samples 1]',
].join(' ');

export class BadArguments extends Error {
  constructor() {
    super(USAGE);
    this.name = 'BadArguments';
  }
}

function values(argv: readonly string[]) {
  const options = {
    model: { type: 'string' },
    'max-usd': { type: 'string', default: '1' },
    samples: { type: 'string', default: String(SAMPLES) },
    out: { type: 'string' },
  } as const;
  try {
    return parseArgs({ args: [...argv], options }).values;
  } catch {
    throw new BadArguments();
  }
}

export function readArgs(argv: readonly string[], defaultOut: string) {
  const { model: named, 'max-usd': usd, samples: count, out } = values(argv);
  const model = DEEPSEEK_MODELS.find((m) => m === named);
  const runLimit = parseUsd(usd);
  const samples = ([1, SAMPLES] as const).find((n) => String(n) === count);
  const unknownModel = named !== undefined && !model;
  // A quick check writes under the evals folder's own `quick/` and nowhere else.
  const movedQuick = samples === 1 && out !== undefined;
  if (runLimit === undefined || samples === undefined || unknownModel || movedQuick) {
    throw new BadArguments();
  }
  return { model, runLimit, samples, outDir: out ?? defaultOut };
}
