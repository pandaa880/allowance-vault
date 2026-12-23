import { createHash } from 'node:crypto';
import type { Policy } from './policy.js';

/** Raise this when a gate or name-check rule changes, so open approvals are asked again. */
export const GATE_VERSION = 1;

/** JSON with object keys in one order, so equal policies give equal bytes. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'bigint') return item.toString();
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).toSorted(([a], [b]) => (a < b ? -1 : 1)));
  });
}

export const policyHash = (policy: Policy): string =>
  createHash('sha256')
    .update(canonicalJson({ gateVersion: GATE_VERSION, policy }))
    .digest('hex');
