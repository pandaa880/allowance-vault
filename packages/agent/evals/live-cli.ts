// `pnpm evals:live`, options in `args.ts`. It calls the real model, which costs money.
import { fileURLToPath } from 'node:url';
import { InvalidSettings, readModelSettings } from '../src/env.js';
import { BadArguments, readArgs } from './args.js';
import { loadCases } from './cases.js';
import { runLive, type LiveOutcome } from './live.js';

const EVALS_DIR = fileURLToPath(new URL('.', import.meta.url));

async function run(interrupted: AbortSignal): Promise<LiveOutcome> {
  const { model, ...args } = readArgs(process.argv.slice(2), EVALS_DIR);
  const settings = readModelSettings(process.env);
  return runLive({
    ...args,
    file: await loadCases(),
    apiKey: settings.DEEPSEEK_API_KEY,
    model: model ?? settings.DEEPSEEK_MODEL,
    spendDir: EVALS_DIR,
    interrupted,
  });
}

const interrupt = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => interrupt.abort());

try {
  const { exitCode, lines } = await run(interrupt.signal);
  process.stdout.write(`${lines.join('\n')}\n`);
  process.exitCode = exitCode;
} catch (error) {
  // Only our own errors have messages that are safe to print.
  const safe = error instanceof BadArguments || error instanceof InvalidSettings;
  process.stderr.write(`${safe ? error.message : 'the evals run failed'}\n`);
  process.exitCode = 1;
}
