// Pins .github/workflows/ci.yml (urn-lib-js#17): the checks that run on every
// pull request and on main. Text-level, like publish-workflow.test.ts: no YAML
// dependency, comments stripped first.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const path = resolve(__dirname, '..', '.github', 'workflows', 'ci.yml');
const raw = existsSync(path) ? readFileSync(path, 'utf8') : '';
const text = raw
  .split('\n')
  .map((l) => l.replace(/(^|\s)#.*$/, '').trimEnd())
  .filter((l) => l.trim() !== '')
  .join('\n');
const lines = text.split('\n');

describe('ci workflow', () => {
  it('exists', () => {
    expect(existsSync(path)).toBe(true);
  });

  it('runs on pull requests and pushes to main, and on nothing else', () => {
    const at = lines.findIndex((l) => l === 'on:');
    expect(at).toBeGreaterThanOrEqual(0);
    const block: string[] = [];
    for (const l of lines.slice(at + 1)) {
      if (!/^\s/.test(l)) break;
      block.push(l);
    }
    expect(block).toEqual(['  pull_request:', '  push:', '    branches:', '      - main']);
  });

  it('runs install, typecheck, test and build, in that order, as their own steps', () => {
    const runs = lines.filter((l) => /^\s+- run: /.test(l)).map((l) => l.replace(/^\s+- run: /, ''));
    expect(runs).toEqual(['npm ci', 'npm run typecheck', 'npm test', 'npm run build']);
  });

  it('reads the repository and nothing more, with no secret', () => {
    expect(text).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(text).not.toMatch(/id-token|write|secrets\./);
  });

  it('pins every action by a 40-hex commit SHA', () => {
    const uses = lines.filter((l) => /\buses:/.test(l));
    expect(uses.length).toBeGreaterThan(0);
    for (const l of uses) expect(l).toMatch(/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });

  it('does not persist the checkout token and has a timeout', () => {
    expect(text).toMatch(/persist-credentials: false/);
    expect(text).toMatch(/timeout-minutes: \d+/);
  });

  it('cancels a superseded run of the same pull request, never a push to main', () => {
    expect(text).toMatch(/group: ci-\$\{\{ github\.event\.pull_request\.number \|\| github\.sha \}\}/);
    expect(text).toMatch(/cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
  });
});
