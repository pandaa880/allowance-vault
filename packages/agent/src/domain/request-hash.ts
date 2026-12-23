import { createHash } from 'node:crypto';
import type { PayoutRequest } from './request.js';

/** Every request field, in a fixed order, so "the same content" means the same hash. */
export function requestHash(request: PayoutRequest): string {
  const fields =
    request.kind === 'message'
      ? [request.kind, request.message, request.amount.toString(), request.route]
      : [request.kind, request.paymentId, request.amount.toString()];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
