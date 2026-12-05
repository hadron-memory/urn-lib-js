// The gate's own check for `<urn>@<instance>` (#60). Library-local: cost and
// error detail are not part of the cross-language corpus.

import { describe, it, expect } from 'vitest';
import { assertFullyQualifiedUrn, splitNodeUrn, UrnNotQualifiedError } from '../src/index.js';

function refusal(f: () => void): UrnNotQualifiedError | null {
  try {
    f();
    return null;
  } catch (err) {
    if (!(err instanceof UrnNotQualifiedError)) throw err;
    return err;
  }
}

describe('stacked suffixes', () => {
  const core = 'hrn:memory:acme.com:slug';
  const gate = (n: number) => refusal(() => assertFullyQualifiedUrn(core + '@a.example'.repeat(n), 'memory'));

  // The rule applied to the text before the LAST `@`: refused when the gate
  // accepts that text, accepted when the gate refuses it, so the answer alternates.
  it('answers by the last split', () => {
    expect([1, 2, 3, 4, 5].map((n) => gate(n)?.parseCause?.reason ?? 'accepted')).toEqual([
      'federation-not-supported', 'accepted', 'federation-not-supported', 'accepted', 'federation-not-supported',
    ]);
  });

  // One pass over the suffixes: a recursive re-entry took seconds here.
  it('is bounded for a long chain', () => {
    const start = performance.now();
    gate(1500);
    gate(1501);
    expect(performance.now() - start).toBeLessThan(1000);
  }, 20000);
});

describe('error detail', () => {
  it('reports the whole input and the suffix', () => {
    const input = '@holger:notes:loc@other.example';
    const cause = refusal(() => void splitNodeUrn(input))?.parseCause;
    expect(cause?.input).toBe(input);
    expect(cause?.offendingSegment).toBe('@other.example');
  });
});
