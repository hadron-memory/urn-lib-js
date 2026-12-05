// Not a corpus case: message wording is not a cross-language contract
// (cor:urn:010:02). It pins urn-lib-js#53: a federation refusal at the boundary
// gate keeps the gate's framing and carries the parse error's own message.

import { describe, it, expect } from 'vitest';
import { assertFullyQualifiedUrn, UrnNotQualifiedError } from '../src/index.js';

const refusal = (input: string): UrnNotQualifiedError => {
  try {
    assertFullyQualifiedUrn(input, 'node');
  } catch (err) {
    if (err instanceof UrnNotQualifiedError) return err;
    throw err;
  }
  throw new Error('expected a refusal');
};

describe('federation refusal message (issue #53)', () => {
  it('frames the parse error as a qualification failure', () => {
    const input = 'hrn:node:acme.com:mem:loc@other.example';
    const err = refusal(input);
    expect(err.message).toBe(`URN "${input}" is not fully qualified: ${err.parseCause!.message}`);
  });

  // hadron-server's refEcho matches this prefix (period, space) to keep the hint. It routes a federated refusal by
  // parseCause.reason before looking at the message, so the colon above does not reach that match.
  it('keeps the ". " prefix on every other refusal', () => {
    expect(refusal('hrn:node:acme.com').message).toMatch(/^URN "hrn:node:acme\.com" is not fully qualified\. Expected a node URN/);
  });
});
