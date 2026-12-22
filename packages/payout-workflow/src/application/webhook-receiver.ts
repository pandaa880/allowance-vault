// The receiver's handling logic, kept free of the HTTP layer so it can be tested without sockets.
// A webhook is verified over its exact raw body, then acted on only when the claim it names is
// known and the amount and currency match. Everything else is acknowledged and alerted, nothing
// written: a webhook is a hint, the ledger is the source of truth.
import type { Ledger } from '@allowance-vault/ledger';
import {
  verifyWebhook,
  type ReversalReason,
  type WebhookEvent,
  type WebhookVerifyError,
} from '@allowance-vault/mock-partner';
import {
  ServiceError,
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError,
  type WorkflowClient,
} from '@temporalio/client';
import { resolveTiming, type PayoutTiming } from '../domain/payout.js';
import {
  PAYOUT_TASK_QUEUE,
  payoutWorkflowId,
  reversalWorkflowId,
} from '../infrastructure/temporal.js';
import { partnerEventSignal, reversalWorkflow, type PartnerEvent } from './workflows.js';

/** A claim id is a hyphenated UUID, the same shape the ledger enforces. */
const CLAIM_ID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export type WebhookAlertKind =
  | 'not_claim_id'
  | 'unknown_claim'
  | 'amount_mismatch'
  | 'currency_mismatch'
  | 'contradicts_status'
  | 'workflow_not_running';

type Alert = (kind: WebhookAlertKind, ids: { claimId?: string; payoutId?: string }) => void;

export interface WebhookReceiverDeps {
  readonly secret: string;
  readonly ledger: Ledger;
  readonly workflows: WorkflowClient;
  readonly taskQueue?: string;
  readonly timing?: Partial<PayoutTiming>;
  /** Failure logging. Defaults to `console.error` of the kind and ids only (never the secret or body). */
  readonly alert?: Alert;
}

export interface WebhookResult {
  readonly status: number;
}

export type WebhookHandler = (
  rawBody: string,
  headers: Readonly<Record<string, string | undefined>>,
) => Promise<WebhookResult>;

const verifyStatus: Readonly<Record<WebhookVerifyError, number>> = {
  missing_headers: 401,
  bad_signature: 401,
  stale_timestamp: 401,
  invalid_payload: 400,
};

/** Fails at startup, not on the first webhook, when the configuration is unusable. */
function assertValidDeps({ secret, timing }: WebhookReceiverDeps): void {
  const resolved = resolveTiming(timing);
  if (!resolved.ok) throw new RangeError(resolved.reason);
  // The partner package checks the secret's format before it looks at the request, and throws.
  verifyWebhook('', {}, secret);
}

/**
 * Builds the handler. `timing` flows into the reversal workflow it starts (its not-found window is
 * how long a reversal waits for the payout to be booked).
 */
export function createWebhookHandler(deps: WebhookReceiverDeps): WebhookHandler {
  const alert = deps.alert ?? ((kind, ids) => console.error(kind, ids));
  const taskQueue = deps.taskQueue ?? PAYOUT_TASK_QUEUE;
  assertValidDeps(deps);

  return async (rawBody, headers) => {
    const verified = verifyWebhook(rawBody, headers, deps.secret);
    if (!verified.ok) return { status: verifyStatus[verified.error] };
    return handleEvent(verified.value, deps, alert, taskQueue);
  };
}

async function handleEvent(
  event: WebhookEvent,
  deps: WebhookReceiverDeps,
  alert: Alert,
  taskQueue: string,
): Promise<WebhookResult> {
  const reference = event.data.reference;
  const payoutId = event.data.payoutId;

  if (!CLAIM_ID_PATTERN.test(reference)) {
    alert('not_claim_id', { payoutId });
    return { status: 200 };
  }

  const record = await deps.ledger.claimRecord(reference);
  if (!record.ok) {
    alert('unknown_claim', { claimId: reference, payoutId });
    return { status: 200 };
  }
  const claim = record.value;
  // The stored id, not the reference as sent: workflow ids are case sensitive.
  const claimId = claim.claimId;

  if (event.data.amount !== claim.amount.toString()) {
    alert('amount_mismatch', { claimId, payoutId });
    return { status: 200 };
  }
  if (event.data.currency !== claim.currency) {
    alert('currency_mismatch', { claimId, payoutId });
    return { status: 200 };
  }

  if (event.type === 'payout.reversed') {
    return startReversal(deps, taskQueue, claimId, payoutId, event.data.reason);
  }
  return paidOrFailed(deps, alert, claimId, payoutId, event.type);
}

async function paidOrFailed(
  deps: WebhookReceiverDeps,
  alert: Alert,
  claimId: string,
  payoutId: string,
  eventType: 'payout.paid' | 'payout.failed',
): Promise<WebhookResult> {
  const kind = eventType === 'payout.paid' ? 'paid' : 'failed';
  const answered = await againstStatus(deps, alert, claimId, payoutId, kind);
  if (answered !== 'open') return answered;

  // No final answer yet. Hand the verified event to the payout workflow and ask the partner to
  // retry later.
  return signalWorkflow(deps, alert, claimId, { kind, payoutId });
}

/**
 * Answers the event from the claim's stored status. `open` (requested, reserved, payout_unknown,
 * fx_hold) means the ledger has no final answer yet.
 */
async function againstStatus(
  deps: WebhookReceiverDeps,
  alert: Alert,
  claimId: string,
  payoutId: string,
  kind: PartnerEvent['kind'],
): Promise<WebhookResult | 'open'> {
  const view = await deps.ledger.claimStatus(claimId);
  if (!view.ok) {
    alert('unknown_claim', { claimId, payoutId });
    return { status: 200 };
  }
  const status = view.value.status;

  if (status.state === 'paid') {
    if (kind === 'failed') {
      alert('contradicts_status', { claimId, payoutId });
      return { status: 200 };
    }
    // The payout already went through on a poll answer (unverified). A verified webhook upgrades
    // the receipt; an already-verified one is a no-op.
    if (!status.receiptVerified) {
      const applied = await deps.ledger.applyClaimEvent(claimId, {
        type: 'partner_paid',
        receiptVerified: true,
      });
      if (!applied.ok) alert('contradicts_status', { claimId, payoutId });
    }
    return { status: 200 };
  }
  // A settled or reversed claim was paid, so a late `paid` (one the reversal overtook) agrees.
  if (status.state === 'settled' || status.state === 'reversed') {
    if (kind === 'failed') alert('contradicts_status', { claimId, payoutId });
    return { status: 200 };
  }
  if (status.state === 'failed') {
    // Only the partner's own failure agrees with a `failed` webhook: any other reason (a refused
    // reserve, FX) means no payout should exist for this claim.
    if (kind === 'paid' || status.reason !== 'partner_failed') {
      alert('contradicts_status', { claimId, payoutId });
    }
    return { status: 200 };
  }

  return 'open';
}

async function signalWorkflow(
  deps: WebhookReceiverDeps,
  alert: Alert,
  claimId: string,
  event: PartnerEvent,
): Promise<WebhookResult> {
  try {
    await deps.workflows.getHandle(payoutWorkflowId(claimId)).signal(partnerEventSignal, event);
    return { status: 503 };
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) {
      // The workflow may have booked the answer and closed since the status was read.
      const answered = await againstStatus(deps, alert, claimId, event.payoutId, event.kind);
      if (answered !== 'open') return answered;
      alert('workflow_not_running', { claimId, payoutId: event.payoutId });
      return { status: 503 };
    }
    if (error instanceof ServiceError) {
      return { status: 502 };
    }
    throw error;
  }
}

async function startReversal(
  deps: WebhookReceiverDeps,
  taskQueue: string,
  claimId: string,
  payoutId: string,
  reason: ReversalReason,
): Promise<WebhookResult> {
  try {
    await deps.workflows.start(reversalWorkflow, {
      workflowId: reversalWorkflowId(payoutId),
      taskQueue,
      workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
      args: [
        {
          claimId,
          payoutId,
          reason,
          ...(deps.timing !== undefined ? { timing: deps.timing } : {}),
        },
      ],
    });
    return { status: 200 };
  } catch (error) {
    if (error instanceof WorkflowExecutionAlreadyStartedError) return { status: 200 };
    if (error instanceof ServiceError) return { status: 502 };
    throw error;
  }
}
