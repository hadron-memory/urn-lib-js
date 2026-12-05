// API-boundary URN qualification (spec 022). Ported verbatim from hadron-server
// src/lib/urn.ts. assertFullyQualifiedUrn / splitNodeUrn throw
// UrnNotQualifiedError (distinct from UrnParseError) — the boundary gate.

import { UrnParseError } from './errors.js';
import { hasSchemePrefix } from './scheme.js';
import { V2_FRAGMENTS, FRAGMENT_PARENT_TYPES } from './v2.js';
import { parseUrn } from './parser.js';
import { isInstance } from './federation.js';

export type ExpectedUrnType =
  | 'org' | 'memory' | 'agent' | 'app' | 'node' | 'edge' | 'user' | 'secret';

const MIN_HIERARCHY_SEGMENTS: Record<ExpectedUrnType, number> = {
  org: 1, memory: 2, agent: 2, app: 2, node: 3, edge: 3, user: 1,
  // Secret: the v1 `::` shape is `<root>::<name>` (2). The #679 3-segment app-/memory-owned spelling is refused
  // by the parser (urn-lib-js#40); the App secret lives in the flat v2 grammar.
  secret: 2,
};

// Hints name the v2 grammar the platform emits (cor:urn:010:01); a node or edge example keeps its typed prefix because a
// bare v2 node URN is ambiguous. org and user have no hierarchy and carry no v1 note. urn-lib-go carries the same text.
const MIN_SEGMENTS_HINT: Record<ExpectedUrnType, string> = {
  org: '1 hierarchy segment (e.g., "acme.com")',
  memory: '2 hierarchy segments (org:memory, e.g., "hrn:mem:acme.com:mmdata")',
  agent: '2 hierarchy segments (org:agent-slug, e.g., "hrn:agent:acme.com:coding-agent")',
  app: '2 hierarchy segments (org:app-slug, e.g., "hrn:app:acme.com:dev-app")',
  node: '3 hierarchy segments (org:memory:loc, e.g., "hrn:node:acme.com:mmdata:review:sort-imports")',
  edge: '3 hierarchy segments (org:memory:loc, e.g., "hrn:edge:acme.com:mmdata:intro:next")',
  user: '1 hierarchy segment (the handle, e.g., "holger")',
  secret: '2 hierarchy segments (owner root:name, e.g., "hrn:secret:acme.com:stripe-key"); an App secret is spelled hrn:secret:<root>:app:<app-slug>:<name>',
};

/** Said after every hint that is not for org or user, so the v2 example does not read as a refusal of v1 input. */
const V1_STILL_ACCEPTED = ' The v1 double-colon form is still accepted on input.';

/** Node-role types that alias for `node` at the qualification boundary (D11 cat 2). */
const NODE_ROLE_ALIASES: ReadonlySet<string> = new Set<string>([
  'abstract', 'partial', 'parent', 'plan', 'prompt', 'record', 'task', 'review',
  'chat', 'chat-message', 'config', 'conversation', 'event', 'goal', 'stage',
  'condition', 'data',
]);

/**
 * Thrown when a non-ID-shaped input fails URN qualification. Carries a stable
 * `code` (`URN_NOT_QUALIFIED`) — the cross-language contract handle — plus the
 * offending value, expected type, and any underlying parse cause.
 */
export class UrnNotQualifiedError extends Error {
  public readonly code = 'URN_NOT_QUALIFIED';
  public readonly offendingValue: string;
  public readonly expectedType: ExpectedUrnType | undefined;
  public readonly parseCause: UrnParseError | undefined;

  constructor(offendingValue: string, cause?: UrnParseError, expectedType?: ExpectedUrnType) {
    const fixHint = expectedType
      ? `Expected a ${expectedType} URN with at least ${MIN_SEGMENTS_HINT[expectedType]}.${expectedType === 'org' || expectedType === 'user' ? '' : V1_STILL_ACCEPTED}`
      : `Use the canonical form "hrn:<type>:<root>[:<segment>...]", for example "hrn:mem:acme.com:mmdata" — the owner root is mandatory at the API boundary.${V1_STILL_ACCEPTED}`;
    // A federated `<urn>@<instance>` (#27) keeps the gate's framing and says what it is (#53).
    super(cause?.reason === 'federation-not-supported'
      ? `URN "${offendingValue}" is not fully qualified: ${cause.message}`
      : `URN "${offendingValue}" is not fully qualified. ${fixHint}`);
    this.name = 'UrnNotQualifiedError';
    this.offendingValue = offendingValue;
    this.expectedType = expectedType;
    this.parseCause = cause;
  }
}

/**
 * The `federation-not-supported` refusal `parseUrn` gives `input`, or null.
 * A bare input (no `hrn:`/`urn:` prefix, which this gate accepts) is judged as
 * the expected type: `<root>::<mem>::<loc>@other.example` for a node is
 * `hrn:node:<root>::<mem>::<loc>@other.example`.
 * A flat bare memory takes the v2 type word `mem`, the only one parseUrn reads flat (urn-lib-go#37).
 */
function parserFederationRefusal(input: string, expectedType: ExpectedUrnType): UrnParseError | null {
  if (!input.includes('@')) return null;
  const typeWord = expectedType === 'memory' && !input.includes('::') ? 'mem' : expectedType;
  const candidate = hasSchemePrefix(input) ? input : `hrn:${typeWord}:${input}`;
  try {
    parseUrn(candidate);
  } catch (err) {
    if (!(err instanceof UrnParseError)) throw err;
    if (err.reason !== 'federation-not-supported') return null;
    return candidate === input ? err : new UrnParseError(input, err.reason, err.offendingSegment);
  }
  return null;
}

/**
 * `parseUrn` refuses some spellings this gate accepts (a two-atom `hrn:memory:`,
 * a bare `@<handle>` owner), so its verdict alone let `<urn>@<instance>` pass as
 * local (#60). The rule: refuse when the gate would accept the text before the
 * last `@`. With stacked suffixes that text is judged the same way, so the answer
 * is built up from the innermost one. Done in one pass, never by re-entering the
 * gate: the input is caller-controlled.
 */
function suffixFederationRefusal(input: string, expectedType: ExpectedUrnType): UrnParseError | null {
  let end = input.length;
  let first = -1;
  let last = -1;
  let count = 0;
  for (;;) {
    const at = input.lastIndexOf('@', end - 1);
    if (at <= 0 || !isInstance(input.slice(at + 1, end))) break;
    if (count === 0) last = at;
    first = end;
    end = at;
    count++;
  }
  if (count === 0) return null;
  // `accepted` is the gate's answer for the text with no suffix, then with one,
  // two, ... A suffix adds no `:`, so every suffixed text has the shape of the first.
  let accepted = hasQualifiedShape(input.slice(0, end), expectedType);
  if (count > 1) {
    const suffixedShape = hasQualifiedShape(input.slice(0, first), expectedType);
    for (let i = 1; i < count; i++) accepted = suffixedShape && !accepted;
  }
  return accepted ? new UrnParseError(input, 'federation-not-supported', input.slice(last)) : null;
}

function hasQualifiedShape(input: string, expectedType: ExpectedUrnType): boolean {
  try {
    assertQualifiedShape(input, expectedType);
    return true;
  } catch (err) {
    if (!(err instanceof UrnNotQualifiedError)) throw err;
    return false;
  }
}

const QUAL_PREFIX_RE = /^(?:hrn|urn):([a-z][a-z0-9-]*):(.+)$/;
const QUAL_PREFIX_STRIP_RE = /^(?:hrn|urn):[a-z][a-z0-9-]*:(.+)$/;
const TRIPLE_COLON_RE = /:{3,}/;

/**
 * Reject inputs intended as URNs that lack the fully-qualified shape for
 * `expectedType`. Checks SHAPE (segment count + structural integrity), not full
 * canonical grammar. Throws `UrnNotQualifiedError`. Callers MUST filter ID-shape
 * inputs before invoking this.
 */
export function assertFullyQualifiedUrn(input: string, expectedType: ExpectedUrnType): void {
  // `<urn>@<instance>` (#27): the shape check below never looks at the atom
  // charset, so on its own it would pass a federated URN as local (and the
  // decomposers would report `loc@other.example` as the loc). Refuse it here,
  // with the federation refusal as `parseCause`, before any shape rule.
  const federation = parserFederationRefusal(input, expectedType)
    ?? suffixFederationRefusal(input, expectedType);
  if (federation) throw new UrnNotQualifiedError(input, federation, expectedType);

  assertQualifiedShape(input, expectedType);
}

/** The shape rules alone, with no federation check. */
function assertQualifiedShape(input: string, expectedType: ExpectedUrnType): void {
  let path = input;
  let prefixType: string | null = null;
  const prefixMatch = input.match(QUAL_PREFIX_RE);
  if (prefixMatch) {
    prefixType = prefixMatch[1]!;
    path = prefixMatch[2]!;
  } else if (hasSchemePrefix(input)) {
    throw new UrnNotQualifiedError(input, undefined, expectedType);
  }

  if (prefixType === 'loc') {
    throw new UrnNotQualifiedError(input, undefined, expectedType);
  }

  if (prefixType !== null && prefixType !== expectedType) {
    const isNodeRoleAlias = expectedType === 'node' && NODE_ROLE_ALIASES.has(prefixType);
    // The grammar-v2 `mem` type word aliases `memory` at the boundary (#697
    // emission flip), so a v2-emitted `hrn:mem:root:slug` qualifies as a memory.
    const isMemoryAlias = expectedType === 'memory' && prefixType === 'mem';
    if (!isNodeRoleAlias && !isMemoryAlias) {
      throw new UrnNotQualifiedError(input, undefined, expectedType);
    }
  }

  if (TRIPLE_COLON_RE.test(path)) {
    throw new UrnNotQualifiedError(input, undefined, expectedType);
  }

  const segments = path.includes('::') ? path.split('::') : path.split(':');
  if (segments.some((s) => s.length === 0)) {
    throw new UrnNotQualifiedError(input, undefined, expectedType);
  }
  if (segments.length < MIN_HIERARCHY_SEGMENTS[expectedType]) {
    throw new UrnNotQualifiedError(input, undefined, expectedType);
  }
}

/**
 * The decomposition of a node or edge URN. `loc` is GRAMMAR-NORMALIZED: both
 * `hrn:node:acme.com::specs::cor:urn` and `hrn:node:acme.com:specs:cor:urn`
 * yield `cor:urn`, so a caller never has to know which grammar it was handed.
 *
 * This is the reason to prefer these decomposers over `ParsedUrn.pathSegments`,
 * which is a RAW split whose shape follows the input grammar (#12).
 */
export interface NodeLikeUrnParts {
  /** The bare memory URN — `<org>:<memorySlug>`, or the full path for a
   * multi-segment memory (`<org>:<app>:<agent>:<role>`). */
  memoryUrn: string;
  /** The opaque loc within that memory, colon-joined. Never carries a fragment. */
  loc: string;
  /** Present only when the input carried a `#<fragment>` suffix (v2 `#data`). */
  fragment?: string;
}

/**
 * Split a fully-qualified node or edge URN. Shared by `splitNodeUrn` and
 * `splitEdgeUrn` — node and edge have the same `<root>::<mem>::<loc...>` shape,
 * and an edge loc is an opaque terminal (never re-split into `source:target`).
 */
function splitNodeLikeUrn(input: string, expectedType: 'node' | 'edge'): NodeLikeUrnParts {
  // Strip an optional trailing `#<fragment>` FIRST (#13). v2 spells node-data as
  // a `#data` fragment of its parent, and the decomposition below is purely
  // positional — left in place the fragment would ride along into the terminal
  // atom and produce `loc: 'cor:urn#data'`, which is not a loc: no memory
  // contains it, `#` is outside the atom charset, and a caller using it as a
  // lookup key gets a silent miss. The v1 spelling of the same resource
  // (`hrn:data:<root>::<mem>::<loc>`) yields a clean loc, so folding the
  // fragment in would make one resource decompose two different ways.
  let fragment: string | undefined;
  let urn = input;
  const hashIdx = input.indexOf('#');
  if (hashIdx !== -1) {
    fragment = input.slice(hashIdx + 1);
    urn = input.slice(0, hashIdx);
    // Validate the fragment against the SAME rules `parseUrnV2` enforces, before
    // stripping it. Otherwise these decomposers — which are self-validating by
    // contract — would be more permissive than `parseUrn` for the same input,
    // silently accepting `#bogus` (not a registered fragment word) or a fragment
    // on an edge (only node/apprun may parent one) and handing back a clean loc.
    if (!V2_FRAGMENTS.has(fragment) || !FRAGMENT_PARENT_TYPES.has(expectedType)) {
      throw new UrnNotQualifiedError(input, undefined, expectedType);
    }
  }

  assertFullyQualifiedUrn(urn, expectedType);

  const prefixMatch = urn.match(QUAL_PREFIX_STRIP_RE);
  const path = prefixMatch ? prefixMatch[1]! : urn;

  // v1 hierarchy (`::`) vs flat v2 (single `:`) — and the two grammars put the
  // memory/loc boundary in DIFFERENT places, so they can't share one rule:
  //
  //   v1: the TERMINAL `::` segment is the opaque loc and everything before it
  //       is the memory path, which may be multi-segment
  //       (`<org>::<app>::<agent>::<role>::<loc>` — see the parser, where only
  //       the final segment is unbounded). Slicing a fixed two segments here
  //       silently moved most of a multi-segment memory into the loc.
  //   v2: `hrn:<type>:<root>:<mem>:<loc...>` — the memory is exactly ONE atom
  //       after the root, and everything past it is the loc.
  //
  // Both still normalize to the same `loc` for the common 3-part case, which is
  // the whole point of preferring these over `pathSegments`.
  const isV1 = path.includes('::');
  const parts = isV1 ? path.split('::') : path.split(':');
  const out: NodeLikeUrnParts = isV1
    ? {
        memoryUrn: parts.slice(0, -1).join(':'),
        loc: parts[parts.length - 1]!,
      }
    : {
        memoryUrn: `${parts[0]!}:${parts[1]!}`,
        loc: parts.slice(2).join(':'),
      };
  if (fragment !== undefined) out.fragment = fragment;
  return out;
}

/**
 * Split a fully-qualified node URN into its memory URN and the loc within that
 * memory. Self-validating (calls `assertFullyQualifiedUrn(input, 'node')`).
 * The returned `memoryUrn` is the bare `<org>:<memorySlug>` form; a `#data`
 * fragment is reported separately rather than folded into `loc` (#13).
 */
export function splitNodeUrn(input: string): NodeLikeUrnParts {
  return splitNodeLikeUrn(input, 'node');
}

/**
 * Split a fully-qualified edge URN into its memory URN and the loc within that
 * memory (#12). Same shape as `splitNodeUrn` — the edge loc is an OPAQUE
 * terminal and is never re-split into `source:target`.
 */
export function splitEdgeUrn(input: string): NodeLikeUrnParts {
  return splitNodeLikeUrn(input, 'edge');
}
