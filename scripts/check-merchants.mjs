// Non-blocking drift check: compares the bundled SNAPSHOT in src/merchants.ts with the live
// https://checkout.rozo.ai/services.json on every returned field (slug, name, site, blurb,
// category, rails, aliases), ignoring order. Prints differences, always exits 0.
// Run: npm run merchants:check (Node 23.6+ strips the TypeScript types on import).
import { SNAPSHOT, SERVICES_JSON_URL, validateCatalogue, diffSnapshot } from '../src/merchants.ts';

try {
  const res = await fetch(SERVICES_JSON_URL, { signal: AbortSignal.timeout(10000) });
  const live = validateCatalogue(await res.json());
  if (!live) {
    console.log('SKIPPED: services.json had no valid entries.');
  } else {
    const d = diffSnapshot(live, SNAPSHOT);
    if (d.ok) console.log(`OK: snapshot matches live on all fields (${live.length} services).`);
    else
      console.log(
        `DRIFT: add to snapshot ${JSON.stringify(d.missing)}, remove ${JSON.stringify(d.extra)}, ` +
          `changed ${JSON.stringify(d.changed)}. Update SNAPSHOT and SNAPSHOT_AS_OF in src/merchants.ts.`,
      );
  }
} catch (e) {
  console.log(`SKIPPED: could not read services.json (${e && e.message}).`);
}
