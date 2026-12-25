// What the entries share: stopping on a signal, and reports with no value of a setting in them.
import { TrackRefusedError, type Report as ReaderReport } from '@allowance-vault/events/chain';
import type { ServiceReport } from '../application/ports.js';
import { SettingsError } from './settings.js';

export function stopSignal(): AbortSignal {
  const controller = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM'] as const) {
    process.once(name, () => controller.abort());
  }
  return controller.signal;
}

/** What the operator typed wrong. The message must hold no value. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

/** Only the name of a foreign error: its message may quote a URL with a key in it. */
export function errorName(error: unknown): string {
  if (error instanceof SettingsError || error instanceof UsageError) return error.message;
  if (error instanceof TrackRefusedError) return `${error.name}: ${error.reason}`;
  return error instanceof Error ? error.name : 'unknown error';
}

export function logReport(report: ServiceReport | ReaderReport): void {
  const line =
    'error' in report
      ? { ...report, error: errorName(report.error) }
      : report.kind === 'untrusted'
        ? { ...report, differences: report.differences.length }
        : report;
  console.error(JSON.stringify(line));
}

export async function runEntry(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.error(errorName(error));
    process.exitCode = 1;
  }
}
