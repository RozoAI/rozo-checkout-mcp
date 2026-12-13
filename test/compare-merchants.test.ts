import { beforeEach, describe, expect, it } from 'vitest';
import { paymentOptions } from '../src/payment-options';
import { MAX_BODY_BYTES, SNAPSHOT, SERVICES_JSON_URL, diffSnapshot, readCapped, findMerchant, listMerchants, loadDirectory, matchMerchant, resolveMerchant, resetMerchantCache, validateCatalogue, type Directory } from '../src/merchants';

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

describe('payment_options', () => {
  const by = (slug: string) => SNAPSHOT.find((m) => m.slug === slug)!;
  const or = by('openrouter');
  const tron = paymentOptions({ merchant: or, coin: 'USDT', chain: 'tron', amountUsd: 50 });
  const plain = paymentOptions({ merchant: or });

  it('answers the payer coin first and lists the matching route first', () => {
    expect((tron as any).canPayWithYourCoin).toBe(true);
    expect((tron as any).yourRoutes).toEqual(['ROZO Checkout, USDT on TRON']);
    expect(tron.options[0]!.method).toBe('ROZO Checkout, USDT on TRON');
    expect(tron.options[0]!.matchesYourCoin).toBe(true);
    expect(tron.options.slice(1).every((o) => !o.matchesYourCoin)).toBe(true);
  });

  it('keeps display order, not cost order, and gives no total without an amount', () => {
    const methods = plain.options.filter((o) => o.provider === 'ROZO').map((o) => o.method);
    expect(methods[0]).toBe('ROZO Checkout, USDC on Ethereum');
    expect(methods[1]).toBe('ROZO Checkout, USDT on Ethereum');
    expect(plain.options.at(-1)!.provider).toBe('OpenRouter');
    expect(plain.options.every((o) => o.estimatedTotalUsd === undefined)).toBe(true);
    const totals = tron.options.map((o) => o.estimatedTotalUsd ?? 0);
    expect(totals).not.toEqual([...totals].sort((a, b) => a - b));
  });

  it('keeps fee facts as fields', () => {
    const card = tron.options.find((o) => o.method === 'OpenRouter direct, card')!;
    expect(card.fee).toMatchObject({ percent: 5.5, minimumUsd: 0.8 });
    expect(card.estimatedTotalUsd).toBe(52.75);
    expect(tron.options.find((o) => o.method === 'OpenRouter direct, crypto')!.estimatedTotalUsd).toBe(52.5);
    expect(tron.options.find((o) => o.method === 'ROZO Checkout, USDC on Base')!.estimatedTotalUsd).toBe(53.03);
    const small = paymentOptions({ merchant: or, amountUsd: 10 });
    expect(small.options.find((o) => o.method.startsWith('ROZO Checkout, USDT on TRON'))!.estimatedTotalUsd).toBe(10.8);
  });

  it('keeps unknown as unknown for undocumented direct facts', () => {
    const crypto = plain.options.find((o) => o.method === 'OpenRouter direct, crypto')!;
    expect(crypto.coin).toBe('unknown');
    expect(crypto.payerNeeds.startsWith('unknown')).toBe(true);
    expect(crypto.minimumAmountUsd).toBe('unknown');
    expect(crypto.maximumAmountUsd).toBe('unknown');
  });

  it('says false when no ROZO route matches', () => {
    const out = paymentOptions({ merchant: or, coin: 'XMR' });
    expect((out as any).canPayWithYourCoin).toBe(false);
    expect((out as any).yourRoutes).toEqual([]);
  });

  it('routes LTC, DOGE and BCH (Beta) for OpenRouter only, with the $500 cap and the refund address', () => {
    for (const [coin, chain] of [['LTC', 'Litecoin'], ['DOGE', 'Dogecoin'], ['BCH', 'Bitcoin Cash']] as const) {
      const out = paymentOptions({ merchant: or, coin, chain: coin.toLowerCase() });
      expect((out as any).canPayWithYourCoin, coin).toBe(true);
      expect((out as any).yourRoutes, coin).toEqual([`ROZO Checkout, ${coin} on ${chain} (Beta)`]);
      const opt = out.options.find((o) => o.coin === coin)!;
      expect(opt.maximumAmountUsd).toBe(500);
      expect(opt.payerNeeds).toContain('refundAddress');
    }
    const porkbun = paymentOptions({ merchant: by('porkbun'), coin: 'DOGE' });
    expect((porkbun as any).canPayWithYourCoin).toBe(false);
    expect(porkbun.options.some((o) => ['LTC', 'DOGE', 'BCH'].includes(String(o.coin)))).toBe(false);
  });

  it('routes a Coinbase merchant: BTC over Lightning, no direct rows, no web-only pages', () => {
    const out = paymentOptions({ merchant: by('porkbun'), coin: 'BTC' });
    expect((out as any).canPayWithYourCoin).toBe(true);
    expect((out as any).yourRoutes).toEqual(['ROZO Checkout, BTC on Bitcoin Lightning']);
    expect(out.options.every((o) => o.provider === 'ROZO' && !o.url)).toBe(true);
  });

  it('sends a Stripe-only merchant to the web checkout with unknown', () => {
    const out = paymentOptions({ merchant: by('fal'), coin: 'USDT' });
    expect((out as any).canPayWithYourCoin).toBe('unknown');
    expect(out.options).toEqual([]);
    expect(out.howToPay).toContain('checkout.rozo.ai/services');
  });

  it('carries the neutral sentence and no ranking words or internal strings', () => {
    expect(plain.notes).toContain('No extra account needed. Paying through ROZO accepts the coins and chains listed in the ROZO options.');
    for (const out of [tron, plain, paymentOptions({ merchant: by('porkbun'), coin: 'BTC' })]) {
      const text = JSON.stringify(out);
      for (const re of [...FORBIDDEN, /lowest|cheaper/i]) expect(text).not.toMatch(re);
    }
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

  describe('partial matching', () => {
    const UD = SNAPSHOT.find((m) => m.slug === 'unstoppabledomains')!;
    const d: Directory = { source: 'live', merchants: SNAPSHOT };

    it('"unstoppable" is a single partial match', () => {
      const r = findMerchant(d, 'unstoppable') as any;
      expect(r.found).toBe(true);
      expect(r.matchType).toBe('partial');
      expect(r.merchant.slug).toBe('unstoppabledomains');
      expect(matchMerchant(d, '  Unstoppable ')!.slug).toBe('unstoppabledomains');
    });

    it('full name and domain are exact matches', () => {
      for (const q of ['Unstoppable Domains', 'unstoppabledomains.com', 'unstoppabledomains', 'https://www.porkbun.com/checkout']) {
        const r = findMerchant(d, q) as any;
        expect(r.found, q).toBe(true);
        expect(r.matchType, q).toBe('exact');
      }
      expect((findMerchant(d, 'https://www.porkbun.com/checkout') as any).merchant.slug).toBe('porkbun');
    });

    it('several partial matches return candidates instead of a guess', () => {
      const r = findMerchant(d, 'ode') as any;
      expect(r.found).toBe(false);
      expect(r.merchant).toBeUndefined();
      expect(r.candidates).toEqual(['Command Code', 'QuickNode']);
      expect(matchMerchant(d, 'ode')).toBeUndefined();
      expect(resolveMerchant(d, 'ode').kind).toBe('ambiguous');
    });

    it('candidates are capped at 5', () => {
      const many: Directory = { source: 'live', merchants: Array.from({ length: 8 }, (_, i) => ({ ...UD, slug: `shop${i}`, name: `Shop ${i}`, aliases: [] })) };
      expect((findMerchant(many, 'shop') as any).candidates).toHaveLength(5);
    });

    it('a 2-character query never matches partially', () => {
      const r = findMerchant(d, 'un') as any;
      expect(r.found).toBe(false);
      expect(r.candidates).toBeUndefined();
      expect(r.message).toContain('may still work');
    });

    it('an unknown name keeps the not-found wording', () => {
      const r = findMerchant(d, 'Namecheap') as any;
      expect(r.found).toBe(false);
      expect(r.candidates).toBeUndefined();
      expect(r.message).toContain('crypto payment link may still work');
    });
  });

  it('answers not-found without calling the merchant unsupported', () => {
    const r = findMerchant({ source: 'live', merchants: SNAPSHOT }, 'Namecheap') as any;
    expect(r.found).toBe(false);
    expect(r.message).toBe('Not in the ROZO directory; a service that gives you a crypto payment link may still work, paste the link into quote_invoice to check.');
    expect(r.message).not.toMatch(/unsupported|coinbase|stripe/i);
  });

  describe('brand mentions', () => {
    const d: Directory = { source: 'snapshot', merchants: SNAPSHOT };
    const by = (slug: string) => SNAPSHOT.find((m) => m.slug === slug)!;
    const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
    const cases: [string, unknown][] = [
      ['openrouter USDT tron 50', paymentOptions({ merchant: by('openrouter'), coin: 'USDT', chain: 'tron', amountUsd: 50 })],
      ['porkbun BTC', paymentOptions({ merchant: by('porkbun'), coin: 'BTC' })],
      ['fal USDT', paymentOptions({ merchant: by('fal'), coin: 'USDT' })],
      ['list', listMerchants(d)],
      ['find unstoppable', findMerchant(d, 'unstoppable')],
      ['find fal', findMerchant(d, 'fal')],
      ['find missing', findMerchant(d, 'Namecheap')],
    ];
    for (const [name, out] of cases) {
      it(`${name}: at most one Coinbase and one Stripe mention, no rails key`, () => {
        const text = JSON.stringify(out);
        expect(count(text, /coinbase/gi), text).toBeLessThanOrEqual(1);
        expect(count(text, /stripe/gi), text).toBeLessThanOrEqual(1);
        expect(text).not.toContain('"rails"');
        expect(text).not.toMatch(/No Coinbase account/);
      });
    }
    it('per-row fields carry no brand and the payVia field replaces rails', () => {
      const or = paymentOptions({ merchant: by('openrouter') });
      expect(or.options.every((o) => !/coinbase|stripe/i.test(JSON.stringify(o)))).toBe(true);
      expect(or.service).toMatchObject({ payVia: 'this_server', payableWithThisServer: true });
      expect(or.howToPay).toBe("Paste the service's payment link (a payments.coinbase.com link) into quote_invoice, then create_deposit_order with any coin from supported_coins.");
      const fal = paymentOptions({ merchant: by('fal') });
      expect(fal.service).toMatchObject({ payVia: 'web_checkout', payableWithThisServer: false });
      expect(fal.howToPay).toBe('Paid on the web: open https://checkout.rozo.ai/services/fal and paste the payment link the service gives you.');
      const list = listMerchants(d);
      expect(list.merchants.every((m) => !/coinbase|stripe/i.test(JSON.stringify(m)))).toBe(true);
      expect(list.notes).toBe('No extra account needed.');
    });
  });

  it('snapshot is itself valid and carries no internal strings', () => {
    expect(validateCatalogue(SNAPSHOT)!.length).toBe(SNAPSHOT.length);
    const d: Directory = { source: 'snapshot', merchants: SNAPSHOT };
    const text = JSON.stringify([listMerchants(d), findMerchant(d, 'x'), findMerchant(d, 'koinly')]);
    for (const re of INTERNAL) expect(text).not.toMatch(re);
  });
});
