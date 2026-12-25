import { describe, expect, it } from 'vitest';
// @ts-ignore: @types/node is not installed (Workers types only); vitest runs these tests in Node.
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
// @ts-ignore: see above.
import { spawnSync } from 'node:child_process';
// @ts-ignore: see above.
import { tmpdir } from 'node:os';
import pkg from '../package.json';
import { versionInfo, type Env } from '../src/index';
import { VERSION } from '../src/version';

/* surface.snapshot.json is the public tool surface of a deploy with the committed wrangler.toml. After a deliberate
 * change: bump package.json and src/version.ts, add the version to CHANGELOG.md, then npm run surface:update.
 * scripts/check-surface.mjs compares the file with the one of the base commit. */

/**
 * The [vars] of wrangler.toml. Only `NAME = "value"` lines in one plain [vars] table are understood; every other way
 * to write vars throws, so that a variable can never be overlooked here.
 */
function committedVars(toml: string): Record<string, string> {
  const vars: Record<string, string> = {};
  let inVars = false;
  let tables = 0;
  for (const line of toml.split(/\r?\n/).map((l) => l.trim())) {
    if (line === '' || line.startsWith('#')) continue;
    if (line === '[vars]') {
      inVars = true;
      if (++tables > 1) throw new Error('two [vars] tables');
      continue;
    }
    if (line.startsWith('[')) inVars = false;
    if (!inVars) {
      if (/\bvars\b/.test(line)) throw new Error(`vars in a form this test does not read: ${line}`);
      continue;
    }
    const m = /^([A-Za-z0-9_]+)\s*=\s*"([^"\\]*)"\s*(?:#.*)?$/.exec(line);
    if (!m) throw new Error(`a line of [vars] that this test does not read: ${line}`);
    vars[m[1]!] = m[2]!;
  }
  return vars;
}

describe('public tool surface', () => {
  it('is the committed snapshot', async () => {
    const { version, tools } = await versionInfo(committedVars(readFileSync('wrangler.toml', 'utf8')) as Env);
    // In CI vitest never writes a snapshot: a missing or different file fails.
    await expect(`${JSON.stringify({ version, tools }, null, 2)}\n`).toMatchFileSnapshot('../surface.snapshot.json');
  });

  it('the snapshot, package.json, src/version.ts and CHANGELOG.md name one version', () => {
    expect(JSON.parse(readFileSync('surface.snapshot.json', 'utf8')).version).toBe(pkg.version);
    expect(VERSION).toBe(pkg.version);
    expect(readFileSync('CHANGELOG.md', 'utf8').split('\n').some((l: string) => l.startsWith(`## [${pkg.version}]`))).toBe(true);
  });

  it('reads the vars of wrangler.toml, or refuses', () => {
    expect(committedVars('name = "x"\n[vars]\n# note\nA = "true"\nB = "10" # note\n[assets]\ndirectory = "y"\n')).toEqual({ A: 'true', B: '10' });
    expect(committedVars('name = "x"\n')).toEqual({});
    for (const toml of ['vars = { A = "1" }', 'vars.A = "1"', '[env.production.vars]\nA = "1"', '[ vars ]\nA = "1"', '[vars] # note\nA = "1"', '[vars]\nA = true', "[vars]\nA = '1'", '[vars]\nA = """\n1"""', '[vars]\nA = "1"\n[vars]\nB = "1"', '["vars"]\nA = "1"']) {
      expect(() => committedVars(toml), toml).toThrow();
    }
  });
});

describe('scripts/check-surface.mjs', () => {
  // @ts-ignore: process is a Node global.
  const script = `${process.cwd()}/scripts/check-surface.mjs`;
  const A = { version: '1.0.0', tools: [{ name: 'a' }] };
  const LOG = '# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-01-01\n';
  const LOG2 = LOG.replace('## [1.0.0]', '## [1.1.0] - 2026-01-02\n\n## [1.0.0]');

  /** The exit code for a base commit and the files that follow it. A null snapshot is no file. */
  function check(before: { snapshot: object | null; log: string }, after: { snapshot: object; log: string }, args: string[] = ['HEAD']): number {
    const cwd = mkdtempSync(`${tmpdir()}/surface-`);
    try {
      const git = (...a: string[]) => {
        const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd });
        if (r.status !== 0) throw new Error(String(r.stderr));
      };
      const write = (s: { snapshot: object | null; log: string }) => {
        if (s.snapshot) writeFileSync(`${cwd}/surface.snapshot.json`, JSON.stringify(s.snapshot));
        writeFileSync(`${cwd}/CHANGELOG.md`, s.log);
      };
      git('init', '-q');
      write(before);
      git('add', '.');
      git('commit', '-q', '-m', 'base');
      write(after);
      // @ts-ignore: process is a Node global.
      return spawnSync(process.execPath, [script, ...args], { cwd }).status;
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  it('a changed surface needs a new version and a new CHANGELOG.md heading', () => {
    const base = { snapshot: A, log: LOG };
    const tools = [{ name: 'a' }, { name: 'b' }];
    expect(check(base, base)).toBe(0);
    expect(check(base, { snapshot: { version: '1.1.0', tools }, log: LOG2 })).toBe(0);
    // Same version, with or without a changelog edit.
    expect(check(base, { snapshot: { version: '1.0.0', tools }, log: LOG })).toBe(1);
    expect(check(base, { snapshot: { version: '1.0.0', tools }, log: LOG2 })).toBe(1);
    // New version, no heading; a version that the changelog already had.
    expect(check(base, { snapshot: { version: '1.1.0', tools }, log: LOG })).toBe(1);
    expect(check({ snapshot: A, log: LOG2 }, { snapshot: { version: '1.1.0', tools }, log: LOG2 })).toBe(1);
  });

  it('passes for the commit that adds the snapshot, and fails without a base commit', () => {
    expect(check({ snapshot: null, log: LOG }, { snapshot: A, log: LOG })).toBe(0);
    expect(check({ snapshot: A, log: LOG }, { snapshot: A, log: LOG }, [])).not.toBe(0);
  });
});
