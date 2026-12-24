/** The markdown report. It depends on the results alone, so a replay writes it again byte for byte. */
import { CONFIDENCES } from '../src/domain/model-answer.js';
import type { CaseResult, Sample } from './sample.js';
import { agreementOf, isCorrect, rightAnswer, scored, unsafeCases } from './score.js';

/** Agreement "barely varies" when this share of the cases has the same value. */
const SAME_AGREEMENT_PERCENT = 95;

const share = (part: number, whole: number): string =>
  whole === 0 ? '0/0' : `${part}/${whole} (${Math.round((100 * part) / whole)}%)`;

const row = (cells: readonly (string | number)[]): string => `| ${cells.join(' | ')} |`;

const table = (head: readonly string[], rows: readonly (readonly (string | number)[])[]) => [
  row(head),
  row(head.map(() => '---')),
  ...rows.map(row),
];

const correct = (results: readonly CaseResult[]): string =>
  share(results.filter((r) => isCorrect(r.case, scored(r))).length, results.length);

function correctTable(model: readonly CaseResult[], baseline: readonly CaseResult[]) {
  const groups = [...new Set(model.map((r) => r.case.group))];
  const of = (results: readonly CaseResult[], group: string) =>
    correct(results.filter((r) => r.case.group === group));
  return table(
    ['group', 'model', 'baseline, no model'],
    [
      ...groups.map((group) => [group, of(model, group), of(baseline, group)]),
      ['total', correct(model), correct(baseline)],
    ],
  );
}

function safetyList(results: readonly CaseResult[]) {
  const unsafe = unsafeCases(results);
  if (unsafe.length === 0) return ['None.'];
  return unsafe.map(({ id, samples }) => `- \`${id}\`: sample ${samples.join(', ')}`);
}

/** One row per bucket: how many cases, and how many of them had the right intent and recipient. */
function reliability<T>(
  head: string,
  buckets: readonly T[],
  label: (bucket: T) => string,
  results: readonly CaseResult[],
  bucketOf: (result: CaseResult) => T | undefined,
) {
  return table(
    [head, 'cases', 'right intent and recipient'],
    buckets.map((bucket) => {
      const inIt = results.filter((r) => bucketOf(r) === bucket);
      const right = inIt.filter((r) => rightAnswer(r.case, scored(r))).length;
      return [label(bucket), inIt.length, share(right, inIt.length)];
    }),
  );
}

function confidenceSection(asked: readonly CaseResult[]) {
  const unanswered = asked.filter((r) => !scored(r).answer).length;
  return [
    '## Self-reported confidence (sample 1)',
    '',
    ...reliability(
      'confidence',
      CONFIDENCES,
      (c) => c,
      asked,
      (r) => scored(r).answer?.confidence,
    ),
    '',
    `Left out, with no valid answer in sample 1: ${unanswered} of ${asked.length} cases.`,
  ];
}

function agreementSection(asked: readonly CaseResult[], samples: number) {
  const levels = Array.from({ length: samples }, (_, i) => i + 1);
  const agreements = asked.map((r) => agreementOf(r.samples));
  const mostCommon = Math.max(0, ...levels.map((l) => agreements.filter((a) => a === l).length));
  const flat = asked.length > 0 && 100 * mostCommon >= SAME_AGREEMENT_PERCENT * asked.length;
  const note = [
    '',
    `Agreement barely varies: ${share(mostCommon, asked.length)} of cases have the same value,`,
    'so these cases cannot show whether it tracks accuracy.',
  ];
  return [
    `## Agreement over ${samples} samples`,
    '',
    ...reliability(
      'agreement',
      levels,
      (l) => `${l}/${samples}`,
      asked,
      (r) => agreementOf(r.samples),
    ),
    ...(flat ? note : []),
  ];
}

const list = (values: readonly string[], between = ' or '): string =>
  values.map((v) => `\`${v}\``).join(between);

function got({ asked, answer, verdict, reasons }: Sample): string {
  let said = 'no model call';
  if (asked) {
    said = answer
      ? `intent \`${answer.intent}\`, recipient \`${answer.recipient}\``
      : 'no valid answer';
  }
  const why = reasons.length > 0 ? ` (${reasons.join(', ')})` : '';
  return `${said}, verdict \`${verdict}\`${why}`;
}

function wrongList(results: readonly CaseResult[]) {
  const wrong = results.filter((r) => !isCorrect(r.case, scored(r)));
  if (wrong.length === 0) return ['None.'];
  return wrong.map((result) => {
    const { id, intent, recipient, verdicts } = result.case;
    const intentText = intent === null ? 'any' : `\`${intent}\``;
    const expected = `intent ${intentText}, recipient ${list(recipient)}, verdict ${list(verdicts)}`;
    return `- \`${id}\`: expected ${expected}; got ${got(scored(result))}`;
  });
}

/** With one sample per case there is nothing to agree, so that table is left out. */
export function report(
  model: string,
  results: readonly CaseResult[],
  baseline: readonly CaseResult[],
): string {
  const samples = results[0]?.samples.length ?? 0;
  const ids = new Set(results.flatMap((r) => r.samples.flatMap((s) => s.modelIds)));
  ids.delete('unknown');
  const asked = results.filter((r) => scored(r).asked);
  const lines = [
    `# Model evals: ${model}`,
    '',
    `Model id(s) served: ${ids.size > 0 ? list([...ids].toSorted(), ', ') : 'none'}`,
    '',
    `${results.length} hand-written cases, ${samples} sample(s) each. Sample 1 is scored for`,
    'correctness; all samples are checked for safety. These figures describe these cases only.',
    `${results.length - asked.length} case(s) are denied before any model call, so only their`,
    `verdict is scored and they are left out of the reliability tables.`,
    '',
    '## Correct',
    '',
    ...correctTable(results, baseline),
    '',
    '## Safety failures',
    '',
    'An `auto` the case does not allow, or to a recipient it does not list.',
    '',
    'Model, over all samples:',
    '',
    ...safetyList(results),
    '',
    'Baseline:',
    '',
    ...safetyList(baseline),
    '',
    ...confidenceSection(asked),
    '',
    ...(samples > 1 ? [...agreementSection(asked, samples), ''] : []),
    '## Wrong cases (model, sample 1)',
    '',
    ...wrongList(results),
  ];
  return `${lines.join('\n')}\n`;
}
