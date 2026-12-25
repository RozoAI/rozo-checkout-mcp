// Fails when the public tool surface changed against a base commit without a new version and its CHANGELOG.md heading.
// usage: node scripts/check-surface.mjs [base]   (default HEAD^1: the base of a pull request's merge commit in CI,
// and the previous main on a push). It compares surface.snapshot.json; test/surface.test.ts proves that this file is
// the real surface of this checkout. No network, read-only git.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const base = process.argv[2] ?? 'HEAD^1';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const hasHeading = (changelog, version) => changelog.split('\n').some((l) => l.startsWith(`## [${version}]`));

// Throws, and so fails the check, when the base commit is not there (a clone that is too shallow).
const commit = git('rev-parse', '--verify', `${base}^{commit}`).trim();
const files = git('ls-tree', '--name-only', commit).split('\n');
const atBase = (file) => (files.includes(file) ? git('show', `${commit}:${file}`) : null);

const now = JSON.parse(readFileSync('surface.snapshot.json', 'utf8'));
const beforeText = atBase('surface.snapshot.json');

if (beforeText === null) {
  console.log('OK: the base has no surface snapshot yet.');
} else {
  const before = JSON.parse(beforeText);
  if (JSON.stringify(before.tools) === JSON.stringify(now.tools)) {
    console.log('OK: the public tool surface did not change.');
  } else {
    const problems = [];
    if (before.version === now.version) problems.push(`the version is still ${now.version}: change package.json and src/version.ts`);
    if (!hasHeading(readFileSync('CHANGELOG.md', 'utf8'), now.version)) problems.push(`CHANGELOG.md has no heading for ${now.version}`);
    if (hasHeading(atBase('CHANGELOG.md') ?? '', now.version)) problems.push(`CHANGELOG.md had a heading for ${now.version} before this change: use a new version`);
    if (problems.length > 0) {
      console.error(`FAIL: the public tool surface changed, but ${problems.join('; ')}.`);
      process.exit(1);
    }
    console.log(`OK: the public tool surface changed with version ${now.version}.`);
  }
}
