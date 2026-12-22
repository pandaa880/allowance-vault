// The HTTP route: a body limit first (413), then the handler, which verifies the signature over the
// exact raw body before anything else. Responses are always empty; nothing about the secret,
// signature, headers or body is echoed back or logged.
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createWebhookHandler, type WebhookReceiverDeps } from '../application/webhook-receiver.js';

export const WEBHOOK_BODY_LIMIT_BYTES = 64 * 1024;

export function createWebhookReceiver(deps: WebhookReceiverDeps) {
  const handle = createWebhookHandler(deps);
  const app = new Hono();

  // Fixed kind only: an error's message or stack could carry request or connection details.
  app.onError(() => {
    console.error('webhook_internal_error');
    return new Response(null, { status: 500 });
  });

  // Stops reading at the limit, also for a chunked body that declares no length.
  const limit = bodyLimit({
    maxSize: WEBHOOK_BODY_LIMIT_BYTES,
    onError: () => new Response(null, { status: 413 }),
  });

  app.post('/webhooks/partner', limit, async (c) => {
    const result = await handle(await c.req.text(), c.req.header());
    return new Response(null, { status: result.status });
  });

  return app;
}
