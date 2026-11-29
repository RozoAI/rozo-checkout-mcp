import { beforeEach, describe, expect, it } from 'vitest';
import { comparePaymentMethods } from '../src/compare';
import { MAX_BODY_BYTES, SNAPSHOT, SERVICES_JSON_URL, diffSnapshot, readCapped, findMerchant, listMerchants, loadDirectory, resetMerchantCache, validateCatalogue, type Directory } from '../src/merchants';

const INTERNAL = [/merchant_openrouter/i, /0x[0-9a-f]{6,}/i, /supabase/i, /mpprouter\.dev/i, /intentapi/i, /apiserver/i, /\bhub\b/i, /funder/i, /relayer/i, /forwarder/i, /liquidity/i, /gmv/i, /volume/i];
const FORBIDDEN = [...INTERNAL, /\bbest\b/i, /cheapest/i, /—/];

describe('readCapped', () => {
  const streamOf = (parts: string[], onCancel: () => void) =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          const p = parts.shift();
          if (p === undefined) c.close();
          else c.enqueue(new TextEncoder().encode(p));
        },
        cancel: onCancel,
      }),
    );

  it('returns the text under the limit', async () => {
    expect(await readCapped(streamOf(['ab', 'cd'], () => {}), 4)).toBe('abcd');
  });

  it('cancels the stream and returns null past the limit', async () => {
    let cancelled = false;
    expect(await readCapped(streamOf(['abc', 'de', 'never'], () => { cancelled = true; }), 4)).toBeNull();
    expect(cancelled).toBe(true);
  });

  it('falls back to the snapshot when services.json is too large', async () => {
    resetMerchantCache();
    const big = new Response('x'.repeat(MAX_BODY_BYTES + 1));
    const d = await loadDirectory(async () => big);
    expect(d.source).toBe('snapshot');
  });
});

describe('diffSnapshot', () => {
  it('matches itself regardless of entry, rails and alias order', () => {
    const shuffled = [...SNAPSHOT].reverse().map((m) => ({ ...m, rails: [...m.rails].reverse(), aliases: [...m.aliases].reverse() }));
    expect(diffSnapshot(shuffled, SNAPSHOT).ok).toBe(true);
  });

  it('reports missing, extra and per-field changes', () => {
    const [first, second, ...rest] = SNAPSHOT;
    const live = [{ ...first!, blurb: 'changed', aliases: ['x.io'] }, ...rest, { ...second!, slug: 'newone' }];
    const d = diffSnapshot(live, SNAPSHOT);
    expect(d.ok).toBe(false);
    expect(d.missing).toEqual(['newone']);
    expect(d.extra).toEqual([second!.slug]);
    expect(d.changed).toEqual([{ slug: first!.slug, fields: ['blurb', 'aliases'] }]);
  });
});

describe('compare_payment_methods', () => {
  const out = comparePaymentMethods(50);

  it('computes OpenRouter fees from the published schedule', () => {
    const card = out.rows.find((r) => r.method === 'OpenRouter direct, card')!;
    const crypto = out.rows.find((r) => r.method === 'OpenRouter direct, crypto (USDC)')!;
    expect(card.estimatedTotalUsd).toBe(52.75);
    expect(crypto.estimatedTotalUsd).toBe(52.5);
    expect(comparePaymentMethods(5).rows.find((r) => r.method === 'OpenRouter direct, card')!.estimatedTotalUsd).toBe(5.8);
    expect(card.sourceUrl).toBe('https://openrouter.ai/docs/faq');
    expect(card.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('computes ROZO totals on the OpenRouter crypto invoice, TRON minimum included', () => {
    const usdc = out.rows.find((r) => r.method === 'ROZO Checkout, USDC on Base')!;
    expect(usdc.estimatedTotalUsd).toBe(53.03); // 52.50 invoice + 0.525 fee rounded up
    const tron = comparePaymentMethods(10).rows.find((r) => r.method.startsWith('ROZO Checkout, USDT on TRON'))!;
    expect(tron.estimatedTotalUsd).toBe(10.8); // 10.50 invoice + 0.30 minimum fee
  });

  it('sorts by estimated total with a stable order for ties', () => {
    const totals = out.rows.map((r) => r.estimatedTotalUsd);
    expect(totals).toEqual([...totals].sort((a, b) => a - b));
    const rozo = out.rows.filter((r) => r.provider === 'ROZO' && r.estimatedTotalUsd === 53.03).map((r) => r.method);
    expect(rozo[0]).toBe('ROZO Checkout, USDC on Ethereum');
  });

  it('reports unverified values as unknown', () => {
    expect(out.rows.find((r) => r.method === 'OpenRouter direct, crypto (USDC)')!.minimumAmountUsd).toBe('unknown');
    expect(out.rows.every((r) => r.typicalArrival.startsWith('unknown'))).toBe(true);
    expect(out.notes).toContain(out.rows[0]!.asOf);
  });

  it('carries the one neutral ROZO sentence', () => {
    expect(out.notes).toContain('Paying through ROZO needs no Coinbase account and accepts the coins and chains listed in the ROZO rows.');
    expect(out.notes).not.toMatch(/\.[A-Z]/);
  });

  it('carries no checkout links and no forbidden strings', () => {
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/checkout\.rozo\.ai\/(?!llms-checkout\.txt)/);
    for (const re of FORBIDDEN) expect(text).not.toMatch(re);
  });
});

const LIVE = [
  { slug: 'openrouter', name: 'OpenRouter', site: 'https://openrouter.ai', logo: 'https://x/l.svg', blurb: 'AI model gateway.', rails: ['coinbase'], category: 'Model provider', aliases: [] },
  { slug: 'newshop', name: 'New Shop', site: 'https://newshop.example', blurb: 'A new service.', rails: ['stripe'], aliases: ['newshop.example'], legalNames: ['New Shop Inc'] },
];

function reply(body: unknown, status = 200) {
  return async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
}

describe('merchant directory', () => {
  beforeEach(() => resetMerchantCache());

  it('reads the live catalogue, strips logo and legalNames, and caches it', async () => {
    let calls = 0;
    const fn = async (url: string) => {
      calls++;
      expect(url).toBe(SERVICES_JSON_URL);
      return reply(LIVE)();
    };
    const d = await loadDirectory(fn);
    expect(d.source).toBe('live');
    const out = listMerchants(d);
    expect(out.merchants.map((m) => m.slug)).toEqual(['openrouter', 'newshop']);
    expect(JSON.stringify(out)).not.toMatch(/logo|legalNames|New Shop Inc/);
    expect((out as any).snapshotAsOf).toBeUndefined();
    await loadDirectory(fn);
    expect(calls).toBe(1);
  });

  it('falls back to the snapshot on timeout', async () => {
    const hang = (_u: string, init?: RequestInit) => new Promise<Response>((_, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
    const d = await loadDirectory(hang);
    expect(d.source).toBe('snapshot');
    expect((listMerchants(d) as any).snapshotAsOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  }, 6000);

  it('falls back on malformed payloads and HTTP errors', async () => {
    for (const body of ['not json', { a: 1 }, [], [{ slug: 'x' }], [{ ...LIVE[0], site: 'http://openrouter.ai' }]]) {
      resetMerchantCache();
      expect((await loadDirectory(reply(body))).source).toBe('snapshot');
    }
    expect((await loadDirectory(reply(LIVE, 500))).source).toBe('snapshot');
    expect((await loadDirectory(async () => { throw new Error('net'); })).source).toBe('snapshot');
  });

  it('drops malformed entries and keeps valid ones', () => {
    const bad = [
      { ...LIVE[0], slug: 'evil<script>' },
      { ...LIVE[0], slug: 'ctrl', name: 'a\u0000b' },
      { ...LIVE[0], slug: 'long', blurb: 'x'.repeat(301) },
      { ...LIVE[0], slug: 'js', site: 'javascript:alert(1)' },
      { ...LIVE[0], slug: 'norails', rails: [] },
      { ...LIVE[0], slug: 'cat', category: 5 },
      LIVE[1],
      LIVE[1],
    ];
    expect(validateCatalogue(bad)!.map((m) => m.slug)).toEqual(['newshop']);
  });

  it('finds by slug, name, alias and domain', () => {
    const d: Directory = { source: 'snapshot', merchants: SNAPSHOT };
    expect(findMerchant(d, 'Porkbun').found).toBe(true);
    expect((findMerchant(d, 'https://www.porkbun.com/cart') as any).merchant.slug).toBe('porkbun');
    expect((findMerchant(d, 'venice.ai') as any).merchant.slug).toBe('venice');
    expect((findMerchant(d, 'alchemy.com') as any).merchant.payableWithThisServer).toBe(false);
    expect((findMerchant(d, 'OpenRouter') as any).merchant.payableWithThisServer).toBe(true);
  });

  it('answers not-found without calling the merchant unsupported', () => {
    const r = findMerchant({ source: 'live', merchants: SNAPSHOT }, 'Namecheap') as any;
    expect(r.found).toBe(false);
    expect(r.message).toContain('does not mean it is unsupported');
    expect(r.message).toContain('Coinbase payment link');
  });

  it('snapshot is itself valid and carries no internal strings', () => {
    expect(validateCatalogue(SNAPSHOT)!.length).toBe(SNAPSHOT.length);
    const d: Directory = { source: 'snapshot', merchants: SNAPSHOT };
    const text = JSON.stringify([listMerchants(d), findMerchant(d, 'x'), findMerchant(d, 'koinly')]);
    for (const re of INTERNAL) expect(text).not.toMatch(re);
  });
});
