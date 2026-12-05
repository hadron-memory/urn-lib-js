// Canonical-form URN parser (spec 021). Ported verbatim from hadron-server
// src/lib/urn.ts. Throws UrnParseError on any acceptance-rule violation.

import { UrnParseError } from './errors.js';
import { CANONICAL_SCHEME, LEGACY_SCHEME } from './scheme.js';
import {
  URN_TYPE_SET, NODE_URN_TYPES, NODE_PARTS, TYPE_MARKERS, ROLE_MARKERS, RESERVED_SLUGS,
  type CanonicalUrnType, type AliasCategory,
} from './registry.js';
import { validateAtomShape } from './slug.js';
import { parseUrnV2 } from './v2.js';
import { federationSuffixFailure } from './federation.js';

export interface ParsedUrn {
  type: CanonicalUrnType;
  /**
   * The RAW path split — **its shape follows the input's grammar** (#12).
   *
   * v1 input is split on `::`, so a segment may carry an internal `:`; flat-v2
   * input is split on the single `:`, so every atom is its own element. The two
   * spellings of one resource therefore differ:
   *
   * ```
   * hrn:node:acme.com::specs::cor:urn   → ['acme.com', 'specs', 'cor:urn']
   * hrn:node:acme.com:specs:cor:urn     → ['acme.com', 'specs', 'cor', 'urn']
   * ```
   *
   * This bites every type whose v1 form permits an internal `:` inside a
   * segment — `memory` (valued role markers like `app-user:<id>`), `node`, and
   * `edge`. `org`, `user`, `agent`, `app`, `secret` and `asset` are identical
   * under both grammars.
   *
   * **Don't index this to get a loc.** Use `splitNodeUrn` / `splitEdgeUrn`,
   * which normalize across grammars (and report a `#data` fragment separately),
   * or `parseUrnV2` when you want the v2 root/segments/fragment as fields.
   */
  pathSegments: string[];
  parserCanonical: string;
  inputForm: string;
  parserRewrites: AliasCategory[];
  needsResolverCanonicalization: boolean;
}

/**
 * URN types whose owner/author namespace may be a user handle written
 * `@<handle>` (spec 047) — every type whose first path-segment is an owner org.
 * Excludes `org`/`user` (their position-0 segment is the entity's own slug).
 */
const OWNER_NAMESPACED_TYPES: ReadonlySet<string> = new Set<string>([
  // `secret` (#679): its owner ROOT may be a user `@<handle>` like the others.
  'app', 'agent', 'memory', 'edge', 'secret', ...NODE_URN_TYPES,
]);

/**
 * Secret (#679): normalize a `user:<handle>` owner-root to the canonical
 * `@<handle>` form (both spellings are valid + equivalent; `@<handle>` is
 * canonical). Applies to the ROOT (position 0) of a secret URN only.
 */
function rewriteSecretUserRoot(segments: string[]): string[] {
  if (segments.length === 0) return segments;
  const m = /^user:([A-Za-z0-9._-]+)$/.exec(segments[0]!);
  return m ? [`@${m[1]}`, ...segments.slice(1)] : segments;
}

/**
 * Secret shape check at parse time. The v1 `::` secret arm is the flat shape only: `<root>::<name>` (two segments).
 * The #679 spelling `<root>::<app|memory>:<slug>::<name>` is REFUSED, never normalized into the App shape
 * (urn-lib-js#40, cor:urn:010:01 r81 Legacy clarification); the App shape lives in the flat v2 grammar
 * (`hrn:secret:<root>:app:<app-slug>:<name>`). The v1 spellings of the flat shape stay accepted.
 */
function validateSecretSegments(input: string, segments: string[]): void {
  if (segments.length > 2) {
    // One offending segment for one reason: by convention the second path segment, which is not always the surplus one.
    throw new UrnParseError(input, 'invalid-segment-shape', segments[1]);
  }
}

/** Parse-time per-segment charset/length validation + the spec-047 `@handle` gate. */
function validatePathSegment(
  input: string,
  segment: string,
  type: string,
  index: number,
  totalSegments: number,
): void {
  const atoms = segment.split(':');
  const ownerNamespaced = OWNER_NAMESPACED_TYPES.has(type);

  let authorContextHere = false;
  if (index >= 1) {
    if (type === 'agent') authorContextHere = index <= totalSegments - 1;
    else if (type === 'memory') authorContextHere = index <= totalSegments - 2;
    else if (NODE_URN_TYPES.has(type) || type === 'edge')
      authorContextHere = index <= totalSegments - 3;
  }

  const markerPrefixed = index >= 1 && atoms.length >= 2 && TYPE_MARKERS.has(atoms[0]!);
  const handleIdx = markerPrefixed ? 1 : 0;

  for (let j = 0; j < atoms.length; j++) {
    let atom = atoms[j]!;
    const isOwnerHandleAtom =
      ownerNamespaced &&
      j === handleIdx &&
      atom.startsWith('@') &&
      (index === 0 || (authorContextHere && atoms.length >= handleIdx + 2));
    if (isOwnerHandleAtom) {
      atom = atom.slice(1);
      if (atom.length === 0) {
        throw new UrnParseError(input, 'invalid-segment-shape', segment);
      }
    }
    validateAtomShape(input, atom);
  }
}

/** Enforce FR-020 internal-`:` shape rules per path-segment position. */
function rejectInvalidSegmentShapes(input: string, type: string, segments: string[]): void {
  const finalIdx = segments.length - 1;
  const isNodeUrn = NODE_URN_TYPES.has(type);
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    const atomCount = segment.split(':').length;
    if (i === 0) {
      if (atomCount !== 1) throw new UrnParseError(input, 'invalid-segment-shape', segment);
      continue;
    }
    if (isNodeUrn && i === finalIdx) continue; // leaf node loc: unbounded
    if (atomCount > 3) throw new UrnParseError(input, 'invalid-segment-shape', segment);
  }
}

/** Position-aware reserved-word rejection during parsing. */
function rejectReservedWordsAtIllegalPositions(input: string, type: string, segments: string[]): void {
  // Secret: its flat `<root>::<name>` shape doesn't follow the node/memory role-marker rules; enforce its own
  // shape here (it skips cat-4 stripping).
  if (type === 'secret') {
    validateSecretSegments(input, segments);
    return;
  }
  const finalIdx = segments.length - 1;
  let roleMarkerIdx: number | null;
  let minSegments: number;
  if (type === 'memory') {
    roleMarkerIdx = finalIdx;
    minSegments = 3;
  } else if (NODE_URN_TYPES.has(type)) {
    roleMarkerIdx = finalIdx - 1;
    minSegments = 4;
  } else {
    roleMarkerIdx = null;
    minSegments = 0;
  }

  const leafIsNodeLoc = NODE_URN_TYPES.has(type);
  for (let i = 0; i < segments.length; i++) {
    if (leafIsNodeLoc && i === finalIdx) continue;
    const atoms = segments[i]!.split(':');
    for (let j = 0; j < atoms.length; j++) {
      const atom = atoms[j]!;
      const lower = atom.toLowerCase();
      if (!RESERVED_SLUGS.has(lower)) continue;
      const isRoleMarkerPosition =
        roleMarkerIdx !== null &&
        i === roleMarkerIdx &&
        j === 0 &&
        segments.length >= minSegments &&
        (ROLE_MARKERS as readonly string[]).includes(lower);
      if (isRoleMarkerPosition) continue;
      throw new UrnParseError(input, 'reserved-word-slug', atom);
    }
  }
}

/** Cat 4 — strip optional type markers (`app:`/`agent:`/`memory:`) per segment. */
function stripTypeMarkers(segments: string[], urnType: string): { segments: string[]; fired: boolean } {
  // Secret (#679): the `app:`/`memory:` marker on a secret's owner segment is
  // STRUCTURAL (distinguishes app-owned from memory-owned) — never strip it.
  if (urnType === 'secret') return { segments, fired: false };
  let fired = false;
  const isNodeUrn = NODE_URN_TYPES.has(urnType);
  const lastIdx = segments.length - 1;
  const out = segments.map((segment, i) => {
    if (i === 0) return segment;
    if (isNodeUrn && i === lastIdx) return segment;
    const atoms = segment.split(':');
    if (atoms.length >= 2 && TYPE_MARKERS.has(atoms[0]!)) {
      fired = true;
      return atoms.slice(1).join(':');
    }
    return segment;
  });
  return { segments: out, fired };
}

/** Cat 1 — collapse install-by-self URN to definition URN when installing org == author org. */
function collapseSelfInstall(type: CanonicalUrnType, segments: string[]): { segments: string[]; fired: boolean } {
  if ((type !== 'memory' && type !== 'agent') || segments.length < 2) {
    return { segments, fired: false };
  }
  const orgSeg = segments[0]!;
  const lastScanIdx = type === 'memory' ? segments.length - 2 : segments.length - 1;
  for (let i = 1; i <= lastScanIdx; i++) {
    const atoms = segments[i]!.split(':');
    if (atoms.length !== 2) continue;
    if (atoms[0] !== orgSeg) continue;
    const collapsed = [...segments.slice(0, i), atoms[1]!, ...segments.slice(i + 1)];
    return { segments: collapsed, fired: true };
  }
  return { segments, fired: false };
}

/** Cat 2 — node-role polymorphism: node URNs always need a resolver check. */
function needsCat2(type: CanonicalUrnType, _segments: string[]): boolean {
  return type === 'node';
}

/** Cat 3 — path/slug shortening: single-atom install slot on a 3+-segment agent URN. */
function needsCat3(type: CanonicalUrnType, segments: string[]): boolean {
  if (type !== 'agent') return false;
  if (segments.length < 3) return false;
  const installSlot = segments[segments.length - 1]!;
  return installSlot.split(':').length === 1;
}

const LOC_PREFIX_RE = /^((urn|hrn):)?loc:/i;
const PREFIX_RE = /^(hrn|urn):([a-z][a-z0-9-]*):(.+)$/;
const EMBEDDED_LOC_RE = /(^|::)loc:/;

/**
 * grammar-v2 flat type words that have a v1 canonical equivalent, mapped to it.
 * A v2-emitted URN of one of these types is delegated to `parseUrnV2` and mapped
 * into the `ParsedUrn` shape (`mem` → `memory`, #697 emission flip). v2-ONLY
 * types (`apprun`, `noderev`, `appkey`, …) are absent on purpose — they never
 * existed in the v1 parser surface, so a `hrn:apprun:…` input keeps its v1
 * `unknown-type` error rather than silently gaining a partial parse here.
 */
const V2_TO_V1_TYPE: Readonly<Record<string, CanonicalUrnType>> = {
  mem: 'memory', org: 'org', user: 'user', agent: 'agent', app: 'app',
  node: 'node', edge: 'edge', asset: 'asset', secret: 'secret',
};

/**
 * grammar-v2 fragment words that have a v1 canonical TYPE equivalent (#8).
 *
 * v2 demoted the v1 node-PART type words — the registry's `NODE_PARTS`, i.e.
 * `data` and `condition` — from standalone types to `#<part>` fragments hanging
 * off the parent node (#696). The demotion changed the SPELLING, not the
 * meaning: v1's `hrn:data:<root>::<mem>::<loc>` and v2's
 * `hrn:node:<root>:<mem>:<loc>#data` name the same resource, and v1's data URN
 * carries exactly the parent node's path — only its type word differs. So the
 * fragment maps back onto its v1 type word for `.type` dispatch, precisely as
 * `mem` maps onto `memory` above.
 *
 * This is what makes the delegation SAFE for fragmented input: a consumer
 * switching on `.type` lands in the `case 'data'` arm it has always had for the
 * v1 spelling, instead of the parent's `case 'node'` arm (the #994 harm).
 * Derived from `NODE_PARTS` so the two registries cannot drift.
 */
const V2_FRAGMENT_TO_V1_TYPE: ReadonlyMap<string, CanonicalUrnType> = new Map(
  NODE_PARTS.map((part) => [part, part] as const),
);

/**
 * Delegate a v1-rejected input to the grammar-v2 flat parser (#697). Returns a
 * `ParsedUrn` when `input` is a flat-v2 URN of a type with a v1 equivalent,
 * else `null` (so `parseUrn` rethrows the original v1 error). The `.type` field
 * is the mapped v1 word (for consumer `switch (type)` dispatch) while
 * `.parserCanonical` keeps the actual v2 type word so the canonical string is a
 * valid, round-tripping v2 URN. v2 is already flat/pool-rooted, so no D11
 * resolver canonicalization applies.
 *
 * A FRAGMENTED input maps its fragment onto the fragment's v1 type word (#8):
 * `hrn:node:<root>:<mem>:<loc>#data` parses as `type: 'data'` over the same
 * path, which is exactly the v1 `hrn:data:<root>::<mem>::<loc>` reading. The
 * fragment stays in `parserCanonical` so the canonical string round-trips.
 */
function tryParseFlatV2(input: string): ParsedUrn | null {
  let parsed;
  try {
    parsed = parseUrnV2(input);
  } catch {
    return null;
  }
  const mappedType = V2_TO_V1_TYPE[parsed.type];
  if (!mappedType) return null;

  // Resolve the effective v1 type word. For a fragmented input that is the
  // FRAGMENT's v1 type word, not the parent's: v2 spells node-data as a `#data`
  // fragment of its node, v1 spelled it as the `data` type over the same path,
  // and both name the same resource (#696 demoted the type word to a fragment).
  //
  // Mapping it this way is what keeps the delegation from re-introducing #994:
  // reporting `type: 'node'` here would send a consumer dispatching on the
  // structured fields to the PARENT node instead of its data resource. With the
  // fragment mapped, that consumer lands in the same `case 'data'` arm it has
  // always had for the v1 spelling. A fragment with no v1 type word (none today
  // — `V2_FRAGMENTS` is `{data}`) is declined rather than silently flattened.
  //
  // A fragment on a v2-ONLY parent (`hrn:apprun:…#data`) never reaches here: its
  // parent type has no `V2_TO_V1_TYPE` entry, so it keeps its v1 unknown-type
  // error like every other v2-only type.
  let type = mappedType;
  let fragmentSuffix = '';
  if (parsed.fragment !== undefined) {
    const fragmentType = V2_FRAGMENT_TO_V1_TYPE.get(parsed.fragment);
    if (fragmentType === undefined) return null;
    type = fragmentType;
    fragmentSuffix = `#${parsed.fragment}`;
  }

  const parserRewrites: AliasCategory[] = [];
  if (input.startsWith(`${LEGACY_SCHEME}:`)) parserRewrites.push('legacy-urn-scheme');
  const pathSegments = [parsed.root, ...parsed.segments];
  return {
    type,
    pathSegments,
    parserCanonical:
      `${CANONICAL_SCHEME}:${parsed.type}:${pathSegments.join(':')}${fragmentSuffix}`,
    inputForm: input,
    parserRewrites,
    needsResolverCanonicalization: false,
  };
}

/**
 * Parse a URN string. Returns a `ParsedUrn` with parser-layer canonicalization
 * (D11 cats 1, 4) applied. Throws `UrnParseError` on any acceptance violation.
 * Slug storage is case-sensitive; only the reserved-word check folds case.
 *
 * The v1 grammar is tried first; a v1-rejected input that is a valid flat
 * grammar-v2 URN (single-colon, pool-rooted, `mem` type word — #697) is
 * delegated to `parseUrnV2` and mapped into the `ParsedUrn` shape. v1-accepted
 * inputs keep their exact v1 result, so no existing behavior changes.
 *
 * A rejected input that is a complete URN (either grammar) followed by
 * `@<instance>` is refused as `federation-not-supported` (#27), never parsed.
 */
export function parseUrn(input: string): ParsedUrn {
  try {
    return parseUrnV1(input);
  } catch (err) {
    if (err instanceof UrnParseError) {
      const v2 = tryParseFlatV2(input);
      if (v2) return v2;
      // Before the fragment check: in `<urn>#data@<instance>` the fragment is
      // part of the URN, and the suffix is what is wrong with it (#27).
      // The text before the `@` is judged without federation detection: one suffix
      // is all the grammar allows.
      const federationErr = federationSuffixFailure(input, parseUrnNoFederation);
      if (federationErr) throw federationErr;
      const fragmentErr = fragmentOnlyFailure(input);
      if (fragmentErr) throw fragmentErr;
    }
    throw err;
  }
}

/** What `parseUrn` accepts, with neither the federation nor the fragment diagnosis around it. */
function parseUrnNoFederation(input: string): ParsedUrn {
  try {
    return parseUrnV1(input);
  } catch (err) {
    const v2 = err instanceof UrnParseError ? tryParseFlatV2(input) : null;
    if (v2) return v2;
    throw err;
  }
}

/**
 * When a rejected input carries a `#<fragment>`, decide whether the fragment is
 * the ONLY thing wrong with it — and if so, say that instead of leaking the v1
 * parser's error (#11).
 *
 * The v1 grammar has no concept of a fragment, so its complaint is always about
 * the `#` CHARACTER (`invalid-charset`) or about a v2 type word it doesn't know
 * (`unknown-type`). Both are true internally and both mislead: they describe a
 * symptom of the surface, not the defect in the URN.
 *
 * The discriminator is whether removing the fragment makes the input parse. If
 * it does, the fragment is the whole problem and `fragment-unsupported` names it
 * exactly. If it doesn't — `hrn:worker:…#data`, `hrn:apprun:…#data`, whose type
 * words have no v1 equivalent at all — then the original error stands, because
 * fixing the fragment alone would NOT make the URN parse and reporting it would
 * send the caller down the wrong path.
 */
function fragmentOnlyFailure(input: string): UrnParseError | null {
  const hashIdx = input.indexOf('#');
  if (hashIdx === -1) return null;
  const core = input.slice(0, hashIdx);
  try {
    // `core` cannot contain a `#`, so this never recurses back into this branch.
    parseUrn(core);
  } catch {
    return null; // the input is broken with or without its fragment
  }
  return new UrnParseError(input, 'fragment-unsupported', `#${input.slice(hashIdx + 1)}`);
}

/** The v1-grammar parser (spec 021). See `parseUrn` for the v2 delegation wrapper. */
function parseUrnV1(input: string): ParsedUrn {
  if (LOC_PREFIX_RE.test(input)) {
    throw new UrnParseError(input, 'loc-segment-rejected');
  }
  const prefixMatch = input.match(PREFIX_RE);
  if (!prefixMatch) {
    throw new UrnParseError(input, 'malformed-grammar');
  }
  const legacySchemeUsed = prefixMatch[1] === LEGACY_SCHEME;
  const type = prefixMatch[2]!;
  if (!URN_TYPE_SET.has(type)) {
    throw new UrnParseError(input, 'unknown-type');
  }
  const path = prefixMatch[3]!;
  if (EMBEDDED_LOC_RE.test(path)) {
    throw new UrnParseError(input, 'loc-segment-rejected');
  }
  if (path.endsWith('::')) {
    throw new UrnParseError(input, 'trailing-double-colon');
  }
  const rawSegments = path.split('::');
  if (rawSegments.some((s) => s.length === 0)) {
    throw new UrnParseError(input, 'empty-segment');
  }

  // Secret (#679): a user owner-root may be written `user:<handle>`; normalize
  // it to canonical `@<handle>` at ROOT position 0 before the shape checks.
  const workSegments = type === 'secret' ? rewriteSecretUserRoot(rawSegments) : rawSegments;

  for (let i = 0; i < workSegments.length; i++) {
    validatePathSegment(input, workSegments[i]!, type, i, workSegments.length);
  }

  const parserRewrites: AliasCategory[] = [];
  if (legacySchemeUsed) parserRewrites.push('legacy-urn-scheme');

  const { segments: cat4Segments, fired: cat4Fired } = stripTypeMarkers(workSegments, type);
  if (cat4Fired) parserRewrites.push('type-marker-optionality');

  rejectInvalidSegmentShapes(input, type, cat4Segments);
  rejectReservedWordsAtIllegalPositions(input, type, cat4Segments);

  const { segments: cat1Segments, fired: cat1Fired } = collapseSelfInstall(
    type as CanonicalUrnType,
    cat4Segments,
  );
  if (cat1Fired) parserRewrites.push('source-install-memory');

  const needsResolverCanonicalization =
    needsCat2(type as CanonicalUrnType, cat1Segments) ||
    needsCat3(type as CanonicalUrnType, cat1Segments);

  const parserCanonical = `${CANONICAL_SCHEME}:${type}:${cat1Segments.join('::')}`;

  return {
    type: type as CanonicalUrnType,
    pathSegments: cat1Segments,
    parserCanonical,
    inputForm: input,
    parserRewrites,
    needsResolverCanonicalization,
  };
}

/** True if `parseUrn(input).parserCanonical === input` with no rewrites. */
export function isParserCanonical(input: string): boolean {
  try {
    const parsed = parseUrn(input);
    return parsed.parserCanonical === input && parsed.parserRewrites.length === 0;
  } catch {
    return false;
  }
}

/** Parse and return the parser-layer canonical form (cats 1, 4). Throws on failure. */
export function toParserCanonical(input: string): string {
  return parseUrn(input).parserCanonical;
}
