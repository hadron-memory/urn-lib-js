// Federation reservation (urn-lib-js#27, hadron-server#700, cor:urn:010:02).
//
// `@` is reserved as the cross-server delimiter: `<urn>@<instance>` names an
// entity on an off-federation server. Resolving that form is later work, so for
// now a complete URN followed by `@<instance>` is REFUSED with a typed reason
// (`federation-not-supported`): never parsed, never stripped back to the local
// URN, and never reported as the generic charset error it would otherwise hit.

import { UrnParseError } from './errors.js';

/**
 * One DNS label: 1-63 ASCII letters/digits, inner hyphens allowed. An instance
 * is a DOTTED hostname: two or more labels (`other.example`). The spec names no
 * instance grammar beyond `<urn>@<instance>`; a server is addressed by its
 * domain, and requiring the dot keeps an `@` typed inside a final atom
 * (`hrn:secret:acme.com:app:ops:ke@y`) on its existing charset refusal. Anything
 * that is not such a hostname keeps the input's original refusal.
 */
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const INSTANCE_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})+$`);

/**
 * Decide whether a REJECTED input is a complete URN plus an `@<instance>`
 * suffix, judged by `parse` (the same entry point that rejected it). The URN is
 * the text before the LAST `@`, since a v1 URN may itself carry an `@<handle>`
 * owner sigil. Returns the federation refusal, or `null` when the input is
 * broken for another reason (its original error then stands): the suffix is not
 * a hostname, or the text before it is not a URN `parse` accepts.
 *
 * Only ever called on an input `parse` has already refused, so no accepted input
 * changes; `core` is strictly shorter than `input`, so a `parse` that calls back
 * into this check terminates.
 */
/** Whether the text after an `@` is a dotted hostname, the only suffix that names an instance. */
export function isInstance(suffix: string): boolean {
  return INSTANCE_RE.test(suffix);
}

export function federationSuffixFailure(input: string, parse: (core: string) => unknown): UrnParseError | null {
  const at = input.lastIndexOf('@');
  if (at <= 0) return null;
  const instance = input.slice(at + 1);
  if (!INSTANCE_RE.test(instance)) return null;
  try {
    parse(input.slice(0, at));
  } catch (err) {
    // Only a parse refusal means "not a URN"; anything else is a defect, so it propagates.
    if (err instanceof UrnParseError) return null;
    throw err;
  }
  return new UrnParseError(input, 'federation-not-supported', `@${instance}`);
}
