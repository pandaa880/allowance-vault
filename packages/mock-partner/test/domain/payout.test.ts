import { describe, expect, it } from 'vitest';
import { canonicalJson, err, ok } from '../../src/index.js';

describe('canonicalJson', () => {
  it('produces identical output regardless of object key order', () => {
    const first = {
      reference: 'claim-1',
      amount: '50000',
      currency: 'INR',
      metadata: { b: '2', claimId: 'claim-1', a: '1' },
    };
    const second = {
      metadata: { a: '1', b: '2', claimId: 'claim-1' },
      currency: 'INR',
      amount: '50000',
      reference: 'claim-1',
    };
    expect(canonicalJson(first)).toBe(canonicalJson(second));
  });

  it('distinguishes different values, omits undefined properties, and always returns a string', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalJson({ a: '100' })).not.toBe(canonicalJson({ a: '200' }));
    expect(canonicalJson([1, undefined, { y: 2, x: 1 }])).toBe('[1,null,{"x":1,"y":2}]');
    expect(typeof canonicalJson(undefined)).toBe('string');
    expect(canonicalJson(undefined)).toBe('null');
  });
});

describe('Result helpers', () => {
  it('constructs ok and err values', () => {
    expect(ok({ id: '1' })).toEqual({ ok: true, value: { id: '1' } });
    expect(err({ kind: 'NotFound' })).toEqual({ ok: false, error: { kind: 'NotFound' } });
  });
});
