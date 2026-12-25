// A part that keeps failing says so once per subject and error name, until the subject succeeds.
import type { Report } from './ports.js';

export type Part = 'consumer' | 'expirer';

export interface FailureLog {
  failed(part: Part, allowance: string | null, claim: string | null, error: unknown): void;
  succeeded(part: Part, allowance: string | null, claim: string | null): void;
}

const subject = (part: Part, allowance: string | null, claim: string | null) =>
  `${part} ${claim ?? allowance ?? ''}`;

export function createFailureLog(report: Report): FailureLog {
  const reported = new Map<string, Set<string>>();
  return {
    failed(part, allowance, claim, error) {
      const key = subject(part, allowance, claim);
      const names = reported.get(key) ?? new Set<string>();
      const name = error instanceof Error ? error.name : 'unknown error';
      if (names.has(name)) return;
      reported.set(key, names.add(name));
      report({ kind: 'failed', part, allowance, claim, error });
    },
    succeeded(part, allowance, claim) {
      reported.delete(subject(part, allowance, claim));
    },
  };
}
