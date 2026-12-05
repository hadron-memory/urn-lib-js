// urn-lib-js#25 (paired with urn-lib-go#14): the fix hint of UrnNotQualifiedError names the v2 URN form and says
// the v1 double-colon form is still accepted on input. The strings below are the contract with urn-lib-go (its
// qualify_hint_test.go carries the same ones): change both together.

import { describe, it, expect } from 'vitest';
import { assertFullyQualifiedUrn, UrnNotQualifiedError, type ExpectedUrnType } from '../src/index.js';

const V1_NOTE = ' The v1 double-colon form is still accepted on input.';

// kind -> [a relative input that fails the gate, the whole expected message].
const CASES: Record<ExpectedUrnType, [string, string]> = {
  org: ['', 'URN "" is not fully qualified. Expected a org URN with at least 1 hierarchy segment (e.g., "acme.com").'],
  memory: ['mmdata', 'URN "mmdata" is not fully qualified. Expected a memory URN with at least 2 hierarchy segments (org:memory, e.g., "hrn:mem:acme.com:mmdata").' + V1_NOTE],
  agent: ['coding-agent', 'URN "coding-agent" is not fully qualified. Expected a agent URN with at least 2 hierarchy segments (org:agent-slug, e.g., "hrn:agent:acme.com:coding-agent").' + V1_NOTE],
  app: ['dev-app', 'URN "dev-app" is not fully qualified. Expected a app URN with at least 2 hierarchy segments (org:app-slug, e.g., "hrn:app:acme.com:dev-app").' + V1_NOTE],
  node: ['review:sort-imports', 'URN "review:sort-imports" is not fully qualified. Expected a node URN with at least 3 hierarchy segments (org:memory:loc, e.g., "hrn:node:acme.com:mmdata:review:sort-imports").' + V1_NOTE],
  edge: ['intro:next', 'URN "intro:next" is not fully qualified. Expected a edge URN with at least 3 hierarchy segments (org:memory:loc, e.g., "hrn:edge:acme.com:mmdata:intro:next").' + V1_NOTE],
  user: ['', 'URN "" is not fully qualified. Expected a user URN with at least 1 hierarchy segment (the handle, e.g., "holger").'],
  secret: ['stripe-key', 'URN "stripe-key" is not fully qualified. Expected a secret URN with at least 2 hierarchy segments (owner root:name, e.g., "hrn:secret:acme.com:stripe-key"); an App secret is spelled hrn:secret:<root>:app:<app-slug>:<name>.' + V1_NOTE],
};
const FALLBACK = 'URN "x" is not fully qualified. Use the canonical form "hrn:<type>:<org>:<memory>[:<loc>]" — org and memory slugs are mandatory at the API boundary.' + V1_NOTE;

const messageOf = (input: string, kind?: ExpectedUrnType): string => {
  try {
    if (kind) assertFullyQualifiedUrn(input, kind); else throw new UrnNotQualifiedError(input);
  } catch (e) {
    expect(e).toBeInstanceOf(UrnNotQualifiedError);
    const err = e as UrnNotQualifiedError;
    expect(err.code).toBe('URN_NOT_QUALIFIED');
    expect(err.offendingValue).toBe(input);
    expect(err.expectedType).toBe(kind);
    return err.message;
  }
  throw new Error('expected the gate to refuse ' + JSON.stringify(input));
};

describe('UrnNotQualifiedError hint text (#25)', () => {
  for (const [kind, [input, message]] of Object.entries(CASES) as [ExpectedUrnType, [string, string]][]) {
    it(`${kind}: names the v2 form, no double-colon, message is the contract text`, () => {
      const got = messageOf(input, kind);
      expect(got).toBe(message);
      expect(got).not.toContain('::');
    });
  }

  it('the no-expectedType fallback names the v2 form and has no double-colon', () => {
    const got = messageOf('x');
    expect(got).toBe(FALLBACK);
    expect(got).not.toContain('::');
  });

  it('says v1 is still accepted on input, for every kind that used to hint it', () => {
    for (const kind of ['memory', 'agent', 'app', 'node', 'edge', 'secret'] as const) {
      expect(messageOf(CASES[kind][0], kind)).toContain('The v1 double-colon form is still accepted on input.');
    }
  });

  it('node and edge examples carry the typed prefix', () => {
    expect(messageOf(CASES.node[0], 'node')).toContain('"hrn:node:acme.com:mmdata:');
    expect(messageOf(CASES.edge[0], 'edge')).toContain('"hrn:edge:acme.com:mmdata:');
  });

  it('the v1 form is still accepted: the hint does not refuse what the gate takes', () => {
    expect(() => assertFullyQualifiedUrn('acme.com::mmdata::review:sort-imports', 'node')).not.toThrow();
    expect(() => assertFullyQualifiedUrn('acme.com::mmdata', 'memory')).not.toThrow();
  });
});
