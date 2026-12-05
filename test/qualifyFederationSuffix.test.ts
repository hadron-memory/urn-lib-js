// The gate's own check for `<urn>@<instance>` (#60). Library-local: cost and
// error detail are not part of the cross-language corpus.

import { describe, it, expect } from 'vitest';
import {
  assertFullyQualifiedUrn, parseUrn, parseUrnV2, splitNodeUrn, UrnNotQualifiedError, UrnParseError,
} from '../src/index.js';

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

  it('refuses every count above one, with no federation cause', () => {
    expect(gate(1)?.parseCause?.reason).toBe('federation-not-supported');
    for (const n of [2, 3, 4, 5]) {
      const err = gate(n);
      expect(err, `${n} suffixes`).not.toBeNull();
      expect(err?.parseCause, `${n} suffixes`).toBeUndefined();
    }
  });

  // About 1 MB. The bound is loose; the point is a typed refusal in one pass.
  it('stays bounded for a long chain, at the gate and in both parsers', () => {
    const suffixes = '@a.example'.repeat(100_000);
    const start = performance.now();
    for (const [input, type] of [
      [core + suffixes, 'memory'],
      ['hrn:node:acme.com:mem:loc' + suffixes, 'node'],
    ] as const) {
      expect(refusal(() => assertFullyQualifiedUrn(input, type))).not.toBeNull();
    }
    for (const parse of [parseUrn, parseUrnV2]) {
      for (const input of [core + suffixes, 'hrn:mem:acme.com:slug' + suffixes, 'hrn:org:acme.com' + suffixes, core + '#data' + suffixes]) {
        expect(() => parse(input)).toThrow(UrnParseError);
      }
    }
    expect(performance.now() - start).toBeLessThan(3000);
  }, 60000);
});

describe('error detail', () => {
  it('reports the whole input and the suffix', () => {
    const input = '@holger:notes:loc@other.example';
    const cause = refusal(() => void splitNodeUrn(input))?.parseCause;
    expect(cause?.input).toBe(input);
    expect(cause?.offendingSegment).toBe('@other.example');
  });
});
