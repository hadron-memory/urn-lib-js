#!/usr/bin/env bash
# Release guard for the publish workflow (urn-lib-js#54).
#
# Usage: scripts/release-guard.sh <tag>
#
# Run in a checkout of the tagged commit whose origin/main has been fetched
# (the workflow does `git fetch origin main` after a full-history checkout).
# Refuses, with a non-zero exit and a reason on stderr, unless:
#   1. the tag is exactly "v" + a plain X.Y.Z version (no leading zeros),
#   2. the tag equals "v" + the version in package.json at that commit, and
#   3. the tagged commit is an ancestor of origin/main.
# An annotated and a lightweight tag are treated alike: the tag is resolved to
# its commit before any check.
set -euo pipefail

tag="${1:-}"
if [[ -z "$tag" ]]; then
  echo "release-guard: no tag given" >&2
  exit 2
fi

if [[ ! "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo "release-guard: tag '$tag' is not v + a plain X.Y.Z version" >&2
  exit 1
fi

commit="$(git rev-parse --verify --quiet "refs/tags/${tag}^{commit}")" || {
  echo "release-guard: tag '$tag' does not resolve to a commit" >&2
  exit 1
}

if [[ "$(git rev-parse HEAD)" != "$commit" ]]; then
  echo "release-guard: the checkout is not the tagged commit ($commit)" >&2
  exit 1
fi

version="$(node -p "JSON.parse(require('fs').readFileSync('package.json','utf8')).version")"
if [[ "$tag" != "v${version}" ]]; then
  echo "release-guard: tag '$tag' does not match package.json version '${version}' (expected v${version})" >&2
  exit 1
fi

if ! git rev-parse --verify --quiet refs/remotes/origin/main >/dev/null; then
  echo "release-guard: origin/main is not fetched; cannot prove the tag is on main" >&2
  exit 1
fi
# Exit 0 = ancestor, 1 = not an ancestor, anything else = git itself failed:
# the operator needs to fix the checkout, not pick another commit.
rc=0
git merge-base --is-ancestor "$commit" refs/remotes/origin/main || rc=$?
if [[ "$rc" -eq 1 ]]; then
  echo "release-guard: commit $commit (tag '$tag') is not on main" >&2
  exit 1
elif [[ "$rc" -ne 0 ]]; then
  echo "release-guard: git could not check ancestry against origin/main (exit $rc); fix the checkout" >&2
  exit 3
fi

echo "release-guard: ok, $tag = v${version} at $commit, on main"
