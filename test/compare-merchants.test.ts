import { describe, expect, it } from 'vitest';
import { comparePaymentMethods } from '../src/compare';
import { MERCHANTS, findMerchant, listMerchants } from '../src/merchants';

// Pinned snapshot of the public directory slugs (rozo-rescue-landing SERVICE_KEYS).
// If this fails, follow README "Updating the merchant directory".
const PINNED_SLUGS = ['openrouter', 'venice', 'fal', 'commandcode', 'porkbun', 'alchemy', 'quicknode', 'llmgateway', 'asksurf', 'koinly', 'compassmining', 'interserver'];

const FORBIDDEN = [/merchant_openrouter/i, /0x[0-9a-f]{6,}/i, /supabase/i, /mpprouter\.dev/i, /intentapi/i, /apiserver/i, /\bhub\b/i, /funder/i, /relayer/i, /forwarder/i, /liquidity/i, /gmv/i, /volume/i, /\bbest\b/i, /cheapest/i, /—/];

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

  it('carries no checkout links and no forbidden strings', () => {
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/checkout\.rozo\.ai\/(?!llms-checkout\.txt)/);
    for (const re of FORBIDDEN) expect(text).not.toMatch(re);
  });
});

describe('merchant directory', () => {
  it('matches the pinned slug snapshot', () => {
    expect(MERCHANTS.map((m) => m.slug)).toEqual(PINNED_SLUGS);
  });

  it('filters by category', () => {
    const models = listMerchants('model provider');
    expect(models.merchants.map((m) => m.slug)).toEqual(['openrouter', 'venice', 'fal', 'commandcode', 'llmgateway', 'asksurf']);
    expect(listMerchants().count).toBe(12);
    expect(listMerchants('other').count).toBe(6);
  });

  it('finds by name, slug and domain', () => {
    expect(findMerchant('Porkbun').found).toBe(true);
    expect((findMerchant('https://www.porkbun.com/cart') as any).merchant.slug).toBe('porkbun');
    expect((findMerchant('alchemy.com') as any).merchant.payableWithThisServer).toBe(false);
    expect((findMerchant('OpenRouter') as any).merchant.payableWithThisServer).toBe(true);
  });

  it('answers not-found without calling the merchant unsupported', () => {
    const r = findMerchant('Namecheap') as any;
    expect(r.found).toBe(false);
    expect(r.message).toContain('does not mean it is unsupported');
    expect(r.message).toContain('Coinbase payment link');
  });

  it('carries no forbidden strings', () => {
    const text = JSON.stringify([listMerchants(), findMerchant('x'), findMerchant('koinly')]);
    for (const re of FORBIDDEN) expect(text).not.toMatch(re);
  });
});
