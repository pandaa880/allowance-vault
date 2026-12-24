import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import type { ModelInput } from '../../../src/application/ports.js';
import {
  createDeepSeekModel,
  MAX_REPLY_BYTES,
  ModelRequestFailed,
} from '../../../src/infrastructure/model/deepseek-model.js';
import {
  completionJson,
  reply,
  useModelServers,
  type Handler,
  type Seen,
} from '../../support/model-server.js';

const serve = useModelServers();

const KEY = 'sk-test-SECRET';
const input: ModelInput = {
  message: 'send Aarav the MESSAGE',
  amount: '1',
  members: [{ id: 'id-1', firstName: 'Aarav', aliases: [] }],
};

async function ask(handle: Handler, signal: AbortSignal = new AbortController().signal) {
  const server = await serve(handle);
  const model = createDeepSeekModel({ apiKey: KEY, baseUrl: server.baseUrl });
  return { server, answer: model.ask(input, signal) };
}

const answerOf = async (body: string) => (await ask(reply(body))).answer;

/** The error of a call that must fail, checked to say nothing about the call. */
async function rejection(answer: Promise<unknown>): Promise<Error> {
  const error = await answer.then(
    () => {
      throw new Error('it did not reject');
    },
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof ModelRequestFailed)) throw new Error('not the adapter error');
  const failed = error;
  const everything = `${failed.message}\n${failed.stack}\n${JSON.stringify(failed)}`;
  expect(everything).not.toMatch(/SECRET|MESSAGE|Aarav|REPLYBODY/);
  expect(failed.cause).toBeUndefined();
  return failed;
}

/** The socket is gone; the test times out otherwise. */
const isClosed = async (seen: Seen | undefined) => {
  expect(seen).toBeDefined();
  await seen?.closed;
};

describe('the reply', () => {
  it('M1 passes the content on exactly, with the model and fingerprint', async () => {
    const content = ' {"intent": "other"}\n';
    expect(await answerOf(completionJson(content))).toEqual({
      modelId: 'deepseek-flash/fp_test',
      response: content,
    });
  });

  it('M2 reads a body after keep-alive blank lines', async () => {
    const { answer } = await ask((response) => {
      response.writeHead(200);
      response.write('\n\n\r\n');
      setTimeout(() => response.end(`\n${completionJson('{}')}`), 20);
    });
    expect((await answer).response).toBe('{}');
  });

  it.each([
    'length',
    'content_filter',
    'insufficient_system_resource',
    'aborted',
    'tool_calls',
    'something_new',
    null,
  ])('M3 gives no response for finish_reason %s', async (finish) => {
    expect((await answerOf(completionJson('{}', { finish }))).response).toBeNull();
  });

  it('M4 returns content of only spaces as it is', async () => {
    expect((await answerOf(completionJson('   '))).response).toBe('   ');
  });

  it.each([400, 401, 402, 422, 429, 500, 503])('M5 rejects %i after one request', async (code) => {
    const { server, answer } = await ask(reply('REPLYBODY', code));
    expect((await rejection(answer)).message).toContain(String(code));
    expect(server.requests).toHaveLength(1);
  });

  it.each([
    ['not JSON', 'REPLYBODY'],
    ['empty', ''],
    ['without choices', '{"note":"REPLYBODY"}'],
    ['with no choice', '{"choices":[],"note":"REPLYBODY"}'],
  ])('M6 rejects a body that is %s', async (_name, body) => {
    const failed = rejection(answerOf(body));
    await expect(failed).resolves.toBeInstanceOf(ModelRequestFailed);
  });

  it('M6 gives no response for null content', async () => {
    expect((await answerOf(completionJson(null))).response).toBeNull();
  });

  it.each<[string, Handler]>([
    ['waiting for headers', () => {}],
    [
      'reading keep-alive lines',
      (response) => {
        response.writeHead(200);
        const beat = setInterval(() => response.write('\n'), 5);
        response.on('close', () => clearInterval(beat));
      },
    ],
  ])('M7 an abort while %s ends the request and closes the socket', async (_name, handle) => {
    const stop = new AbortController();
    const { server, answer } = await ask(handle, stop.signal);
    const failed = rejection(answer);
    await expect.poll(() => server.requests.length).toBe(1);
    await delay(30);
    stop.abort();
    await expect(failed).resolves.toBeInstanceOf(ModelRequestFailed);
    await isClosed(server.requests[0]);
  });

  it('M8 stops reading an endless body at the byte limit', async () => {
    const chunk = ' '.repeat(8 * 1024);
    let written = 0;
    const { server, answer } = await ask((response) => {
      response.writeHead(200);
      const pump = setInterval(() => {
        written += chunk.length;
        response.write(chunk);
      }, 1);
      response.on('close', () => clearInterval(pump));
    });
    await rejection(answer);
    await isClosed(server.requests[0]);
    expect(written).toBeGreaterThan(MAX_REPLY_BYTES);
  });

  it('M8 takes a body of exactly 64 KiB, and not one byte more', async () => {
    const body = completionJson('{}');
    const padding = ' '.repeat(65_536 - body.length);
    expect((await answerOf(padding + body)).response).toBe('{}');
    await rejection(answerOf(` ${padding}${body}`));
  });

  it('M8 rejects a huge body that is otherwise a good answer', async () => {
    const failed = rejection(answerOf(completionJson(' '.repeat(MAX_REPLY_BYTES))));
    await expect(failed).resolves.toBeInstanceOf(ModelRequestFailed);
  });

  it.each([301, 302, 307, 308])('M9 does not follow a %i redirect', async (code) => {
    const other = await serve(reply(completionJson('{}')));
    const { answer } = await ask((response) => {
      response.writeHead(code, { Location: `${other.baseUrl}/chat/completions` }).end();
    });
    await rejection(answer);
    expect(other.requests).toEqual([]);
  });

  it('M10 says nothing when the connection drops or the key cannot be a header', async () => {
    await rejection((await ask((response) => response.destroy())).answer);
    const server = await serve(reply(completionJson('{}')));
    const model = createDeepSeekModel({ apiKey: `${KEY}\nx`, baseUrl: server.baseUrl });
    await rejection(model.ask(input, new AbortController().signal));
    expect(server.requests).toEqual([]);
  });

  it.each<[unknown, unknown, string]>([
    ['m'.repeat(300), 'fp', 'm'.repeat(100)],
    ['deep\u0000seek\n\u001b-é', 'fp\r_1', 'deepseek-/fp_1'],
    ['deepseek-flash', 'f'.repeat(200), 'deepseek-flash'],
    ['deepseek-flash', null, 'deepseek-flash'],
    ['\u0000\n', 'fp', 'unknown'],
    [42, undefined, 'unknown'],
  ])('M11 stores the model id of %j safely', async (model, fingerprint, modelId) => {
    const answer = await answerOf(completionJson('{}', { model, fingerprint }));
    expect(answer).toEqual({ modelId, response: '{}' });
  });

  it.each(['{"a":"\0"}', 'half \ud800', 'half \udc00'])(
    'M12 gives no response for text Postgres cannot store: %j',
    async (content) => {
      expect((await answerOf(completionJson(content))).response).toBeNull();
    },
  );
});
