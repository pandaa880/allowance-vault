import { describe, expect, it } from 'vitest';
import {
  InvalidSettings,
  readModelSettings,
  readSettings,
  readWorkerSettings,
} from '../src/env.js';

const KEY = 'sk-test-SECRET';

describe('model settings', () => {
  it.each([undefined, '', '   ', `${KEY}\n`, `${KEY}\r\nX-Other: 1`])(
    'E1 refuses the key %j, naming the variable only',
    (key) => {
      const read = () => readModelSettings({ DEEPSEEK_API_KEY: key });
      expect(read).toThrow(InvalidSettings);
      expect(read).toThrow(/^missing or invalid setting: DEEPSEEK_API_KEY$/);
    },
  );

  it('E2 defaults the model and also takes the pro one', () => {
    expect(readModelSettings({ DEEPSEEK_API_KEY: KEY }).DEEPSEEK_MODEL).toBe('deepseek-flash');
    const pro = { DEEPSEEK_API_KEY: KEY, DEEPSEEK_MODEL: 'deepseek-v4-pro' };
    expect(readModelSettings(pro).DEEPSEEK_MODEL).toBe('deepseek-v4-pro');
  });

  it.each(['', 'deepseek-chat', 'gpt'])('E2 refuses the model %j', (model) => {
    const env = { DEEPSEEK_API_KEY: KEY, DEEPSEEK_MODEL: model };
    expect(() => readModelSettings(env)).toThrow(/^missing or invalid setting: DEEPSEEK_MODEL$/);
  });

  // The real processes start without it too: see the CLI and worker process tests.
  it('E3 the worker and CLI settings need no key', () => {
    const env = { DATABASE_URL: 'postgres://localhost/x', PARTNER_URL: 'http://localhost' };
    expect(() => readSettings(env)).not.toThrow();
    expect(() => readWorkerSettings(env)).not.toThrow();
  });
});
