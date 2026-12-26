import { createCsrfMiddleware, createMiddleware, createStart } from '@tanstack/react-start';

import { createNonce, securityHeaders } from './infrastructure/http/security-headers';

const secureResponses = createMiddleware().server(async ({ next }) => {
  const nonce = createNonce();
  const result = await next({ context: { nonce } });
  // The dev server injects its own inline scripts and styles; only built pages are locked down.
  if (import.meta.env.PROD) {
    for (const [name, value] of Object.entries(securityHeaders(nonce))) {
      result.response.headers.set(name, value);
    }
  }
  return result;
});

// Start adds this check by itself only while there is no start file.
const sameOriginServerFunctions = createCsrfMiddleware({
  filter: ({ handlerType }) => handlerType === 'serverFn',
});

export const startInstance = createStart(() => ({
  requestMiddleware: [secureResponses, sameOriginServerFunctions],
}));
