/**
 * The released versions of a changelog, newest first, each with the text below its heading. A heading is exactly
 * `## [1.2.3] - 2026-01-31`. Code fences and HTML blocks are refused, so that a line inside one cannot pass as a heading.
 */
export function releases(changelog) {
  const found = [];
  let current = null;
  for (const line of changelog.split(/\r?\n/)) {
    if (/^\s*(```|~~~|<)/.test(line)) throw new Error(`CHANGELOG.md: no code fence or HTML block, please: ${line}`);
    if (/^## /.test(line)) {
      const m = /^## \[(\d+\.\d+\.\d+)\] - \d{4}-\d{2}-\d{2}$/.exec(line);
      current = m ? { version: m[1], text: '' } : null;
      if (current) found.push(current);
    } else if (current && !line.startsWith('#')) {
      current.text += line.trim();
    }
  }
  return found;
}

/** Why the changelog does not describe this version as its newest release; null when it does. */
export function changelogProblem(changelog, version) {
  const [newest] = releases(changelog);
  if (newest?.version !== version) return `the newest release in CHANGELOG.md is ${newest?.version ?? 'none'}, not ${version}`;
  return newest.text === '' ? `CHANGELOG.md says nothing about ${version}` : null;
}
