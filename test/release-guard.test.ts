// The publish workflow's guard (scripts/release-guard.sh, urn-lib-js#54): a
// tag publishes only when it is `v` + the package.json version AND its commit
// is on origin/main. Each case runs the real script in a throwaway repo with a
// real bare "origin", so "on main" can fail for a tag on a non-main commit.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = resolve(__dirname, '..', 'scripts', 'release-guard.sh');

let root: string;
let work: string;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
    },
  }).trim();

const commit = (version: string, message: string): string => {
  writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'x', version }) + '\n');
  git(work, 'add', 'package.json');
  git(work, 'commit', '-q', '-m', message);
  return git(work, 'rev-parse', 'HEAD');
};

// Runs the guard the way the workflow does: a checkout of the tagged commit
// whose origin/main was fetched.
const guard = (tag: string): { status: number | null; out: string } => {
  const clone = join(root, 'ci-' + tag);
  git(root, 'clone', '-q', join(root, 'origin.git'), clone);
  git(clone, 'fetch', '-q', '--tags', 'origin', 'main');
  git(clone, 'checkout', '-q', '--detach', `refs/tags/${tag}`);
  const r = spawnSync('bash', [script, tag], { cwd: clone, encoding: 'utf8' });
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'release-guard-'));
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  work = join(root, 'work');
  mkdirSync(work);
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'remote', 'add', 'origin', join(root, 'origin.git'));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const push = (): void => {
  git(work, 'push', '-q', '--force', 'origin', 'main', '--tags');
};

// Like guard(), but lets a case choose which commit is checked out.
const guardAt = (tag: string, checkout: string, fetchMain = true): { status: number | null; out: string } => {
  const clone = join(root, 'ci-at-' + tag + checkout.slice(0, 7));
  git(root, 'clone', '-q', join(root, 'origin.git'), clone);
  if (fetchMain) git(clone, 'fetch', '-q', '--tags', 'origin', 'main');
  git(clone, 'checkout', '-q', '--detach', checkout);
  const r = spawnSync('bash', [script, tag], { cwd: clone, encoding: 'utf8' });
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
};

describe('release guard', () => {
  it('passes an annotated tag equal to v + version on main', () => {
    commit('1.2.3', 'release');
    git(work, 'tag', '-a', 'v1.2.3', '-m', 'release');
    push();
    expect(guard('v1.2.3').status).toBe(0);
  });

  it('passes a lightweight tag equal to v + version on main', () => {
    commit('1.2.3', 'release');
    git(work, 'tag', 'v1.2.3');
    push();
    expect(guard('v1.2.3').status).toBe(0);
  });

  it('refuses a tag that does not match the package version', () => {
    commit('1.2.3', 'release');
    git(work, 'tag', 'v1.2.4');
    push();
    const r = guard('v1.2.4');
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/does not match/);
  });

  it('refuses a tag on a commit that is not on main', () => {
    commit('1.2.2', 'on main');
    git(work, 'checkout', '-q', '-b', 'side');
    commit('1.2.3', 'side only');
    git(work, 'tag', 'v1.2.3');
    git(work, 'checkout', '-q', 'main');
    git(work, 'push', '-q', 'origin', 'side', 'main');
    git(work, 'push', '-q', 'origin', 'v1.2.3');
    const r = guard('v1.2.3');
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/not on main/);
  });

  it('refuses a tag that is not v + a plain version', () => {
    commit('1.2.3', 'release');
    git(work, 'tag', 'v1.2.3-rc.1');
    push();
    expect(guard('v1.2.3-rc.1').status).not.toBe(0);
  });

  it('passes a tag whose commit is an ancestor of a newer main tip', () => {
    commit('1.2.3', 'release');
    git(work, 'tag', 'v1.2.3');
    commit('1.2.4', 'later work on main');
    push();
    expect(guard('v1.2.3').status).toBe(0);
  });

  it('refuses a version with a leading zero', () => {
    commit('01.2.3', 'release');
    git(work, 'tag', 'v01.2.3');
    push();
    expect(guard('v01.2.3').status).not.toBe(0);
  });

  it('refuses when the checkout is not the tagged commit', () => {
    commit('1.2.3', 'release');
    git(work, 'tag', 'v1.2.3');
    commit('1.2.4', 'later');
    push();
    const r = guardAt('v1.2.3', 'origin/main');
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/not the tagged commit/);
  });

  it('refuses when origin/main was not fetched', () => {
    const sha = commit('1.2.3', 'release');
    git(work, 'tag', 'v1.2.3');
    push();
    const clone = join(root, 'ci-nofetch');
    git(root, 'clone', '-q', '--no-checkout', '--single-branch', '--branch', 'main', join(root, 'origin.git'), clone);
    git(clone, 'fetch', '-q', '--tags', 'origin');
    git(clone, 'update-ref', '-d', 'refs/remotes/origin/main');
    git(clone, 'checkout', '-q', '--detach', sha);
    const r = spawnSync('bash', [script, 'v1.2.3'], { cwd: clone, encoding: 'utf8' });
    expect(r.status).not.toBe(0);
    expect(String(r.stderr)).toMatch(/origin\/main is not fetched/);
  });

  it('refuses with no tag argument', () => {
    const r = spawnSync('bash', [script], { cwd: work, encoding: 'utf8' });
    expect(r.status).not.toBe(0);
  });
});
