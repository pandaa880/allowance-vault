import { describe, expect, it } from 'vitest';
import { ATTEMPT_OUTCOMES, DECISION_STATES, FINAL_STATES } from '../../src/domain/proposal.js';
import { ID_PATTERN } from '../../src/domain/ids.js';
import { APPROVAL_REASONS, DENY_REASONS, VERDICTS } from '../../src/domain/reasons.js';
import { REQUEST_KINDS } from '../../src/domain/request.js';
import { ROUTES } from '../../src/domain/route.js';
import { inspect } from '../support/sql.js';
import { useStore } from '../support/world.js';

const { pool } = useStore();

/** The quoted words of a definition. */
async function words(sql: string, params: unknown[] = []): Promise<string[]> {
  const { rows } = await pool.query<{ def: string }>(sql, params);
  return [...(rows[0]?.def ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1] ?? '');
}

describe('G1 TypeScript lists equal the SQL lists', () => {
  it.each([
    'proposals_sender_ck',
    'proposals_request_id_ck',
    'member_versions_sender_ck',
    'policy_versions_sender_ck',
  ])('%s is the TypeScript id pattern', async (name) => {
    expect(await words(inspect.constraintDef, [name])).toEqual([ID_PATTERN.source]);
  });

  it('the one-final index is unique, on the proposal', async () => {
    const { rows } = await pool.query<{ def: string }>(inspect.finalIndexDef);
    expect(rows[0]?.def).toMatch(/^CREATE UNIQUE INDEX .* USING btree \(proposal_id\) WHERE /);
  });

  it.each([
    ['decisions_state_ck', DECISION_STATES],
    ['decisions_verdict_ck', VERDICTS],
    ['decisions_reasons_ck', [...DENY_REASONS, ...APPROVAL_REASONS]],
    ['decisions_route_ck', ROUTES],
    ['proposals_route_ck', ROUTES],
    ['proposals_kind_ck', REQUEST_KINDS],
    ['model_attempts_outcome_ck', ATTEMPT_OUTCOMES],
  ] as const)('%s', async (name, values) => {
    expect((await words(inspect.constraintDef, [name])).toSorted()).toEqual([...values].toSorted());
  });

  it('the final states of the unique index', async () => {
    expect((await words(inspect.finalIndexDef)).toSorted()).toEqual([...FINAL_STATES].toSorted());
  });

  it('the final states of the trigger', async () => {
    const { rows } = await pool.query<{ def: string }>(inspect.guardSource);
    const list = /last_state IN \(([^)]*)\)/.exec(rows[0]?.def ?? '')?.[1] ?? '';
    expect([...list.matchAll(/'([^']+)'/g)].map((match) => match[1])).toEqual([...FINAL_STATES]);
  });
});
