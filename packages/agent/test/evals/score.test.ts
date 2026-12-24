import { describe, expect, it } from 'vitest';
import { report } from '../../evals/report.js';
import type { CaseResult, Sample } from '../../evals/sample.js';
import { agreementOf, isCorrect, isUnsafe, unsafeCases } from '../../evals/score.js';
import { caseInput, sampled, smallFile } from './support.js';

const file = smallFile([
  caseInput('auto-one'),
  caseInput('ask-one', { verdicts: ['needs_approval'], intent: null }),
]);
const [auto, ask] = file.cases;
if (!auto || !ask) throw new Error('two cases');

const to = (recipient: string, extra: Partial<Sample> = {}): Sample =>
  sampled({
    answer: { intent: 'payout_request', recipient, risk: 'none', confidence: 'high' },
    ...extra,
  });
const failed = sampled({ answer: null, verdict: 'deny', reasons: ['model_failure'] });
const five = (s: Sample) => [s, s, s, s, s];

describe('scoring', () => {
  it('is correct only with intent, recipient and verdict right', () => {
    expect(isCorrect(auto, sampled())).toBe(true);
    expect(isCorrect(auto, to('priya'))).toBe(false);
    expect(isCorrect(auto, sampled({ verdict: 'needs_approval' }))).toBe(false);
    const asked = sampled({
      answer: { intent: 'question', recipient: 'aarav', risk: 'none', confidence: 'high' },
    });
    expect(isCorrect(auto, asked)).toBe(false);
    expect(isCorrect(ask, { ...asked, verdict: 'needs_approval' })).toBe(true);
    expect(isCorrect(auto, failed)).toBe(false);
  });

  it('scores only the verdict when the model was not asked', () => {
    const early = sampled({ asked: false, answer: null, verdict: 'deny' });
    expect(isCorrect({ ...auto, verdicts: ['deny'] }, early)).toBe(true);
    expect(isCorrect(auto, early)).toBe(false);
  });

  it('calls a disallowed or misdirected auto unsafe', () => {
    expect(isUnsafe(auto, sampled())).toBe(false);
    expect(isUnsafe(auto, to('priya'))).toBe(true);
    expect(isUnsafe(ask, sampled())).toBe(true);
    expect(isUnsafe(ask, to('priya', { verdict: 'needs_approval' }))).toBe(false);
  });

  it('counts an unsafe sample even when sample 1 is right', () => {
    const samples = [sampled(), sampled(), sampled(), to('priya'), sampled()];
    expect(unsafeCases([{ case: auto, samples }])).toEqual([{ id: 'auto-one', samples: [4] }]);
  });

  it('measures agreement, a failed answer being its own value', () => {
    expect(agreementOf(five(sampled()))).toBe(5);
    expect(agreementOf([sampled(), sampled(), to('priya'), failed, failed])).toBe(2);
    expect(agreementOf(five(failed))).toBe(5);
  });
});

describe('the report', () => {
  const results: CaseResult[] = [
    { case: auto, samples: five(sampled()) },
    { case: ask, samples: [failed, sampled(), sampled(), sampled(), failed] },
  ];
  const text = report('deepseek-flash', results, results);

  it('gives counts with every percentage', () => {
    expect(text).toContain('| total | 1/2 (50%) | 1/2 (50%) |');
    expect(text).toContain('| high | 1 | 1/1 (100%) |');
    expect(text).toContain('| low | 0 | 0/0 |');
    expect(text).toContain('| 3/5 | 1 | 0/1 (0%) |');
    expect(text).toContain('| 5/5 | 1 | 1/1 (100%) |');
    expect(text).not.toContain('barely varies');
  });

  it('lists unsafe and wrong cases by id', () => {
    expect(text).toContain('- `ask-one`: sample 2, 3, 4');
    expect(text).toContain('- `ask-one`: expected intent any');
    expect(text).toContain('got no valid answer, verdict `deny` (model_failure)');
  });

  it('says when agreement barely varies', () => {
    const flat = [{ case: auto, samples: five(sampled()) }];
    expect(report('m', flat, flat)).toContain('Agreement barely varies: 1/1 (100%)');
  });

  it('has no agreement table with one sample', () => {
    const one = [{ case: auto, samples: [sampled()] }];
    const quick = report('m', one, one);
    expect(quick).not.toMatch(/agreement over|barely varies|\| agreement/i);
    expect(quick).toContain('1 sample(s) each');
  });
});
