/** Scores recorded answers against the cases, with no network. */
import type { ModelPort } from '../src/application/ports.js';
import type { DeepSeekModel } from '../src/infrastructure/model/deepseek-request.js';
import { createReplayModel, type Recording } from '../src/infrastructure/model/replay-model.js';
import type { EvalFile } from './cases.js';
import { report } from './report.js';
import { baselineResults, modelSample, SAMPLES, sampleCases } from './sample.js';
import { buildWorld } from './world.js';

/** The recording does not hold exactly the answers these cases and this request ask for. */
export class StaleRecording extends Error {
  constructor() {
    super('the recording does not match the cases and the current request: record it again');
    this.name = 'StaleRecording';
  }
}

export async function replay(
  file: EvalFile,
  model: DeepSeekModel,
  recorded: readonly Recording[],
  samples: number = SAMPLES,
) {
  const world = buildWorld(file.world);
  const inner = createReplayModel(recorded, model);
  let used = 0;
  let missing = false;
  const port: ModelPort = {
    async ask(input, signal) {
      try {
        const reply = await inner.ask(input, signal);
        used += 1;
        return reply;
      } catch (error) {
        // `askModel` would count this as a failed answer, so it is remembered here.
        missing = true;
        throw error;
      }
    },
  };
  const results = await sampleCases(file.cases, {
    samples,
    take: (kase) => modelSample(port, world, kase),
  });
  if (missing || used !== recorded.length) throw new StaleRecording();
  const baseline = await baselineResults(world, file.cases);
  return { results, baseline, report: report(model, results, baseline) };
}
