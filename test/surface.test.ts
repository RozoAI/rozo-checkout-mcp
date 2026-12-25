import { describe, expect, it } from 'vitest';
// @ts-ignore: @types/node is not installed (Workers types only); vitest runs these tests in Node.
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
// @ts-ignore: see above.
import { spawnSync } from 'node:child_process';
// @ts-ignore: see above.
import { tmpdir } from 'node:os';
import pkg from '../package.json';
// @ts-ignore: a plain script without types.
import { changelogProblem, releases } from '../scripts/changelog.mjs';
import { versionInfo, type Env } from '../src/index';
import { VERSION } from '../src/version';

/* surface.snapshot.json is the public tool surface of a deploy with the committed wrangler.toml. After a deliberate
 * change: bump package.json and src/version.ts, add the version to CHANGELOG.md, then npm run surface:update.
 * scripts/check-surface.mjs compares the file with the one of the base commit. */

/** Every line that wrangler.toml may have outside [vars]. */
const OTHER_LINES = [
  /^main = "src\/index\.ts"$/,
  /^(name|account_id|compatibility_date) = "[^"\\]*"( #.*)?$/,
  /^compatibility_flags = \["[a-z_]+"\]$/,
  /^workers_dev = (true|false)$/,
  /^routes = \[$/,
  /^\{ pattern = "[a-z.]+", custom_domain = true \}$/,
  /^\]$/,
  /^\[assets\]$/,
  /^directory = "\.\/public"$/,
];

/**
 * The [vars] of wrangler.toml. This is no TOML parser: it knows the lines that the file has today and `NAME = "value"` in
 * one [vars] table, and throws on anything else, because TOML and wrangler have many ways to set a variable. A new kind of
 * line has to be added here on purpose.
 */
function committedVars(toml: string): Record<string, string> {
  const vars: Record<string, string> = {};
  let inVars = false;
  let tables = 0;
  for (const line of toml.split(/\r?\n/)) {
    if (line === '' || line.startsWith('#')) continue;
    if (line === '[vars]') {
      if (++tables > 1) throw new Error('two [vars] tables');
      inVars = true;
      continue;
    }
    if (line.startsWith('[')) inVars = false;
    const m = inVars ? /^([A-Z][A-Z0-9_]*) = "([^"\\]*)"( #.*)?$/.exec(line) : null;
    if (m) vars[m[1]!] = m[2]!;
    else if (inVars || !OTHER_LINES.some((r) => r.test(line.trim()))) throw new Error(`a line of wrangler.toml that this test does not know: ${line}`);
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
    expect(changelogProblem(readFileSync('CHANGELOG.md', 'utf8'), pkg.version)).toBeNull();
  });

  it('reads the vars of wrangler.toml, or refuses', () => {
    // Wrangler would take these before or instead of wrangler.toml.
    for (const f of ['wrangler.json', 'wrangler.jsonc', '.wrangler/deploy/config.json']) expect(existsSync(f), f).toBe(false);
    expect(committedVars('name = "x"\n[vars]\n# note\nA = "true"\nB = "10" # note\n[assets]\ndirectory = "./public"\n')).toEqual({ A: 'true', B: '10' });
    expect(committedVars('name = "x"\n')).toEqual({});
    for (const toml of ['vars = { A = "1" }', 'vars.A = "1"', '[env.production.vars]\nA = "1"', '[ vars ]\nA = "1"', '[vars] # note\nA = "1"', '[vars]\nA = true', "[vars]\nA = '1'", '[vars]\nA = """\n1"""', '[vars]\nA = "1"\n[vars]\nB = "1"', '["vars"]\nA = "1"', '["\\u0076ars"]\nA = "1"', '"\\u0076ars" = { A = "1" }', '[text_blobs]\nA = "x.txt"', '[env.production]\nname = "x"', 'main = "src/other.ts"', 'name = """', '[vars]\n"\\u0041" = "1"', '[vars]\nA.B = "1"']) {
      expect(() => committedVars(toml), toml).toThrow();
    }
  });
});

describe('scripts/check-surface.mjs', () => {
  // @ts-ignore: process is a Node global.
  const script = `${process.cwd()}/scripts/check-surface.mjs`;
  const A = { version: '1.0.0', tools: [{ name: 'a' }] };
  const LOG = '# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-01-01\n\n- First.\n';
  const LOG2 = LOG.replace('## [1.0.0]', '## [1.1.0] - 2026-01-02\n\n- More.\n\n## [1.0.0]');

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
    // Text that only looks like a heading.
    expect(check(base, { snapshot: { version: '1.1.0', tools }, log: `${LOG}\n\`\`\`text\n## [1.1.0] - 2026-01-02\n\`\`\`\n` })).toBe(1);
  });

  it('a release is an exact heading at the top with some text, never one in a code block or a comment', () => {
    expect(releases(LOG2)).toEqual([{ version: '1.1.0', text: '- More.' }, { version: '1.0.0', text: '- First.' }]);
    expect(changelogProblem(LOG2, '1.1.0')).toBeNull();
    for (const [log, version] of [
      [LOG2, '1.0.0'],
      [LOG, '1.1.0'],
      ['', '1.1.0'],
      [LOG2.replace('- More.', '### Added'), '1.1.0'],
      [LOG2.replace(' - 2026-01-02', ''), '1.1.0'],
      [LOG2.replace('## [1.1.0]', '    ## [1.1.0]'), '1.1.0'],
    ] as const) expect(changelogProblem(log, version)).not.toBeNull();
    for (const block of ['```', '~~~', '  ```', '<!--', '<pre>']) expect(() => releases(`${block}\n${LOG2}`)).toThrow();
  });

  it('passes for the commit that adds the snapshot, and fails without a base commit', () => {
    expect(check({ snapshot: null, log: LOG }, { snapshot: A, log: LOG })).toBe(0);
    expect(check({ snapshot: A, log: LOG }, { snapshot: A, log: LOG }, [])).not.toBe(0);
  });
});
