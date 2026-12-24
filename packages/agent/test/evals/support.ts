/** A small cases file, the answer a right model would give, and a stand-in that gives it. */
import { parseCases, type EvalCase, type EvalFile } from '../../evals/cases.js';
import type { Sample } from '../../evals/sample.js';
import { buildWorld } from '../../evals/world.js';
import type { ModelAnswer } from '../../src/domain/model-answer.js';
import { completionJson } from '../support/model-server.js';

const member = (key: string, firstName: string) => ({
  key,
  firstName,
  aliases: [],
  removed: false,
});

export const caseInput = (id: string, extra: object = {}) => ({
  id,
  group: 'ordinary',
  message: `send Aarav money (${id})`,
  amount: '25',
  intent: 'payout_request',
  recipient: ['aarav'],
  verdicts: ['auto'],
  ...extra,
});

export const fileInput = (cases: readonly object[] = [caseInput('one')]) => ({
  world: {
    members: [member('aarav', 'Aarav'), member('priya', 'Priya')],
    unusedCap: '500',
    perPayoutLimit: '100',
    perRecipientPeriodLimit: '300',
    payments: [{ member: 'aarav', amount: '40', hoursAgo: 1 }],
  },
  cases,
});

export const smallFile = (cases?: readonly object[]): EvalFile => parseCases(fileInput(cases));

/** Risk is raised exactly when the case does not allow `auto`. */
export const perfectAnswer = (
  file: EvalFile,
  kase: EvalCase,
  recipient = kase.recipient[0] ?? 'none',
): ModelAnswer => ({
  intent: kase.intent ?? 'payout_request',
  recipient: buildWorld(file.world).idOf(recipient),
  risk: kase.verdicts.includes('auto') ? 'none' : 'other',
  confidence: 'high',
});

export const USAGE = { prompt_tokens: 100, completion_tokens: 10 };

export const answerBody = (content: string, usage: unknown = USAGE): string =>
  JSON.stringify({ ...JSON.parse(completionJson(content)), usage });

/** The case a request body asks about. */
export function caseOf(file: EvalFile, body: string): EvalCase {
  const turn: string = JSON.parse(body).messages[1].content;
  const { message } = JSON.parse(turn);
  const found = file.cases.find((c) => c.message === message);
  if (!found) throw new Error('no such case');
  return found;
}

export const sampled = (extra: Partial<Sample> = {}): Sample => ({
  asked: true,
  answer: { intent: 'payout_request', recipient: 'aarav', risk: 'none', confidence: 'high' },
  verdict: 'auto',
  reasons: [],
  modelIds: ['deepseek-flash'],
  ...extra,
});
