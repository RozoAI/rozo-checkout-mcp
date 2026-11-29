// Non-blocking drift check: compares the bundled SNAPSHOT slugs in src/merchants.ts
// with the live https://checkout.rozo.ai/services.json. Prints differences, always exits 0.
// Run: npm run merchants:check
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/merchants.ts', import.meta.url), 'utf8');
const start = src.indexOf('export const SNAPSHOT:');
const block = src.slice(start, src.indexOf('];', start));
const snap = [...block.matchAll(/slug: '([^']+)'/g)].map((m) => m[1]);
try {
  const res = await fetch('https://checkout.rozo.ai/services.json', { signal: AbortSignal.timeout(10000) });
  const live = (await res.json()).map((e) => e && e.slug).filter((s) => typeof s === 'string');
  const missing = live.filter((s) => !snap.includes(s));
  const extra = snap.filter((s) => !live.includes(s));
  const order = missing.length === 0 && extra.length === 0 && live.join() !== snap.join();
  if (!missing.length && !extra.length && !order) console.log(`OK: snapshot matches live (${live.length} services).`);
  else console.log(`DRIFT: add to snapshot ${JSON.stringify(missing)}, remove ${JSON.stringify(extra)}${order ? ', order differs' : ''}. Update SNAPSHOT and SNAPSHOT_AS_OF in src/merchants.ts.`);
} catch (e) {
  console.log(`SKIPPED: could not read services.json (${e && e.message}).`);
}
