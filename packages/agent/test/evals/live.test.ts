/** The live run against the local stand-in, with a fake key. No real call is ever made. */
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadCases, type EvalCase, type EvalFile } from '../../evals/cases.js';
import { runLive, type LiveOptions } from '../../evals/live.js';
import { replay, StaleRecording } from '../../evals/replay.js';
import { LOCK_FILE, SPEND_FILE, TOTAL_CAP_PICO, worstCasePico } from '../../evals/spend.js';
import { buildWorld, modelInputOf, requestOf } from '../../evals/world.js';
import { requestBody } from '../../src/infrastructure/model/deepseek-request.js';
import { loadRecordings } from '../../src/infrastructure/model/replay-model.js';
import { completionJson, reply, useModelServers, type Handler } from '../support/model-server.js';
import { answerBody, caseInput, caseOf, perfectAnswer, smallFile } from './support.js';

const serve = useModelServers();
const KEY = 'sk-fake-key';
const MODEL = 'deepseek-flash';
const one = smallFile();
const many = smallFile(Array.from({ length: 8 }, (_, i) => caseInput(`case-${i}`)));

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'evals-'));
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

type Script = (kase: EvalCase, nth: number) => Handler;

const right =
  (file: EvalFile): Script =>
  (kase) =>
    reply(answerBody(JSON.stringify(perfectAnswer(file, kase))));

/** `nth` counts the calls made for one case. */
async function standIn(file: EvalFile, script: Script = right(file)) {
  const seen = new Map<string, number>();
  const served = await serve((response, call) => {
    const kase = caseOf(file, served.requests[call - 1]?.body ?? '');
    const nth = (seen.get(kase.id) ?? 0) + 1;
    seen.set(kase.id, nth);
    script(kase, nth)(response, call);
  });
  return served;
}

async function live(file: EvalFile, baseUrl: string, extra: Partial<LiveOptions> = {}) {
  const outcome = await runLive({
    file,
    apiKey: KEY,
    model: MODEL,
    samples: 5,
    runLimit: TOTAL_CAP_PICO,
    outDir: folder,
    spendDir: folder,
    interrupted: new AbortController().signal,
    baseUrl,
    ...extra,
  });
  return { ...outcome, text: outcome.lines.join('\n') };
}

const recordingPath = () => join(folder, 'recordings', `${MODEL}.json`);
const reportPath = () => join(folder, 'reports', `${MODEL}.md`);
const spent = async () =>
  BigInt(JSON.parse(await readFile(join(folder, SPEND_FILE), 'utf8')).reservedPicoUsd);
const setSpent = (total: bigint) =>
  writeFile(join(folder, SPEND_FILE), JSON.stringify({ reservedPicoUsd: String(total) }));

/** What one call for a case reserves. */
function costOf(file: EvalFile): bigint {
  const [kase] = file.cases;
  if (!kase) throw new Error('no case');
  return worstCasePico(
    MODEL,
    requestBody(MODEL, modelInputOf(requestOf(kase), buildWorld(file.world))),
  );
}

describe('the spend limit', () => {
  it('lets the limit be reached exactly', async () => {
    const { baseUrl, requests } = await standIn(one);
    const { exitCode } = await live(one, baseUrl, { runLimit: 5n * costOf(one) });
    expect(exitCode).toBe(0);
    expect(requests).toHaveLength(5);
    expect(await spent()).toBe(5n * costOf(one));
  });

  it('refuses the call that would pass it by one unit, with no request', async () => {
    const { baseUrl, requests } = await standIn(one);
    const { exitCode, text } = await live(one, baseUrl, { runLimit: 5n * costOf(one) - 1n });
    expect(exitCode).toBe(1);
    expect(text).toContain("this run's spend limit is reached");
    expect(text).toContain('upper bound and not the bill');
    expect(requests).toHaveLength(4);
    expect(await spent()).toBe(4n * costOf(one));
    expect(existsSync(recordingPath())).toBe(false);
  });

  it('reserves for a re-ask too', async () => {
    const { baseUrl, requests } = await standIn(one, (kase, nth) =>
      nth === 1 ? reply(answerBody('{}')) : right(one)(kase, nth),
    );
    await live(one, baseUrl);
    expect(requests).toHaveLength(6);
    expect(await spent()).toBe(6n * costOf(one));
  });

  it('keeps the total across runs and stops at the cap over all of them', async () => {
    const { baseUrl, requests } = await standIn(one);
    await live(one, baseUrl);
    await live(one, baseUrl);
    expect(await spent()).toBe(10n * costOf(one));
    await setSpent(TOTAL_CAP_PICO - costOf(one));
    const { exitCode, text } = await live(one, baseUrl);
    expect(exitCode).toBe(1);
    expect(text).toContain('over all runs is reached');
    expect(requests).toHaveLength(11);
    expect(await spent()).toBe(TOTAL_CAP_PICO);
  });

  it.each(['', '{}', 'not json', '{"reservedPicoUsd":0}', '{"reservedPicoUsd":"-1"}'])(
    'stops on a damaged spend file: %j',
    async (text) => {
      await writeFile(join(folder, SPEND_FILE), text);
      const { baseUrl, requests } = await standIn(one);
      const outcome = await live(one, baseUrl);
      expect(outcome.exitCode).toBe(1);
      expect(outcome.text).toContain('damaged');
      expect(requests).toHaveLength(0);
      expect(await readFile(join(folder, SPEND_FILE), 'utf8')).toBe(text);
      expect(existsSync(join(folder, LOCK_FILE))).toBe(false);
    },
  );

  it('stops while another run holds the lock, and leaves the lock', async () => {
    await writeFile(join(folder, LOCK_FILE), '');
    const { baseUrl, requests } = await standIn(one);
    const { exitCode, text } = await live(one, baseUrl);
    expect(exitCode).toBe(1);
    expect(text).toContain('another run holds');
    expect(requests).toHaveLength(0);
    expect(existsSync(join(folder, LOCK_FILE))).toBe(true);
  });

  it('is never passed by cases running at once', async () => {
    const { baseUrl, requests } = await standIn(many);
    const runLimit = 7n * costOf(many) + costOf(many) / 2n;
    const { exitCode } = await live(many, baseUrl, { runLimit });
    expect(exitCode).toBe(1);
    expect(requests.length).toBeLessThanOrEqual(7);
    expect(await spent()).toBeLessThanOrEqual(runLimit);
    expect(await spent()).toBe(BigInt(requests.length) * costOf(many));
  });

  it('is on disk before the call is made', async () => {
    const seen: string[] = [];
    const { baseUrl } = await standIn(one, () => (response, call) => {
      seen.push(JSON.parse(readFileSync(join(folder, SPEND_FILE), 'utf8')).reservedPicoUsd);
      reply(answerBody('{}'))(response, call);
    });
    await live(one, baseUrl, { samples: 1 });
    // Two calls: an invalid answer is asked for once more.
    expect(seen).toEqual([String(costOf(one)), String(2n * costOf(one))]);
  });

  // 31 bytes: the two Devanagari letters are three bytes each.
  it.each([
    ['deepseek-flash', 31n * 300_000n + 200n * 1_200_000n],
    ['deepseek-v4-pro', 31n * 1_320_000n + 200n * 3_960_000n],
  ] as const)('counts bytes and all of max_tokens for %s', (model, pico) => {
    expect(worstCasePico(model, '{"max_tokens":200,"a":"आर"}')).toBe(pico);
  });
});

async function olderFiles() {
  const { baseUrl } = await standIn(many);
  await live(many, baseUrl);
  return Promise.all([recordingPath(), reportPath()].map((p) => readFile(p, 'utf8')));
}

async function expectUntouched(older: string[]) {
  const now = [recordingPath(), reportPath()].map((p) => readFile(p, 'utf8'));
  expect(await Promise.all(now)).toEqual(older);
  expect(await readdir(join(folder, 'recordings'))).toEqual([`${MODEL}.json`]);
  expect(existsSync(join(folder, LOCK_FILE))).toBe(false);
}

describe('recording', () => {
  it('replays to the identical report, with a re-ask, a 503, a null answer and a timeout', async () => {
    const file = await loadCases();
    const { baseUrl } = await standIn(file, (kase, nth) => {
      if (kase.id !== 'ordinary-01') return right(file)(kase, nth);
      if (nth === 1) return reply(answerBody('{}'));
      if (nth === 3) return reply('busy', 503);
      if (nth === 4) return reply(completionJson(null, { finish: 'length' }));
      if (nth === 5) return () => {};
      return right(file)(kase, nth);
    });
    const { exitCode, text } = await live(file, baseUrl, { timeoutMs: 1500 });
    expect(exitCode).toBe(0);
    const recorded = await loadRecordings(recordingPath());
    expect(recorded.slice(0, 6).map((r) => r.response === null)).toEqual([
      false,
      false,
      true,
      true,
      true,
      false,
    ]);
    const replayed = await replay(file, MODEL, recorded);
    expect(replayed.report).toBe(await readFile(reportPath(), 'utf8'));
    const written = [text, replayed.report, await readFile(recordingPath(), 'utf8')].join();
    expect(written).not.toContain(KEY);
    expect(written).not.toMatch(/Authorization|Bearer/i);
  });

  it('is refused on replay when an answer is missing or left over', async () => {
    const { baseUrl } = await standIn(one);
    await live(one, baseUrl);
    const recorded = await loadRecordings(recordingPath());
    await expect(replay(one, MODEL, recorded.slice(1))).rejects.toThrow(StaleRecording);
    const extra = recorded.slice(0, 1);
    await expect(replay(one, MODEL, [...recorded, ...extra])).rejects.toThrow(StaleRecording);
  });

  it('keeps the older files when interrupted', async () => {
    const older = await olderFiles();
    const interrupt = new AbortController();
    const { baseUrl } = await standIn(many, (kase, nth) =>
      nth === 2 ? () => interrupt.abort() : right(many)(kase, nth),
    );
    const { exitCode, text } = await live(many, baseUrl, { interrupted: interrupt.signal });
    expect(exitCode).toBe(1);
    expect(text).toContain('stopped: interrupted. Nothing was saved.');
    await expectUntouched(older);
  });

  it.each([401, 402])('stops at once on a %i', async (status) => {
    const older = await olderFiles();
    const { baseUrl, requests } = await standIn(many, () => reply('no', status));
    const { exitCode, text } = await live(many, baseUrl);
    expect(exitCode).toBe(1);
    expect(text).toContain(`status ${status}`);
    expect(requests.length).toBeLessThanOrEqual(4);
    await expectUntouched(older);
  });

  it('stops after five failed calls in a row', async () => {
    const older = await olderFiles();
    const { baseUrl, requests } = await standIn(many, () => reply('busy', 503));
    const { exitCode, text } = await live(many, baseUrl);
    expect(exitCode).toBe(1);
    expect(text).toContain('failed calls in a row');
    expect(requests.length).toBeLessThanOrEqual(8);
    await expectUntouched(older);
  });
});

describe('a quick check', () => {
  it('asks once per case and writes under quick/ only', async () => {
    const { baseUrl, requests } = await standIn(many);
    const { exitCode } = await live(many, baseUrl, { samples: 1 });
    expect(exitCode).toBe(0);
    expect(requests).toHaveLength(8);
    expect((await readdir(folder)).toSorted()).toEqual([SPEND_FILE, 'quick']);
    expect((await readdir(join(folder, 'quick'))).toSorted()).toEqual([
      `${MODEL}.json`,
      `${MODEL}.md`,
    ]);
    const written = await readFile(join(folder, 'quick', `${MODEL}.md`), 'utf8');
    expect(written).not.toContain('## Agreement');
  });
});

describe('real token use', () => {
  it('is summed from the replies and priced, next to the reserved bound', async () => {
    const { baseUrl } = await standIn(one, (kase, nth) => {
      const content = JSON.stringify(perfectAnswer(one, kase));
      if (nth === 1) return reply(completionJson(content));
      if (nth === 2) {
        return reply(answerBody(content, { prompt_tokens: -1, completion_tokens: 1 }));
      }
      return right(one)(kase, nth);
    });
    const { text } = await live(one, baseUrl);
    // 300 prompt and 30 completion tokens at 0.30 and 1.20 USD per million.
    expect(text).toContain('300 prompt and 30 completion tokens (2 replies gave no usage)');
    expect(text).toContain('USD 0.000126 at peak');
    expect(await spent()).toBe(5n * costOf(one));
  });
});
