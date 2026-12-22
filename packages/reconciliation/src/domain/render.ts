import type { Finding, Report } from './report.js';

/** Amounts leave as strings of base units: a JSON number would lose precision. */
export const toJson = (report: Report): string =>
  JSON.stringify(
    report,
    (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
    2,
  );

/** Statement text is the partner's: it must not be able to break out of its table cell. */
const cell = (value: string | bigint | undefined): string =>
  value === undefined
    ? '-'
    : String(value)
        // Control and formatting characters could rewrite a terminal or reorder the text.
        .replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
        .replaceAll(/[\\|`<>[\]]/g, '\\$&');

const row = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;

const findingRow = (f: Finding): string =>
  row(
    [
      f.kind,
      f.claimId,
      f.payoutId,
      f.ledgerAmount,
      f.ledgerCurrency,
      f.statementAmount,
      f.statementCurrency,
    ].map(cell),
  );

const HEADER = [
  'Kind',
  'Claim',
  'Payout',
  'Ledger amount',
  'Ledger currency',
  'Statement amount',
  'Statement currency',
];

export function toMarkdown({ window, clean, findings, matched }: Report): string {
  const table = [row(HEADER), row(HEADER.map(() => '---')), ...findings.map(findingRow)];
  return [
    '# Reconciliation report',
    '',
    `Window: ${new Date(window.from).toISOString()} (inclusive) to ${new Date(window.to).toISOString()} (exclusive)`,
    `Result: ${clean ? 'clean' : 'mismatches found'}`,
    `Matched with nothing to report: ${matched.settled} settled, ${matched.reversed} reversed, ${matched.inProgress.length} in progress`,
    ...(matched.inProgress.length > 0 ? [`In progress: ${matched.inProgress.join(', ')}`] : []),
    '',
    ...(findings.length > 0 ? table : ['No findings.']),
    '',
  ].join('\n');
}
