import { describe, expect, it } from 'vitest';
import { withThrowawayDatabase } from '../src/demo-database.js';

/** An admin pool that records its SQL, and a second pool that fails where told. */
function pools(fail: 'connect' | 'end' | 'never') {
  const sql: string[] = [];
  let connected = 0;
  const connect = () => {
    connected += 1;
    const isAdmin = connected === 1;
    if (!isAdmin && fail === 'connect') throw new Error('no pool');
    return {
      query: async (text: string) => {
        sql.push(text);
      },
      end: async () => {
        if (!isAdmin && fail === 'end') throw new Error('no end');
      },
    };
  };
  return { sql, connect };
}

const run = (p: ReturnType<typeof pools>) =>
  withThrowawayDatabase('postgres://u:p@localhost:1/db', async () => 'ok', p.connect);

describe('demo database', () => {
  it('A13 is dropped after the demo', async () => {
    const p = pools('never');
    await expect(run(p)).resolves.toBe('ok');
    expect(p.sql.map((s) => s.split(' ')[0])).toEqual(['CREATE', 'DROP']);
  });

  it.each([
    ['connect', 'no pool'],
    ['end', 'no end'],
  ] as const)('A13 is dropped when %s throws', async (fail, message) => {
    const p = pools(fail);
    await expect(run(p)).rejects.toThrow(message);
    expect(p.sql.at(-1)).toMatch(/^DROP DATABASE reconcile_demo_/);
  });
});
