import { NodeRefusedError, TrackRefusedError } from '@allowance-vault/events/chain';
import { describe, expect, it } from 'vitest';
import { ExpireRefusedError, NodeBehindError } from '../../src/application/errors.js';
import { DetailsError } from '../../src/infrastructure/pg/pg-details-store.js';
import { errorName, UsageError } from '../../src/infrastructure/process.js';
import { SettingsError } from '../../src/infrastructure/settings.js';

describe('what an error says to the operator', () => {
  it.each([
    [new SettingsError('RPC_URL', 'missing'), 'RPC_URL is missing'],
    [new UsageError('unknown command'), 'unknown command'],
    [new TrackRefusedError('unknown_mint'), 'TrackRefusedError: unknown_mint'],
    [new TypeError('https://node.example/?key=secret'), 'TypeError'],
    ['secret', 'unknown error'],
    [new NodeBehindError(), 'NodeBehindError: the node is behind the stored events'],
    [
      new ExpireRefusedError('BeforePeriodAnchor'),
      'ExpireRefusedError: expire_claim was not accepted: BeforePeriodAnchor',
    ],
    [new NodeRefusedError('wrong_genesis'), 'NodeRefusedError: wrong_genesis'],
    [new DetailsError('unavailable'), 'DetailsError: unavailable'],
  ])('%o', (error, text) => {
    expect(errorName(error)).toBe(text);
  });
});
