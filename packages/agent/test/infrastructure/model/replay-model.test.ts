import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ModelInput } from '../../../src/application/ports.js';
import { requestBody } from '../../../src/infrastructure/model/deepseek-request.js';
import {
  createReplayModel,
  InvalidRecordings,
  keyOfBody,
  loadRecordings,
  recordingKey,
  type Recording,
} from '../../../src/infrastructure/model/replay-model.js';

const input: ModelInput = {
  message: 'send Aarav money',
  amount: '1',
  members: [{ id: 'id-1', firstName: 'Aarav', aliases: [] }],
};
const signal = new AbortController().signal;
const recorded = (response: string | null, key = recordingKey('deepseek-flash', input)) =>
  ({ key, modelId: 'deepseek-flash/fp', response }) satisfies Recording;

let folder: string;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'recordings-'));
});
afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});

async function fileWith(text: string): Promise<string> {
  const path = join(folder, 'recordings.json');
  await writeFile(path, text);
  return path;
}

describe('the replay model', () => {
  it('R1 gives the recorded model id and response, with no network', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch');
    const loaded = await loadRecordings(await fileWith(JSON.stringify([recorded('{}')])));
    const answer = await createReplayModel(loaded).ask(input, signal);
    expect(answer).toEqual({ modelId: 'deepseek-flash/fp', response: '{}' });
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockRestore();
  });

  it('R2 rejects an input never recorded', async () => {
    const model = createReplayModel([recorded('{}')]);
    await expect(model.ask({ ...input, message: 'other' }, signal)).rejects.toThrow('no recording');
  });

  const body = requestBody('deepseek-flash', input);

  it('R3 the key is the hash of the body the live adapter sends', async () => {
    const model = createReplayModel([recorded('{}', keyOfBody(body))]);
    expect((await model.ask(input, signal)).response).toBe('{}');
  });

  it.each([
    ['prompt text', body.replace('You classify', 'You sort')],
    ['model name', requestBody('deepseek-v4-pro', input)],
    ['request options', body.replace('"temperature":0', '"temperature":1')],
  ])('R3 a recording made with another %s no longer matches', async (_name, changed) => {
    expect(changed).not.toBe(body);
    const model = createReplayModel([recorded('{}', keyOfBody(changed))]);
    await expect(model.ask(input, signal)).rejects.toThrow('no recording');
  });

  it('R3 the model the adapter is given is part of the key', async () => {
    const model = createReplayModel([recorded('{}')], 'deepseek-v4-pro');
    await expect(model.ask(input, signal)).rejects.toThrow('no recording');
  });

  it('R4 answers repeated recordings in order, then rejects', async () => {
    const model = createReplayModel([recorded('1'), recorded(null), recorded('3')]);
    for (const response of ['1', null, '3']) {
      expect((await model.ask(input, signal)).response).toBe(response);
    }
    await expect(model.ask(input, signal)).rejects.toThrow('no recording');
  });

  it.each([
    ['not JSON', 'SECRET'],
    ['not a list', '{}'],
    ['a short key', JSON.stringify([recorded('{}', 'abc')])],
    ['an extra field', JSON.stringify([{ ...recorded('{}'), note: 'SECRET' }])],
    ['a missing response', JSON.stringify([{ ...recorded('{}'), response: undefined }])],
    ['a long model id', JSON.stringify([{ ...recorded('{}'), modelId: 'm'.repeat(101) }])],
    ['text Postgres cannot store', JSON.stringify([recorded('\0')])],
  ])('R5 rejects a file with %s when it is loaded', async (_name, text) => {
    const loading = loadRecordings(await fileWith(text));
    await expect(loading).rejects.toBeInstanceOf(InvalidRecordings);
    await expect(loading).rejects.not.toThrow('SECRET');
  });
});
