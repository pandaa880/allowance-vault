/** The stuck rule, pure. */
import { CLAIM_STATES, type ClaimState } from '@allowance-vault/ledger';
import { describe, expect, it } from 'vitest';
import {
  ageMs,
  claimHealth,
  HOLD_GRACE_MS,
  RESUME_WINDOW_MS,
  STUCK_AFTER_MS,
  type ClaimHealth,
} from '../../src/domain/claim-health.js';

const MINUTE = 60_000;
const NOW = 1_800_000_000_000;
const YEAR = 365 * 24 * 60 * MINUTE;

describe('claimHealth', () => {
  it.each(['requested', 'reserved', 'payout_unknown'] as const)(
    'H1 %s is stuck from 30 minutes, not 1 ms before',
    (state) => {
      expect(STUCK_AFTER_MS).toBe(30 * MINUTE);
      expect(claimHealth(state, NOW - 30 * MINUTE + 1, null, NOW)).toBe('active');
      expect(claimHealth(state, NOW - 30 * MINUTE, null, NOW)).toBe('stuck');
    },
  );

  it('H2 a hold is stuck 30 minutes after its end, and with no end at all', () => {
    expect(HOLD_GRACE_MS).toBe(30 * MINUTE);
    const end = NOW - 30 * MINUTE;
    expect(claimHealth('fx_hold', NOW - YEAR, end + 1, NOW)).toBe('active');
    expect(claimHealth('fx_hold', NOW - YEAR, end, NOW)).toBe('stuck');
    expect(claimHealth('fx_hold', NOW, null, NOW)).toBe('stuck');
  });

  it('H3 a permitted claim the ledger never heard of is stuck after the resume window', () => {
    expect(RESUME_WINDOW_MS).toBe(15 * MINUTE);
    expect(claimHealth('not_started', NOW - 15 * MINUTE + 1, null, NOW)).toBe('active');
    expect(claimHealth('not_started', NOW - 15 * MINUTE, null, NOW)).toBe('stuck');
  });

  it.each(['paid', 'settled', 'failed', 'reversed'] as const)(
    'H4 %s is past, however old',
    (state) => {
      expect(claimHealth(state, NOW - 10 * YEAR, NOW - 10 * YEAR, NOW)).toBe('past');
    },
  );

  it('H5 decides every claim state', () => {
    // A new state fails this file's typecheck, as it does the rule table's.
    const longAgo: Record<ClaimState, ClaimHealth> = {
      requested: 'stuck',
      reserved: 'stuck',
      fx_hold: 'stuck',
      payout_unknown: 'stuck',
      paid: 'past',
      settled: 'past',
      failed: 'past',
      reversed: 'past',
    };
    for (const state of CLAIM_STATES) {
      expect(claimHealth(state, NOW - YEAR, NOW - YEAR, NOW)).toBe(longAgo[state]);
    }
  });

  it('H6 a time in the future is active, never a negative age', () => {
    for (const state of ['requested', 'reserved', 'payout_unknown', 'not_started'] as const) {
      expect(claimHealth(state, NOW + YEAR, null, NOW)).toBe('active');
    }
    expect(ageMs(NOW + YEAR, NOW)).toBe(0);
  });
});
