import { describe, expect, it } from 'vitest';

import { createNonce, securityHeaders } from '../../src/infrastructure/http/security-headers';

const directives = (nonce: string): ReadonlyMap<string, string> =>
  new Map(
    (securityHeaders(nonce)['Content-Security-Policy'] ?? '').split('; ').map((directive) => {
      const [name = '', ...values] = directive.split(' ');
      return [name, values.join(' ')];
    }),
  );

describe('security headers', () => {
  it('allows this origin only, and inline scripts only with the nonce', () => {
    const policy = directives('abc');
    expect(policy.get('default-src')).toBe("'none'");
    expect(policy.get('script-src')).toBe("'self' 'nonce-abc'");
    const valuesOf = (...names: readonly string[]) => names.map((name) => policy.get(name));
    expect(new Set(valuesOf('connect-src', 'style-src', 'font-src', 'img-src'))).toEqual(
      new Set(["'self'"]),
    );
    expect(valuesOf('form-action')).toEqual(["'self'"]);
    expect(valuesOf('base-uri', 'frame-ancestors')).toEqual(["'none'", "'none'"]);
  });

  it('keeps pages out of caches and leaks no address', () => {
    expect(securityHeaders('abc')).toMatchObject({
      'Cache-Control': 'no-store',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), geolocation=(), microphone=()',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
  });

  it('makes a new nonce of 128 bits each time', () => {
    const nonces = Array.from({ length: 100 }, createNonce);
    expect(new Set(nonces).size).toBe(nonces.length);
    expect(new Set(nonces.map((nonce) => atob(nonce).length))).toEqual(new Set([16]));
  });
});
