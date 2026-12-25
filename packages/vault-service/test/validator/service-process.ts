// The service as its own process, so that it can be killed. It is `main.ts` with shorter waits.
import { logReport, runEntry, stopSignal } from '../../src/infrastructure/process.js';
import { createVaultService } from '../../src/infrastructure/service.js';
import { serviceSettings } from '../../src/infrastructure/settings.js';

await runEntry(async () => {
  const settings = await serviceSettings(process.env);
  const timing = {
    notFoundWindowMs: 5_000,
    pollIntervalMs: 200,
    maxPollIntervalMs: 1_000,
    stuckAfterMs: 5 * 60_000,
    submitTimeoutMs: 5_000,
    endingLateMs: 10 * 60_000,
  };
  await createVaultService({ ...settings, timing, report: logReport }).run(stopSignal());
});
