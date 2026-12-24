import type { ModelPort } from './application/ports.js';

/** For processes that must never call a model: the worker, and every CLI command but `propose`. */
export const noModel: ModelPort = {
  ask: () => Promise.reject(new Error('this process has no model')),
};
