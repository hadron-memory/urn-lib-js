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

  it('publish runs only the four allowed steps and never checks out the repository', () => {
    const uses = job('publish')
      .filter((l) => /^\s*-?\s*uses:/.test(l))
      .map((l) => l.replace(/^\s*-?\s*uses:\s*/, '').replace(/@.*$/, ''));
    expect(uses).toEqual(['actions/setup-node', 'actions/download-artifact']);
    const runs = job('publish').filter((l) => /^ {6}- name:/.test(l) || /^ {8}run:/.test(l));
    expect(runs.map((l) => l.trim())).toEqual([
      '- name: Install npm 11',
      'run: npm install -g --ignore-scripts npm@11.21.3',
      '- name: Publish',
      'run: |',
    ]);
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
    // A fake npm that behaves like the real one where it matters: a tarball
    // argument without ./ or / is a Git shorthand (exit 128); a publish with no
    // --tag is refused when a HIGHER stable version is already published (npm's
    // criterion is the highest published version, not dist-tags.latest);
    // `view ... versions --json` lists the published versions and fails when
    // the registry is unreachable or the package has none; `view ...
    // dist-tags.latest --json` answers its own, independent `latest` (default:
    // the highest version), so a workflow that read the wrong field is seen.
    // Any other field fails the view, and every view is logged.
    const run = (
      version: string,
      reg: { versions: string[]; latest?: string; unreachable?: boolean; rejectAll?: boolean; transient?: boolean },
    ): { status: number | null; log: string; views: string } => {
      const dir = mkdtempSync(join(tmpdir(), 'publish-step-'));
      mkdirSync(join(dir, 'bin'));
      mkdirSync(join(dir, 'pkg'));
      mkdirSync(join(dir, 'src', 'package'), { recursive: true });
      writeFileSync(join(dir, 'src', 'package', 'package.json'), JSON.stringify({ version }));
      spawnSync('tar', ['-czf', join(dir, 'pkg', 'x.tgz'), '-C', join(dir, 'src'), 'package']);
      const published = JSON.stringify(reg.versions);
      const latest = JSON.stringify(
        reg.latest ?? [...reg.versions].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop() ?? '',
      );
      writeFileSync(
        join(dir, 'bin', 'npm'),
        `#!/usr/bin/env bash
if [ "$1" = view ]; then
  echo "$@" >> "${dir}/view.log"
  ${reg.unreachable || reg.versions.length === 0 ? 'exit 1' : ''}
  case "$3" in
    versions) echo '${published}';;
    dist-tags.latest) echo '${latest}';;
    *) exit 1;;
  esac
  exit 0
fi
echo "$@" >> "${dir}/publish.log"
last="\${@: -1}"
case "$last" in ./*|/*) ;; *) exit 128;; esac
${reg.rejectAll ? 'exit 1' : ''}
${reg.transient ? `if [ ! -e "${dir}/failed-once" ]; then touch "${dir}/failed-once"; exit 1; fi` : ''}
case "$*" in *--tag*) exit 0;; esac
top=$(printf '%s\\n' ${[...reg.versions, version].join(' ')} | sort -V | tail -n1)
[ "$top" = "${version}" ] && exit 0
exit 1
`,
      );
      chmodSync(join(dir, 'bin', 'npm'), 0o755);
      const r = spawnSync('bash', ['-c', stepBody()], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
      });
      const log = existsSync(join(dir, 'publish.log')) ? readFileSync(join(dir, 'publish.log'), 'utf8').trim() : '';
      const views = existsSync(join(dir, 'view.log')) ? readFileSync(join(dir, 'view.log'), 'utf8').trim() : '';
      return { status: r.status, log, views };
    };
    const plain = 'publish --ignore-scripts ./pkg/x.tgz';
    const tagged = 'publish --ignore-scripts --tag older-than-latest ./pkg/x.tgz';

    it('publishes a newer version as latest, once, with a ./ path', () => {
      const r = run('0.0.27', { versions: ['0.0.25', '0.0.26'] });
      expect(r.status).toBe(0);
      expect(r.log).toBe(plain);
    });
    it('publishes the first version as latest', () => {
      const r = run('0.0.1', { versions: [] });
      expect(r.status).toBe(0);
      expect(r.log).toBe(plain);
    });
    it('retries an older version under its own dist-tag after npm refuses it', () => {
      const r = run('0.0.26', { versions: ['0.0.25', '0.0.27'] });
      expect(r.status).toBe(0);
      expect(r.log.split('\n')).toEqual([plain, tagged]);
    });
    it('compares versions numerically, not as text', () => {
      expect(run('0.0.9', { versions: ['0.0.10'] }).log).toContain(tagged);
      expect(run('0.0.10', { versions: ['0.0.9'] }).log).not.toMatch(/--tag/);
    });
    it('uses the highest published version, whatever dist-tag points where', () => {
      // latest could be 0.0.25 with 0.0.27 published under another tag: the
      // criterion is the versions list, so the older 0.0.26 still gets its tag.
      const r = run('0.0.26', { versions: ['0.0.25', '0.0.27'] });
      expect(r.status).toBe(0);
      expect(r.log).toContain(tagged);
    });
    it('reads the published versions, not dist-tags.latest, to decide on the retry', () => {
      // latest says 0.0.25 (below the target) while 0.0.27 is published under
      // another tag. Reading `latest` would see nothing higher and fail the job;
      // reading `versions` retries under the tag.
      const r = run('0.0.26', { versions: ['0.0.25', '0.0.27'], latest: '0.0.25' });
      expect(r.status).toBe(0);
      expect(r.log.split('\n')).toEqual([plain, tagged]);
      expect(r.views).toMatch(/versions/);
      expect(r.views).not.toMatch(/dist-tags/);
    });
    it('does not retry on a high latest alone: only a published higher version counts', () => {
      // A `latest` of 0.0.99 with no such version in the list must not trigger the tagged publish.
      const r = run('0.0.26', { versions: ['0.0.1'], latest: '0.0.99', rejectAll: true });
      expect(r.status).not.toBe(0);
      expect(r.log).toBe(plain);
    });
    it('retries once under the tag after a transient first failure, and succeeds', () => {
      // The first publish fails for a reason that is not the version order; a
      // higher stable version is published and this one is not, so the tagged
      // retry runs and the job exits 0. It is the retry's own success or failure
      // that decides the job.
      const r = run('0.0.26', { versions: ['0.0.25', '0.0.27'], transient: true });
      expect(r.status).toBe(0);
      expect(r.log.split('\n')).toEqual([plain, tagged]);
    });
    it('fails, without retrying, when the refusal is not an older version', () => {
      const r = run('0.0.26', { versions: ['0.0.1'], rejectAll: true });
      expect(r.status).not.toBe(0);
      expect(r.log).toBe(plain);
    });
    it('fails, without retrying, when the version is already published', () => {
      const r = run('0.0.26', { versions: ['0.0.26', '0.0.27'] });
      expect(r.status).not.toBe(0);
      expect(r.log).toBe(plain);
    });
    it('fails loudly when the registry cannot be read after a failed publish', () => {
      const r = run('0.0.26', { versions: ['0.0.27'], unreachable: true });
      expect(r.status).not.toBe(0);
      expect(r.log).not.toMatch(/--tag/);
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
