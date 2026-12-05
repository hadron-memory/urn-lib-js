// Grammar v2 — the FLAT, pool-rooted forms (hadron-server#694, decision
// D-2026-07-15-001). ADDITIVE and coexisting with the v1 surface: v1 parse/
// compose stay for the transition, and hadron-server keeps EMITTING v1 until
// the online migration (#697) flips it. This module gives strict v2 parse/
// compose so v2 can be built and tested now.
//
// v2 shape:   hrn:<type>:<root>[:<segment>...][#<fragment>]   (single colon)
//   root     = ONE atom — the owner principal (org domain OR user handle) from
//              the unified per-server pool. No `@` sigil, no `user:`/`org:`
//              marker (the pool makes the root unambiguous by itself).
//   segments = the remaining flat atoms (container slug(s) + name/loc), per type.
//   fragment = an optional `#<word>` suffix; v2 demotes node-data from a
//              standalone type to a `#data` fragment of its parent (#696).
//
// Per-entity arity/container semantics (#696, decision D-2026-07-15-006):
//   secret   hrn:secret:<root>:<name>                 — org/user root + 1 name atom.
//   apprun   hrn:apprun:<root>:<app>:<run-id>         — fixed 2 segments.
//   worker   hrn:worker:<root>:<app>:<worker-slug>    — fixed 2 segments. The leaf
//            is the Worker's DERIVED slug column, never its display name (which
//            carries no charset constraint) — see cor:agt:020:02.
//   noderev  hrn:noderev:<root>:<mem>:<loc...>:<rev>  — END-ANCHORED: last atom is
//            the revision id, the first post-root atom is the memory, everything
//            between is the (variable-length, opaque) node loc.
//   node/edge  hrn:<type>:<root>:<mem>:<loc...>       — the loc is an OPAQUE
//            terminal (never re-split into source:target for an edge).
//   node-data  <node-or-apprun-urn>#data              — `#data` fragment.
//
// Out of scope here (own issues): legacy chain->flat normalization + the stored
// alias map (#697), and the unified-pool enforcement in the data model (#692).

import { UrnParseError } from './errors.js';
import { CANONICAL_SCHEME } from './scheme.js';
import { validateAtomShape } from './slug.js';
import { federationSuffixFailure } from './federation.js';

/**
 * The v2 type registry (SEEDED here; finalized in the spec rewrite, #698).
 * Note the renames vs v1 (`memory` → `mem`) and the additions (`apprun`,
 * `noderev`, `appkey`, …). `data` is demoted to a `#fragment` and is NOT a type.
 */
export const V2_URN_TYPES = [
  'org', 'user', 'mem', 'agent', 'app', 'node', 'edge', 'asset', 'secret',
  'apprun', 'worker', 'ticker', 'agenttask', 'appevent', 'grant', 'eventcode', 'noderev', 'appkey', 'aiconf', 'tool', 'server', 'userapikey',
  'agentschedule', 'agentwebhook', 'license', 'subscription', 'usage',
  'reference', 'session', 'platform',
] as const;

export type V2UrnType = (typeof V2_URN_TYPES)[number];

const V2_TYPE_SET: ReadonlySet<string> = new Set<string>(V2_URN_TYPES);

/**
 * Fragment words valid on a v2 URN. v1 carried `data` as a standalone URN type;
 * v2 demotes it to a `#data` fragment hanging off its parent node/apprun (#696).
 */
export const V2_FRAGMENTS: ReadonlySet<string> = new Set<string>(['data']);

/** The types a `#data` fragment may hang off (its parent). */
export const FRAGMENT_PARENT_TYPES: ReadonlySet<string> = new Set<string>(['node', 'apprun']);

export interface ParsedUrnV2 {
  /** Always canonical `hrn` after parse (a legacy `urn:` scheme is normalized). */
  scheme: 'hrn';
  type: string;
  /** The owner root atom (org domain or user handle). */
  root: string;
  /** The flat atoms after the root (container slug(s) + name/loc), in order. */
  segments: string[];
  /** Present only when the URN carried a `#<fragment>` suffix (v2 `#data`). */
  fragment?: string;
}

const V2_PREFIX_RE = /^(hrn|urn):([a-z][a-z0-9-]*):(.+)$/;

/**
 * Per-type flat-segment arity check (#696). `segments` is everything AFTER the
 * root atom. Only the #696 fixed-shape types constrain arity; node/edge/mem/…
 * keep the leaf-unbounded generic form (their loc is an opaque terminal of one
 * or more atoms). Throws `UrnParseError('invalid-segment-shape')` on a mismatch.
 */
function validateV2Arity(input: string, type: string, segments: string[], root: string): void {
  switch (type) {
    case 'secret': // flat `<root>:<name>` or the App shape `<root>:app:<app-slug>:<name>` (urn-lib-js#40).
      validateSecretArity(input, root, segments);
      break;
    case 'apprun': // hrn:apprun:<root>:<app>:<run-id>
    case 'worker': // hrn:worker:<root>:<app>:<worker-slug>
    case 'ticker': // hrn:ticker:<root>:<app>:<ticker-slug>
    case 'agenttask': // hrn:agenttask:<root>:<app>:<handle>
    case 'appevent': // hrn:appevent:<root>:<app>:<event-id>
    case 'grant': // hrn:grant:<root>:<app>:<grant-id>
    case 'appkey': // hrn:appkey:<root>:<app>:<key-id>
    case 'eventcode': // hrn:eventcode:<root>:<agent-slug>:<code>
      if (segments.length !== 2) throw new UrnParseError(input, 'invalid-segment-shape');
      break;
    case 'noderev': // hrn:noderev:<root>:<mem>:<loc...>:<rev> — mem + >=1 loc atom + rev.
      if (segments.length < 3) throw new UrnParseError(input, 'invalid-segment-shape');
      break;
    case 'node': // hrn:node:<root>:<mem>:<loc...> — a memory + at least one loc atom.
    case 'edge': // hrn:edge:<root>:<mem>:<loc...> — the loc is an opaque terminal.
      if (segments.length < 2) throw new UrnParseError(input, 'invalid-segment-shape');
      break;
    case 'aiconf': // hrn:aiconf:<root>:<owner-kind>[:<owner-slug>]:<name> — the kind word decides (below).
      validateAiConfArity(input, root, segments);
      break;
    default:
      break;
  }
}

/** Reserved roots (cor:urn:010:01 R3): no principal owns them; they name platform-level things. */
const RESERVED_ROOTS: ReadonlySet<string> = new Set<string>(['server', 'platform']);

/**
 * `secret` arity (urn-lib-js#40, cor:urn:010:01 r81). Arity decides the shape: ONE part after the root is the flat
 * org/user secret (`hrn:secret:acme.com:app` is a flat secret that happens to be named `app`); exactly THREE parts
 * whose first is the literal lowercase `app` is the App shape `<root>:app:<app-slug>:<name>`. Everything else is
 * refused: two parts, four or more, and any other marker (`APP`, `memory`, `org`, `agent`, `user`). The App shape
 * never takes a reserved root (`server`, `platform`, case-insensitive: an owner kind never sits under one). The slug
 * and name are checked by the atom charset only; reserved words are a registration rule, and the server's narrower
 * secret-name pattern stays server-side.
 */
function validateSecretArity(input: string, root: string, segments: string[]): void {
  const bad = () => new UrnParseError(input, 'invalid-segment-shape');
  if (segments.length === 1) return;
  if (segments.length !== 3 || segments[0] !== 'app') throw bad();
  if (RESERVED_ROOTS.has(root.toLowerCase())) throw bad();
}

/**
 * `aiconf` arity (urn-lib-js#29, cor:urn:010:01 r59 V60-V63). Under a reserved
 * root the config is server/platform-level: exactly ONE part, the name, and no
 * owner kind (`hrn:aiconf:server:default`). Under an ordinary root the owner
 * kind (an exact, lowercase match on the first segment) fixes the arity: `org`
 * takes `org:<name>`, `app` and `agent` take `<kind>:<owner-slug>:<name>`. Any
 * other first segment is refused, `server` included: a HadronServer owner has
 * no URN form. Whether the kind matches the config's real owner is resolution
 * (hadron-server#3857), not shape.
 */
function validateAiConfArity(input: string, root: string, segments: string[]): void {
  const bad = () => new UrnParseError(input, 'invalid-segment-shape');
  // R3: server/platform are matched case-insensitively (atoms allow uppercase),
  // while the owner-kind words below stay an exact lowercase match.
  if (RESERVED_ROOTS.has(root.toLowerCase())) {
    if (segments.length !== 1) throw bad();
    return;
  }
  switch (segments[0]) {
    case 'org':
      if (segments.length !== 2) throw bad();
      return;
    case 'app':
    case 'agent':
      if (segments.length !== 3) throw bad();
      return;
    default:
      throw bad();
  }
}

/**
 * Parse a STRICT grammar-v2 flat URN. Rejects the v1 constructs — the `::`
 * hierarchy separator and the `@`/`user:` root sigil — which continue to go
 * through the v1 `parseUrn` during the transition. Enforces the #696 per-entity
 * arity and the `#data` fragment rules. A complete v2 URN followed by
 * `@<instance>` is refused as `federation-not-supported` (#27). Throws `UrnParseError`.
 */
export function parseUrnV2(input: string): ParsedUrnV2 {
  try {
    return parseUrnV2Strict(input);
  } catch (err) {
    // A complete flat-v2 URN followed by `@<instance>` gets the typed federation
    // refusal instead of the charset error its `@` would raise (#27).
    if (err instanceof UrnParseError) {
      const federationErr = federationSuffixFailure(input, parseUrnV2Strict);
      if (federationErr) throw federationErr;
    }
    throw err;
  }
}

/** The strict v2 grammar itself; `parseUrnV2` adds the federation refusal around it. */
function parseUrnV2Strict(input: string): ParsedUrnV2 {
  // Split off an optional trailing `#<fragment>` first (v2 node-data, #696).
  let fragment: string | undefined;
  let core = input;
  const hashIdx = input.indexOf('#');
  if (hashIdx !== -1) {
    fragment = input.slice(hashIdx + 1);
    core = input.slice(0, hashIdx);
    if (!V2_FRAGMENTS.has(fragment)) throw new UrnParseError(input, 'invalid-segment-shape', `#${fragment}`);
  }
  const m = core.match(V2_PREFIX_RE);
  if (!m) throw new UrnParseError(input, 'malformed-grammar');
  const type = m[2]!;
  const rest = m[3]!;
  if (!V2_TYPE_SET.has(type)) throw new UrnParseError(input, 'unknown-type');
  // v2 is single-colon; a `::` means a v1 hierarchy form.
  if (rest.includes('::')) throw new UrnParseError(input, 'malformed-grammar');
  const atoms = rest.split(':');
  // Every atom must be charset-valid — this also rejects the `@` sigil (not in
  // the atom charset) and any empty atom (leading/trailing/doubled colon).
  for (const atom of atoms) validateAtomShape(input, atom);
  const [root, ...segments] = atoms;
  validateV2Arity(input, type, segments, root!);
  // A fragment may only hang off its parent type (node / apprun).
  if (fragment !== undefined && !FRAGMENT_PARENT_TYPES.has(type)) {
    throw new UrnParseError(input, 'invalid-segment-shape', `#${fragment}`);
  }
  const parsed: ParsedUrnV2 = { scheme: 'hrn', type, root: root!, segments };
  if (fragment !== undefined) parsed.fragment = fragment;
  return parsed;
}

/**
 * Compose a canonical grammar-v2 flat URN from a type, root, and flat segments.
 * Validates the type against the v2 registry, every atom's charset, and the
 * #696 per-type arity. A multi-atom loc must be passed as its individual atoms.
 */
export function composeUrnV2(type: string, root: string, ...segments: string[]): string {
  if (!V2_TYPE_SET.has(type)) throw new UrnParseError(type, 'unknown-type', type);
  validateAtomShape(root, root);
  for (const s of segments) validateAtomShape(s, s);
  const urn = `${CANONICAL_SCHEME}:${type}:${[root, ...segments].join(':')}`;
  // Validate arity against the FULL composed URN so a thrown error's `input`
  // reflects what the caller asked for (not a truncated prefix).
  validateV2Arity(urn, type, segments, root);
  return urn;
}

/** True when `input` is already a canonical grammar-v2 flat URN (round-trips). */
export function isFlatV2(input: string): boolean {
  try {
    const p = parseUrnV2(input);
    const frag = p.fragment !== undefined ? `#${p.fragment}` : '';
    return `${CANONICAL_SCHEME}:${p.type}:${[p.root, ...p.segments].join(':')}${frag}` === input;
  } catch {
    return false;
  }
}

// ─── Per-entity typed helpers (#696) ────────────────────────────────────────
// Thin, self-documenting wrappers so consumers (hadron-server) never hand-build
// these strings and never re-implement the end-anchored noderev split.

/** Compose `hrn:secret:<root>:<name>` (org/user root + a single name atom). */
export function composeSecretUrnV2(root: string, name: string): string {
  return composeUrnV2('secret', root, name);
}

/**
 * Compose the App secret URN `hrn:secret:<root>:app:<app-slug>:<name>` (urn-lib-js#40). Emits the lowercase `app`
 * marker and refuses whatever `parseUrnV2` refuses (a reserved root, a malformed slug or name).
 */
export function composeAppSecretUrnV2(root: string, appSlug: string, name: string): string {
  return composeUrnV2('secret', root, 'app', appSlug, name);
}

/**
 * The typed owner of a v2 secret URN (cor:api:240:01: consumers never re-derive the arity rule). `ownerKind: 'root'`
 * is the flat org/user secret; `'app'` is the App secret. Same `scheme`/`type`/`root` fields as `ParsedNodeRevUrnV2`.
 */
export type ParsedSecretUrnV2 =
  | { scheme: 'hrn'; type: 'secret'; ownerKind: 'root'; root: string; name: string }
  | { scheme: 'hrn'; type: 'secret'; ownerKind: 'app'; root: string; appSlug: string; name: string };

/**
 * Parse a v2 `secret` URN and say whose it is: `root` (org or user root, flat `<root>:<name>`) or `app`
 * (`<root>:app:<app-slug>:<name>`). Throws `UrnParseError` for anything `parseUrnV2` refuses, and with reason
 * `wrong-type` for a well-formed URN of another type.
 */
export function parseSecretUrnV2(input: string): ParsedSecretUrnV2 {
  const p = parseUrnV2(input);
  // No fragment check: parseUrnV2 already refuses a fragment on a secret.
  if (p.type !== 'secret') throw new UrnParseError(input, 'wrong-type');
  if (p.segments.length === 1) return { scheme: 'hrn', type: 'secret', ownerKind: 'root', root: p.root, name: p.segments[0]! };
  return { scheme: 'hrn', type: 'secret', ownerKind: 'app', root: p.root, appSlug: p.segments[1]!, name: p.segments[2]! };
}

/** Compose `hrn:apprun:<root>:<app>:<run-id>`. */
export function composeAppRunUrnV2(root: string, app: string, runId: string): string {
  return composeUrnV2('apprun', root, app, runId);
}

/**
 * Compose `hrn:worker:<root>:<app>:<worker-slug>` — a Worker, the named casting
 * of an Agent into an App (`cor:dmo:050:11`). The leaf atom is the Worker's
 * stored `slug` column, DERIVED from its name at cast time and iterated to
 * uniqueness; it is never the display name, which carries no charset constraint
 * and may collide after slugification (`cor:agt:020:02`).
 */
export function composeWorkerUrnV2(root: string, app: string, workerSlug: string): string {
  return composeUrnV2('worker', root, app, workerSlug);
}

/** Compose `hrn:ticker:<root>:<app>:<ticker-slug>` using the permanent derived slug. */
export function composeTickerUrnV2(root: string, app: string, tickerSlug: string): string {
  return composeUrnV2('ticker', root, app, tickerSlug);
}

/**
 * Compose `hrn:agenttask:<root>:<app>:<handle>` using the task's handle `AT<n>(.<n>)*` (ruling 0065), EMITTED ENTIRELY
 * IN LOWER CASE (ruling 0278): `AT3.405` composes as `...:at3.405`, and so does `at3.405`. Parse stays case-insensitive
 * about what it is given but keeps the leaf verbatim, so the lower-case form is this composer's emission, not a parse
 * normalization (the shared corpus pins both).
 *
 * The fold is ASCII-only (`A-Z`) on purpose: a Unicode `toLowerCase()` folds U+212A (KELVIN SIGN) to ASCII `k` and
 * U+0130 to `i` plus a combining dot, so a handle that the atom charset refuses would be silently rewritten into one it
 * accepts, and urn-lib-go (whose lower-casing differs) would disagree. A non-ASCII handle is left as typed and refused
 * as `invalid-charset`, exactly as before the ruling, in both libraries.
 */
export function composeAgentTaskUrnV2(root: string, app: string, handle: string): string {
  // A non-string (outside the contract) is passed through untouched, so its behavior is exactly what it was before the ruling.
  return composeUrnV2('agenttask', root, app, typeof handle === 'string' ? handle.replace(/[A-Z]/g, (c) => c.toLowerCase()) : handle);
}

/** Compose `hrn:appevent:<root>:<app>:<event-id>` using the event's id (cor:urn:010:01, App event). */
export function composeAppEventUrnV2(root: string, app: string, eventId: string): string {
  return composeUrnV2('appevent', root, app, eventId);
}

/** Compose `hrn:grant:<root>:<app>:<grant-id>` using the grant's id (cor:urn:010:01 Grant row, ruling 0255 item 9). */
export function composeGrantUrnV2(root: string, app: string, grantId: string): string {
  return composeUrnV2('grant', root, app, grantId);
}

/**
 * Compose `hrn:appkey:<root>:<app>:<key-id>` using the App key's id (cor:urn:010:01 App key row,
 * Decided Holger 2026-11-26, answer A on hadron-server#4528). The leaf is the key's ID, never its
 * label (free text, renameable) and never its preview or hash (derived from the secret); the URN is
 * computed, not stored. The id is one ordinary atom — the server's Prisma default is a cuid and its
 * client extension mints its own ids, so more than one shape exists and NO id format is matched
 * here (the atom rule only, case preserved).
 */
export function composeAppKeyUrnV2(root: string, app: string, keyId: string): string {
  return composeUrnV2('appkey', root, app, keyId);
}

/** Compose `hrn:eventcode:<root>:<agent-slug>:<code>`, keyed on the Team Agent (cor:urn:010:01). */
export function composeEventCodeUrnV2(root: string, agentSlug: string, code: string): string {
  return composeUrnV2('eventcode', root, agentSlug, code);
}

/**
 * Compose `hrn:noderev:<root>:<mem>:<loc...>:<rev>`. `loc` may be a multi-atom
 * node loc (colon-joined, e.g. `tasks:run-bg-code-gen`); it is split into its
 * atoms so the terminal `rev` stays end-anchored.
 */
export function composeNodeRevUrnV2(root: string, mem: string, loc: string, rev: string): string {
  const locAtoms = loc.split(':');
  return composeUrnV2('noderev', root, mem, ...locAtoms, rev);
}

/**
 * Append the `#data` fragment to a v2 node or apprun URN (#696 node-data). The
 * parent must be a valid v2 node/apprun URN with no existing fragment.
 */
export function composeDataFragmentV2(parentUrn: string): string {
  const p = parseUrnV2(parentUrn);
  if (!FRAGMENT_PARENT_TYPES.has(p.type) || p.fragment !== undefined) {
    throw new UrnParseError(parentUrn, 'invalid-segment-shape', parentUrn);
  }
  // Recompose from the parsed pieces so the result is always canonical `hrn:` —
  // a legacy `urn:`-scheme parent must not leak its scheme into the emission
  // (every compose path emits canonical, and isFlatV2 must accept the result).
  return `${CANONICAL_SCHEME}:${p.type}:${[p.root, ...p.segments].join(':')}#data`;
}

export interface ParsedNodeRevUrnV2 {
  scheme: 'hrn';
  type: 'noderev';
  root: string;
  /** The memory slug (first atom after root). */
  memory: string;
  /** The opaque, colon-joined node loc (the atoms between memory and rev). */
  loc: string;
  /** The terminal revision-id atom (last atom). */
  rev: string;
}

/**
 * Parse and END-ANCHORED-decompose a `hrn:noderev:…` URN (#696). The LAST atom
 * is the revision id; the FIRST post-root atom is the memory slug; everything
 * between is the variable-length, opaque node loc. Throws `UrnParseError` for a
 * non-noderev or malformed input.
 */
export function parseNodeRevUrnV2(input: string): ParsedNodeRevUrnV2 {
  const p = parseUrnV2(input);
  if (p.type !== 'noderev') throw new UrnParseError(input, 'invalid-segment-shape');
  const memory = p.segments[0]!;
  const rev = p.segments[p.segments.length - 1]!;
  const loc = p.segments.slice(1, -1).join(':');
  return { scheme: 'hrn', type: 'noderev', root: p.root, memory, loc, rev };
}
