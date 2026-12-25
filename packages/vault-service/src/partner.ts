import { runVaultPartner } from './infrastructure/partner.js';
import { runEntry, stopSignal } from './infrastructure/process.js';
import { partnerSettings } from './infrastructure/settings.js';

await runEntry(async () => runVaultPartner(await partnerSettings(process.env), stopSignal()));
