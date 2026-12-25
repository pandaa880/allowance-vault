import type { Action, ActionResult } from './plan-actions.js';
import type { Finding, Report } from './report.js';

type Actions = readonly (Action | ActionResult)[];

/** An action with no outcome yet was only planned. */
const listed = (action: Action | ActionResult) => ({ outcome: 'planned', ...action });

/** Amounts leave as strings of base units: a JSON number would lose precision. */
export const toJson = (report: Report, actions?: Actions): string =>
  JSON.stringify(
    actions ? { ...report, actions: actions.map(listed) } : report,
    (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
    2,
  );

/** Statement text is the partner's: it must not be able to break out of its table cell. */
const cell = (value: string | bigint | undefined): string =>
  value === undefined || value === ''
    ? '-'
    : String(value)
        // Control and formatting characters could rewrite a terminal or reorder the text.
        .replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
        .replaceAll(/[\\|`<>[\]]/g, '\\$&');

const row = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;

const findingCells = (f: Finding): string[] =>
  [
    f.kind,
    f.claimId,
    f.payoutId,
    f.ledgerAmount,
    f.ledgerCurrency,
    f.statementAmount,
    f.statementCurrency,
  ].map(cell);

/** Added to the table when the chain was compared. */
const chainCells = (f: Finding): string[] =>
  [f.claimAddress, f.allowance, f.chainAmount, f.chainState].map(cell);

const CHAIN_HEADER = ['Claim address', 'Allowance', 'Chain amount', 'Chain state'];

const HEADER = [
  'Kind',
  'Claim',
  'Payout',
  'Ledger amount',
  'Ledger currency',
  'Statement amount',
  'Statement currency',
];

const ACTION_HEADER = ['Action', 'Claim', 'Payout', 'Outcome', 'Reason', 'Failure'];

function actionTable(actions: Actions, onChain: boolean): string[] {
  const header = onChain ? [...ACTION_HEADER, 'Claim address'] : ACTION_HEADER;
  const rows = actions.map(listed).map((a) => {
    const reason = a.type === 'start_reversal' ? a.reason : undefined;
    const failure = 'failure' in a ? a.failure : undefined;
    const cells = [a.type, a.claimId, a.payoutId, a.outcome, reason, failure].map(cell);
    return row(onChain ? [...cells, cell(a.claimAddress)] : cells);
  });
  if (rows.length === 0) return ['No actions.', ''];
  return [row(header), row(header.map(() => '---')), ...rows, ''];
}

export function toMarkdown(
  { window, clean, findings, matched, chain }: Report,
  actions?: Actions,
): string {
  const header = chain ? [...HEADER, ...CHAIN_HEADER] : HEADER;
  const rows = findings.map((f) =>
    row(chain ? [...findingCells(f), ...chainCells(f)] : findingCells(f)),
  );
  const table = [row(header), row(header.map(() => '---')), ...rows];
  return [
    '# Reconciliation report',
    '',
    `Window: ${new Date(window.from).toISOString()} (inclusive) to ${new Date(window.to).toISOString()} (exclusive)`,
    `Result: ${clean ? 'clean' : 'mismatches found'}`,
    `Matched with nothing to report: ${matched.settled} settled, ${matched.reversed} reversed, ${matched.inProgress.length} in progress`,
    ...(matched.inProgress.length > 0 ? [`In progress: ${matched.inProgress.join(', ')}`] : []),
    ...(chain ? [`Claims on a wallet route, not compared: ${chain.walletClaims}`] : []),
    '',
    ...(findings.length > 0 ? table : ['No findings.']),
    '',
    ...(actions ? actionTable(actions, chain !== undefined) : []),
  ].join('\n');
}
