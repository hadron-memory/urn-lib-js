// Pins the supply-chain properties of .github/workflows/publish.yml
// (urn-lib-js#54, conditions 2 and 4 of the gate). Text-level on purpose: no
// YAML dependency, and each rule is a line a reviewer can grep for.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const path = resolve(__dirname, '..', '.github', 'workflows', 'publish.yml');
const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
const lines = text.split('\n');

describe('publish workflow', () => {
  it('exists as exactly publish.yml (npm matches the trusted publisher on the name)', () => {
    expect(existsSync(path)).toBe(true);
  });

  it('runs only on a pushed v* tag', () => {
    const on = text.match(/^on:\n((?:[ \t]+.*\n|\n)+)/m)?.[1] ?? '';
    expect(on).toMatch(/push:\s*\n\s*tags:\s*\n\s*- 'v\*'/);
    expect(on).not.toMatch(/pull_request|workflow_dispatch|workflow_run|schedule|branches/);
    expect(text).not.toMatch(/pull_request_target/);
  });

  it('pins every action by a 40-hex commit SHA', () => {
    const uses = lines.filter((l) => /^\s*-?\s*uses:/.test(l));
    expect(uses.length).toBeGreaterThan(0);
    for (const l of uses) expect(l).toMatch(/uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40}(\s+#.*)?$/);
  });

  it('grants only id-token: write and contents: read, at job level', () => {
    expect(text).not.toMatch(/^permissions:/m);
    const block = text.match(/^ {4}permissions:\n((?: {6}.*\n)+)/m)?.[1] ?? '';
    expect(block.trim().split('\n').map((l) => l.trim()).sort()).toEqual([
      'contents: read',
      'id-token: write',
    ]);
  });

  it('references no secret and writes no npm token', () => {
    expect(text).not.toMatch(/secrets\./);
    expect(text).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|_authToken|\.npmrc|registry-url/);
  });

  it('runs the guard, then ci, typecheck and test, then publish, in that order', () => {
    const at = (s: string): number => lines.findIndex((l) => l.includes(s));
    const order = [
      'scripts/release-guard.sh',
      'npm ci',
      'npm run typecheck',
      'npm test',
      'npm publish',
    ].map(at);
    expect(order.every((n) => n >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('fetches full history and origin/main so the on-main check can fail', () => {
    expect(text).toMatch(/fetch-depth:\s*0/);
    expect(text).toMatch(/git fetch .*origin .*main/);
  });
});
