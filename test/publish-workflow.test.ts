// Pins the supply-chain properties of .github/workflows/publish.yml
// (urn-lib-js#54, conditions 2 and 4 of the gate). Text-level on purpose: no
// YAML dependency. Comments are stripped first, so a commented-out command or
// a rule that only appears in a comment cannot satisfy a check.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

  it('publish needs verify, installs npm with scripts off, and runs in a named environment', () => {
    const publish = job('publish').join('\n');
    expect(publish).toMatch(/needs: verify/);
    expect(publish).toMatch(/npm install -g --ignore-scripts npm@\d+\.\d+\.\d+/);
    expect(publish).toMatch(/environment: npm-publish/);
  });

  it('nothing anywhere can skip or tolerate a failed step', () => {
    expect(text).not.toMatch(/\bif:/);
    expect(text).not.toMatch(/continue-on-error/);
  });

  describe('the publish step handles out-of-order tags', () => {
    const stepBody = (): string => {
      const at = lines.findIndex((l) => l.includes('- name: Publish'));
      expect(at).toBeGreaterThan(0);
      const out: string[] = [];
      for (const l of lines.slice(at + 2)) {
        if (!/^ {10}/.test(l)) break;
        out.push(l.slice(10));
      }
      return out.join('\n');
    };
    const run = (version: string, latest: string | null): string => {
      const dir = mkdtempSync(join(tmpdir(), 'publish-step-'));
      mkdirSync(join(dir, 'bin'));
      mkdirSync(join(dir, 'pkg'));
      mkdirSync(join(dir, 'src', 'package'), { recursive: true });
      writeFileSync(join(dir, 'src', 'package', 'package.json'), JSON.stringify({ version }));
      spawnSync('tar', ['-czf', join(dir, 'pkg', 'x.tgz'), '-C', join(dir, 'src'), 'package']);
      writeFileSync(
        join(dir, 'bin', 'npm'),
        `#!/usr/bin/env bash
if [ "$1" = view ]; then ${latest === null ? 'exit 1' : `echo ${latest}`}; exit 0; fi
echo "$@" >> "${dir}/publish.log"
`,
      );
      chmodSync(join(dir, 'bin', 'npm'), 0o755);
      const r = spawnSync('bash', ['-c', stepBody()], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
      });
      expect(r.status).toBe(0);
      return readFileSync(join(dir, 'publish.log'), 'utf8').trim();
    };

    it('publishes a newer version as latest', () => {
      expect(run('0.0.27', '0.0.26')).toBe('publish --ignore-scripts pkg/x.tgz');
    });
    it('publishes the first version as latest', () => {
      expect(run('0.0.1', null)).toBe('publish --ignore-scripts pkg/x.tgz');
    });
    it('gives an older version its own dist-tag instead of failing', () => {
      expect(run('0.0.26', '0.0.27')).toBe('publish --ignore-scripts --tag older-than-latest pkg/x.tgz');
    });
    it('compares versions numerically, not as text', () => {
      expect(run('0.0.9', '0.0.10')).toMatch(/--tag older-than-latest/);
      expect(run('0.0.10', '0.0.9')).not.toMatch(/--tag/);
    });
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
