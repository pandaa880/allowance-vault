/** The live run: real calls under the spend limit, then a recording and a report. */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createDeepSeekModel } from '../src/infrastructure/model/deepseek-model.js';
import type { DeepSeekModel } from '../src/infrastructure/model/deepseek-request.js';
import type { Recording } from '../src/infrastructure/model/replay-model.js';
import type { EvalFile } from './cases.js';
import { createRecorder } from './record.js';
import { report } from './report.js';
import { baselineResults, modelSample, SAMPLES, sampleCases } from './sample.js';
import { formatUsd, openSpend, SpendRefused, type Spend } from './spend.js';
import { createUsageMeter } from './usage.js';
import { buildWorld } from './world.js';

export interface LiveOptions {
  readonly file: EvalFile;
  readonly apiKey: string;
  readonly model: DeepSeekModel;
  /** 5, or 1 for a quick check, which writes under `quick/` only. */
  readonly samples: 1 | typeof SAMPLES;
  /** For this run, in pico-dollars. */
  readonly runLimit: bigint;
  /** Gets `recordings/` and `reports/`, or `quick/`. */
  readonly outDir: string;
  /** Holds the spend file and its lock. Not a command-line option. */
  readonly spendDir: string;
  readonly interrupted: AbortSignal;
  /** For tests only. */
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface LiveOutcome {
  readonly exitCode: number;
  readonly lines: readonly string[];
}

/** A quick check stays out of the folders CI scores. */
function pathsOf({ outDir, model, samples }: LiveOptions) {
  const quick = samples !== SAMPLES;
  return {
    recording: join(outDir, quick ? 'quick' : 'recordings', `${model}.json`),
    report: join(outDir, quick ? 'quick' : 'reports', `${model}.md`),
  };
}

/** Both files are written in full before either replaces an older one. */
function save(files: readonly (readonly [string, string])[]): void {
  for (const [path, text] of files) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, text, { flush: true });
  }
  for (const [path] of files) renameSync(`${path}.tmp`, path);
}

async function record(options: LiveOptions, spend: Spend): Promise<LiveOutcome> {
  const { file, apiKey, model, samples, baseUrl, timeoutMs, interrupted } = options;
  const world = buildWorld(file.world);
  const usage = createUsageMeter(model);
  const live = createDeepSeekModel({
    apiKey,
    model,
    baseUrl,
    onUsage: (tokens) => usage.add(tokens),
  });
  const recorder = createRecorder(live, model, spend, interrupted);
  const replies = file.cases.map((): Recording[][] => []);
  const results = await sampleCases(file.cases, {
    samples,
    stopped: () => recorder.stopped() !== null,
    take: (kase, caseIndex, sampleIndex) => {
      const into: Recording[] = [];
      const ofCase = replies[caseIndex];
      if (ofCase) ofCase[sampleIndex] = into;
      return modelSample(recorder.portFor(into), world, kase, timeoutMs);
    },
  });
  const why = recorder.stopped();
  if (why !== null) {
    return { exitCode: 1, lines: [`stopped: ${why}. Nothing was saved.`, usage.summary()] };
  }
  const paths = pathsOf(options);
  save([
    [paths.recording, `${JSON.stringify(replies.flat(2), null, 2)}\n`],
    [paths.report, report(model, results, await baselineResults(world, file.cases))],
  ]);
  const wrote = [`wrote ${paths.recording}`, `wrote ${paths.report}`];
  return { exitCode: 0, lines: [...wrote, usage.summary()] };
}

export async function runLive(options: LiveOptions): Promise<LiveOutcome> {
  let spend: Spend;
  try {
    spend = openSpend(options.spendDir, options.runLimit);
  } catch (error) {
    if (!(error instanceof SpendRefused)) throw error;
    return { exitCode: 1, lines: [`stopped: ${error.message}`] };
  }
  const reserved = () =>
    `reserved, an upper bound and not the bill: USD ${formatUsd(spend.reservedThisRun())} this ` +
    `run, USD ${formatUsd(spend.reservedInAll())} over all runs`;
  try {
    const { exitCode, lines } = await record(options, spend);
    return { exitCode, lines: [...lines, reserved()] };
  } finally {
    spend.release();
  }
}
