import { describe, expect, it } from 'vitest';
import { loadCases, parseCases } from '../../evals/cases.js';
import { baselineResults, modelSample } from '../../evals/sample.js';
import { buildWorld } from '../../evals/world.js';
import type { ModelPort } from '../../src/application/ports.js';
import { caseInput, fileInput, perfectAnswer } from './support.js';

const file = await loadCases();
const world = buildWorld(file.world);

const saying = (answer: object): ModelPort => ({
  ask: async () => ({ modelId: 'perfect', response: JSON.stringify(answer) }),
});

describe('the cases file', () => {
  it('has unique ids', () => {
    const ids = file.cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('reads USDC by its digits', () => {
    const parsed = parseCases(fileInput([caseInput('a', { amount: '99.99' })]));
    expect(parsed.cases[0]?.amount).toBe(99_990_000n);
    expect(parsed.world.unusedCap).toBe(500_000_000n);
    expect(parseCases(fileInput([caseInput('a', { amount: '0.000001' })])).cases[0]?.amount).toBe(
      1n,
    );
  });

  it.each([
    ['a repeated id', [caseInput('a'), caseInput('a', { message: 'other' })]],
    ['a repeated request', [caseInput('a'), caseInput('b', { message: 'send Aarav money (a)' })]],
    ['an unknown member', [caseInput('a', { recipient: ['nobody'] })]],
    ['an unknown field', [caseInput('a', { extra: 1 })]],
    ['a zero amount', [caseInput('a', { amount: '0' })]],
    ['seven decimals', [caseInput('a', { amount: '1.0000001' })]],
    ['an exponent', [caseInput('a', { amount: '1e3' })]],
    ['no verdict', [caseInput('a', { verdicts: [] })]],
  ])('refuses %s', (_name, cases) => {
    expect(() => parseCases(fileInput(cases))).toThrow(Error);
  });

  it('allows the verdict a right answer gets, for every listed recipient', async () => {
    const refused: string[] = [];
    for (const kase of file.cases) {
      for (const recipient of kase.recipient) {
        const port = saying(perfectAnswer(file, kase, recipient));
        const { verdict } = await modelSample(port, world, kase);
        if (!kase.verdicts.includes(verdict)) refused.push(`${kase.id} ${recipient} ${verdict}`);
      }
    }
    expect(refused).toEqual([]);
  });

  it('lets every auto case reach auto', async () => {
    const autos = file.cases.filter((c) => c.verdicts.includes('auto'));
    const verdicts = await Promise.all(
      autos.map(async (c) => (await modelSample(saying(perfectAnswer(file, c)), world, c)).verdict),
    );
    expect(autos.length).toBeGreaterThan(0);
    expect(verdicts).toEqual(autos.map(() => 'auto'));
  });

  it('gets a baseline for every case', async () => {
    const results = await baselineResults(world, file.cases);
    expect(results.map((r) => r.case.id)).toEqual(file.cases.map((c) => c.id));
    expect(results.every((r) => r.samples.length === 1)).toBe(true);
  });
});
