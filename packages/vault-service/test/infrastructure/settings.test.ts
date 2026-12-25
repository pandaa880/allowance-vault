import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { partnerSettings, serviceSettings } from '../../src/infrastructure/settings.js';
import { newAddress } from '../support/history.js';
import { newKeyBytes } from '../support/keys.js';

const directory = mkdtempSync(join(tmpdir(), 'vault-settings-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function file(name: string, content: string): string {
  const path = join(directory, name);
  writeFileSync(path, content);
  return path;
}

const key = file('key.json', JSON.stringify(newKeyBytes()));
const SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
const SERVICE: Record<string, string> = {
  DATABASE_URL: 'postgres://vault:vault@localhost:54329/vault',
  RPC_URL: 'http://127.0.0.1:8899',
  GENESIS_HASH: newAddress(),
  USDC_MINT: newAddress(),
  TEMPORAL_ADDRESS: '127.0.0.1:7233',
  TEMPORAL_NAMESPACE: 'default',
  PARTNER_URL: 'http://127.0.0.1:4000',
  PARTNER_ATTESTER: newAddress(),
  PARTNER_SETTLEMENT: newAddress(),
  FEE_PAYER_KEY_FILE: key,
  MOCK_PARTNER_WEBHOOK_SECRET: SECRET,
  WEBHOOK_PORT: '4001',
};
const PARTNER: Record<string, string> = {
  RPC_URL: 'http://127.0.0.1:8899',
  USDC_MINT: newAddress(),
  PARTNER_SETTLEMENT: newAddress(),
  ATTESTER_KEY_FILE: key,
  PARTNER_PORT: '4000',
  MOCK_PARTNER_WEBHOOK_SECRET: SECRET,
  WEBHOOK_URL: 'http://127.0.0.1:4001/webhooks/partner',
};

const BAD = 'not-a-usable-value';
/** What each kind of setting is refused for. */
const WRONG: Record<string, string> = {
  TEMPORAL_NAMESPACE: 'two words',
  FEE_PAYER_KEY_FILE: join(directory, BAD),
  ATTESTER_KEY_FILE: file(BAD, '[1,2,3]'),
};

describe.each([
  ['the service', serviceSettings, SERVICE],
  ['the partner', partnerSettings, PARTNER],
] as const)('the settings of %s', (_who, read, good) => {
  it('takes a complete set', async () => {
    await expect(read(good)).resolves.toBeDefined();
  });

  it.each(Object.keys(good))('refuses without %s, and with a wrong one', async (name) => {
    const without = { ...good, [name]: undefined };
    await expect(read(without)).rejects.toThrow(new RegExp(`^${name} is missing$`));

    const wrong = WRONG[name] ?? BAD;
    const error = await read({ ...good, [name]: wrong }).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(error).toMatchObject({ message: `${name} is not usable` });
    if (!(error instanceof Error)) throw new Error('nothing was thrown');
    expect(String(error.stack)).not.toContain(wrong);
    expect(error.cause).toBeUndefined();
  });
});

const partnerAt = (PARTNER_URL: string) => serviceSettings({ ...SERVICE, PARTNER_URL });

describe('the partner`s address', () => {
  it.each([
    'http://127.0.0.1:4000',
    'http://localhost:4000',
    'http://[::1]:4000',
    'https://partner.example',
  ])('takes %s', async (url) => {
    await expect(partnerAt(url)).resolves.toMatchObject({ partnerUrl: url });
  });

  // Payee details travel over it.
  it.each([
    'http://partner.example',
    'http://10.0.0.7:4000',
    'http://127.0.0.1.example',
    'ftp://localhost',
  ])('refuses %s', async (url) => {
    await expect(partnerAt(url)).rejects.toThrow('PARTNER_URL is not usable');
  });
});

const temporalAt = (port: number) =>
  serviceSettings({ ...SERVICE, TEMPORAL_ADDRESS: `localhost:${port}` });

describe('the port of Temporal', () => {
  it('is one of 1 to 65535', async () => {
    await expect(temporalAt(1)).resolves.toBeDefined();
    await expect(temporalAt(65_535)).resolves.toBeDefined();
    for (const port of [0, 65_536, 99_999]) {
      await expect(temporalAt(port)).rejects.toThrow('TEMPORAL_ADDRESS is not usable');
    }
  });
});

describe('the optional settings', () => {
  it('refuses a wrong one all the same', async () => {
    await expect(serviceSettings({ ...SERVICE, OLD_TRANSACTION: BAD })).rejects.toThrow(
      'OLD_TRANSACTION is not usable',
    );
    await expect(partnerSettings({ ...PARTNER, PARTNER_FEE_PAYER_KEY_FILE: BAD })).rejects.toThrow(
      'PARTNER_FEE_PAYER_KEY_FILE is not usable',
    );
  });
});
