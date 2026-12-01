// Pins the supply-chain properties of .github/workflows/publish.yml
// (urn-lib-js#54, conditions 2 and 4 of the gate). Text-level on purpose: no
// YAML dependency. Comments are stripped first, so a commented-out command or
// a rule that only appears in a comment cannot satisfy a check.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const path = resolve(__dirname, '..', '.github', 'workflows', 'publish.yml');
const raw = existsSync(path) ? readFileSync(path, 'utf8') : '';
const text = raw
  .split('\n')
  .map((l) => l.replace(/(^|\s)#.*$/, '').trimEnd())
  .filter((l) => l.trim() !== '')
  .join('\n');
const lines = text.split('\n');

// The lines of one top-level job, keyed by its name.
const job = (name: string): string[] => {
  const start = lines.findIndex((l) => l === `  ${name}:`);
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^ {2}\S/.test(l) || /^\S/.test(l));
  return end < 0 ? rest : rest.slice(0, end);
};
const permissionsOf = (body: string[]): string[] => {
  const at = body.findIndex((l) => l === '    permissions:');
  if (at < 0) return [];
  const out: string[] = [];
  for (const l of body.slice(at + 1)) {
    if (!/^ {6}\S/.test(l)) break;
    out.push(l.trim());
  }
  return out.sort();
};

describe('publish workflow', () => {
  it('exists as exactly publish.yml (npm matches the trusted publisher on the name)', () => {
    expect(existsSync(path)).toBe(true);
  });

  it('has exactly the on: push tags v* trigger and nothing else', () => {
    const at = lines.findIndex((l) => l === 'on:');
    expect(at).toBeGreaterThanOrEqual(0);
    const block: string[] = [];
    for (const l of lines.slice(at + 1)) {
      if (!/^\s/.test(l)) break;
      block.push(l);
    }
    expect(block).toEqual(['  push:', '    tags:', "      - 'v*'"]);
    expect(text).not.toMatch(/pull_request_target/);
  });

  it('pins every action by a 40-hex commit SHA', () => {
    const uses = lines.filter((l) => /^\s*-?\s*uses:/.test(l));
    expect(uses.length).toBeGreaterThan(0);
    for (const l of uses) expect(l).toMatch(/uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
  });

  it('has no workflow-level permissions; each job declares its own', () => {
    expect(lines.some((l) => l === 'permissions:')).toBe(false);
    expect(permissionsOf(job('verify'))).toEqual(['contents: read']);
    expect(permissionsOf(job('publish'))).toEqual(['contents: read', 'id-token: write']);
  });

  it('keeps the OIDC permission out of the job that runs install scripts and tests', () => {
    const verify = job('verify').join('\n');
    expect(verify).toMatch(/npm ci/);
    expect(verify).toMatch(/npm test/);
    expect(verify).not.toMatch(/id-token/);
    const publish = job('publish').join('\n');
    expect(publish).not.toMatch(/npm ci|npm test|npm run |npm install(?! -g)/);
  });

  it('references no secret and writes no npm token', () => {
    expect(text).not.toMatch(/secrets\./);
    expect(text).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|_authToken|\.npmrc|registry-url/);
  });

  it('verify runs the guard, then ci, typecheck, test, pack, each as a step in that order', () => {
    const steps = job('verify')
      .filter((l) => /^\s+(- )?run:/.test(l))
      .map((l) => l.replace(/^\s+(- )?run:\s*/, ''));
    const want = [
      /^git fetch --no-tags origin \+refs\/heads\/main:refs\/remotes\/origin\/main$/,
      /^bash scripts\/release-guard\.sh "\$TAG"$/,
      /^npm ci$/,
      /^npm run typecheck$/,
      /^npm test$/,
      /^mkdir -p "\$RUNNER_TEMP\/pkg" && npm pack --pack-destination "\$RUNNER_TEMP\/pkg"$/,
    ];
    expect(steps.length).toBe(want.length);
    want.forEach((re, i) => expect(steps[i]).toMatch(re));
  });

  it('publish needs verify and publishes the packed tarball with scripts off', () => {
    const publish = job('publish').join('\n');
    expect(publish).toMatch(/needs: verify/);
    expect(publish).toMatch(/npm publish --ignore-scripts \S*\.tgz/);
    expect(publish).not.toMatch(/\bif:/);
    expect(publish).not.toMatch(/continue-on-error/);
  });

  it('verifies the tag against fetched history of origin/main, not the checkout alone', () => {
    expect(job('verify').join('\n')).toMatch(/fetch-depth:\s*0/);
  });

  it('gives each tag its own concurrency group so a queued release is never dropped', () => {
    expect(text).toMatch(/group: publish-\$\{\{ github\.ref_name \}\}/);
    expect(text).toMatch(/cancel-in-progress: false/);
    expect(text).not.toMatch(/group: publish$/m);
  });
});
