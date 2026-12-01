// Lets plain Node run this repo's TypeScript sources in a child process (the kill-worker test).
// Sources import siblings as `./x.js` (NodeNext style) while the file on disk is `./x.ts`: when a
// relative `.js` import is missing, try the `.ts` file instead. Node's own type transform
// (`--experimental-transform-types`) does the rest.
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      const relativeJs = specifier.startsWith('.') && specifier.endsWith('.js');
      if (!relativeJs || error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
      return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
    }
  },
});
