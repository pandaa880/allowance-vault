/** The drive creates and drops databases, so it must never reach another machine. */
import { describe, expect, it } from 'vitest';
import { assertLocalDatabase } from '../support/db.js';

describe('assertLocalDatabase', () => {
  it.each(['postgres://u:p@127.0.0.1:54329/db', 'postgresql://u:p@localhost/db'])(
    'accepts %s',
    (url) => {
      expect(() => assertLocalDatabase(url)).not.toThrow();
    },
  );

  it.each([
    'postgres://u:p@db.example.com/db',
    'postgres://u:p@127.0.0.1/db?host=db.example.com',
    'postgres://u:p@localhost/db?hostaddr=10.0.0.5',
    'postgres://u:p@127.0.0.1.example.com/db',
    'https://127.0.0.1/db',
  ])('refuses %s', (url) => {
    expect(() => assertLocalDatabase(url)).toThrow('must point at this machine');
  });
});
