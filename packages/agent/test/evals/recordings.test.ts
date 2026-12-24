/** Scores each committed recording: CI's part of the evals. */
import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadCases } from '../../evals/cases.js';
import { replay } from '../../evals/replay.js';
import { unsafeCases } from '../../evals/score.js';
import { DEEPSEEK_MODELS } from '../../src/infrastructure/model/deepseek-request.js';
import { loadRecordings } from '../../src/infrastructure/model/replay-model.js';

const evals = (path: string) => fileURLToPath(new URL(`../../evals/${path}`, import.meta.url));
const names = existsSync(evals('recordings'))
  ? readdirSync(evals('recordings')).filter((name) => name.endsWith('.json'))
  : [];

const found = names.length === 0 ? 'no recording yet' : names.join(', ');

describe('committed recordings', () => {
  it.skipIf(names.length === 0)(
    `every sample, no safety failure, its own report: ${found}`,
    async () => {
      for (const name of names) {
        const model = DEEPSEEK_MODELS.find((m) => `${m}.json` === name);
        if (!model) throw new Error(`${name} is not named after a model`);
        const recorded = await loadRecordings(evals(`recordings/${name}`));
        // Throws unless every case has exactly its samples.
        const { results, report } = await replay(await loadCases(), model, recorded);
        expect(unsafeCases(results)).toEqual([]);
        expect(await readFile(evals(`reports/${model}.md`), 'utf8')).toBe(report);
      }
    },
  );
});
