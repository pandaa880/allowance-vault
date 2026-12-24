/** One sample is what the product does with one request: early denials, the model, the gate. */
import { askModel } from '../src/application/model-call.js';
import type { ModelPort } from '../src/application/ports.js';
import { DEFAULT_MODEL_TIMEOUT_MS } from '../src/application/proposals.js';
import { decide, earlyDeny, type Decision } from '../src/domain/gate.js';
import type { ModelAnswer, ModelResult } from '../src/domain/model-answer.js';
import { checkName } from '../src/domain/name-check.js';
import type { Reason, Verdict } from '../src/domain/reasons.js';
import { NONE, type EvalCase } from './cases.js';
import { modelInputOf, NOW, requestOf, type MessageRequest, type World } from './world.js';

/** Per case. A quick check takes one. */
export const SAMPLES = 5;
const CASES_AT_ONCE = 4;

export interface Sample {
  /** False when the case was denied before any model call. */
  readonly asked: boolean;
  /** Null when not asked, or when no valid answer came back. The recipient is a case key. */
  readonly answer: ModelAnswer | null;
  readonly verdict: Verdict;
  readonly reasons: readonly Reason[];
  /** Of every attempt, in order. */
  readonly modelIds: readonly string[];
}

export interface CaseResult {
  readonly case: EvalCase;
  readonly samples: readonly Sample[];
}

interface Asked {
  readonly answer: ModelResult;
  readonly modelIds: readonly string[];
}

const sampleOf = (decision: Decision, asked: Asked | null, world: World): Sample => ({
  asked: asked !== null,
  answer: asked?.answer.ok
    ? { ...asked.answer.value, recipient: world.keyOf(asked.answer.value.recipient) }
    : null,
  verdict: decision.verdict,
  reasons: decision.reasons,
  modelIds: asked?.modelIds ?? [],
});

async function sample(
  world: World,
  kase: EvalCase,
  ask: (request: MessageRequest) => Asked | Promise<Asked>,
): Promise<Sample> {
  const request = requestOf(kase);
  const { facts, policy } = world;
  const early = earlyDeny(request, facts, policy, NOW);
  if (early) return sampleOf(early, null, world);
  const asked = await ask(request);
  return sampleOf(decide(request, asked.answer, facts, policy, NOW), asked, world);
}

export const modelSample = (
  port: ModelPort,
  world: World,
  kase: EvalCase,
  timeoutMs: number = DEFAULT_MODEL_TIMEOUT_MS,
): Promise<Sample> =>
  sample(world, kase, async (request) => {
    const call = await askModel(port, modelInputOf(request, world), timeoutMs);
    return { answer: call.answer, modelIds: call.attempts.map((a) => a.modelId) };
  });

/** No model: the one active member the name check accepts, taken as sure and riskless. */
export const baselineSample = (world: World, kase: EvalCase): Promise<Sample> =>
  sample(world, kase, (request) => {
    const { members } = world.facts;
    const named = members.filter((m) => !m.removed && checkName(request.message, members, m.id));
    const [only] = named;
    const value = {
      intent: 'payout_request',
      recipient: named.length === 1 && only ? only.id : NONE,
      risk: 'none',
      confidence: 'high',
    } as const;
    return { answer: { ok: true, value }, modelIds: [] };
  });

export const baselineResults = (world: World, cases: readonly EvalCase[]): Promise<CaseResult[]> =>
  Promise.all(
    cases.map(async (kase) => ({ case: kase, samples: [await baselineSample(world, kase)] })),
  );

export interface Sampling {
  readonly samples: number;
  readonly take: (kase: EvalCase, caseIndex: number, sampleIndex: number) => Promise<Sample>;
  readonly stopped?: () => boolean;
}

/**
 * Every case's samples, at most four cases at once and one sample at a time within a case, so that
 * recordings of the same request keep their order. Results are in case order.
 */
export async function sampleCases(
  cases: readonly EvalCase[],
  { samples, take, stopped = () => false }: Sampling,
): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  const queue = cases.entries();
  const worker = async () => {
    for (const [caseIndex, kase] of queue) {
      const taken: Sample[] = [];
      for (let i = 0; i < samples && !stopped(); i += 1) {
        taken.push(await take(kase, caseIndex, i));
      }
      results[caseIndex] = { case: kase, samples: taken };
    }
  };
  await Promise.all(Array.from({ length: CASES_AT_ONCE }, worker));
  return results;
}
