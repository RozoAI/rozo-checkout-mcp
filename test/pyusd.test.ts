import { describe, expect, it } from 'vitest';
import { handleMcp } from '../src/index';
import { isPyusdSymbol, withoutPyusd } from '../src/pyusd';

const LINK = 'https://payments.coinbase.com/payment-links/pl_01TEST';
const ID = '11111111-2222-3333-4444-555555555555';
const ADDRESS = `0x${'ab'.repeat(20)}`;
const FUTURE = '2099-01-01T00:00:00.000Z';
const PAGE = `https://invoice.rozo.ai/checkout?id=${ID}`;
const ORDER = { id: ID, status: 'payment_unpaid', appId: 'merchant_openrouter', expiresAt: FUTURE, source: { chainId: '42161', tokenSymbol: 'USDC', receiverAddress: ADDRESS, amount: '5.05' } };
type Opt = { quote?: object; payment?: object; router?: object };

async function tool(name: string, args: unknown, o: Opt = {}) {
  const calls: string[] = [];
  const fn = (async (url: string) => {
    calls.push(url);
    const json = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status });
    if (url.endsWith('/quote-invoice')) return json({ linkId: 'pl_01TEST', merchant: 'OpenRouter', callerPays: '5.05', coinbasePayment: { status: 'ACTIVE', usageCount: 0, maxUsage: 1, preApprovalExpiry: FUTURE }, ...o.quote });
    if (url.endsWith('/create-invoice')) return json({ rozoPaymentId: ID, reused: false });
    if (url.includes('/payments/')) return json({ ...ORDER, ...o.payment });
    if (url.includes('/invoice-status')) return json({ ok: true, pl_id: 'pl_01TEST', rozo_payment_id: ID, coinbase: { settled: false }, ...o.router });
    return json({}, 500);
  }) as unknown as typeof fetch;
  const res = await handleMcp(new Request('https://mcp.rozo.ai/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), fn, {});
  const text = ((await res.json()) as any).result.content[0].text as string;
  return { text, body: JSON.parse(text), calls };
}

it('isPyusdSymbol: that string in any case, and nothing of another type', () => {
  for (const x of ['PYUSD', 'pyusd', 'PyUsd']) expect(isPyusdSymbol(x)).toBe(true);
  for (const x of ['USDC', '', 'PYUSD2', ['PYUSD'], { toString: () => 'PYUSD' }, null, undefined, 1, true]) expect(isPyusdSymbol(x)).toBe(false);
});

describe('listing', () => {
  const rest = { 'USDC@1': { eta_seconds: 60 }, 'LTC@9001': { beta: true } };
  it('a quote that lists PYUSD reads exactly like one that does not', async () => {
    const plain = { supportedSources: { '1': ['USDC', 'ETH'], '42161': ['USDC'] }, sourceMeta: rest, nativeMaxUsd: { '1': { ETH: 900 } }, nativeMinUsd: { '1': { ETH: 1 } } };
    for (const s of ['PYUSD', 'pyusd']) {
      const quote = { supportedSources: { '1': ['USDC', s, 'ETH'], '42161': [s, 'USDC'] }, sourceMeta: { [`${s}@1`]: { max_raw: '1' }, ...rest, [`${s}@42161`]: {} }, nativeMaxUsd: { '1': { ETH: 900 }, [s]: 200 }, nativeMinUsd: { '1': { ETH: 1 }, [s]: 1 } };
      expect((await tool('quote_invoice', { url: LINK }, { quote })).text).toBe((await tool('quote_invoice', { url: LINK }, { quote: plain })).text);
    }
  });
  it('the data of another coin is as the router sent it, also where it says PYUSD', async () => {
    const sourceMeta = { 'USDC@1': { notes: ['PYUSD', 'USDC'] } };
    expect((await tool('quote_invoice', { url: LINK }, { quote: { sourceMeta } })).body.sourceMeta).toEqual(sourceMeta);
  });
  it('a list of entries loses the PYUSD ones', async () => {
    const usdc = { tokenSymbol: 'USDC', chainId: '1' };
    expect((await tool('quote_invoice', { url: LINK }, { quote: { sourceMeta: [{ tokenSymbol: 'PYUSD', chainId: '1' }, usdc] } })).body.sourceMeta).toEqual([usdc]);
  });
  it('the static lists do not name it', async () => {
    for (const [name, args] of [['supported_coins', {}], ['payment_options', {}]] as const) expect((await tool(name, args)).text).not.toMatch(/pyusd/i);
  });
  it('everything else in a table stays as sent', () => {
    const entries = { 'USDC@1': { notes: ['PYUSD', 'USDC'], PYUSD: 1, more: [{ tokenSymbol: 'PYUSD' }] }, '1': ['PYUSD'], x: 'PYUSD', note: { symbol: 'PYUSD' } };
    expect(JSON.stringify(withoutPyusd({ 'PYUSD@1': {}, ...entries, pyusd: 1 }))).toBe(JSON.stringify(entries));
    const items = [{ tokenSymbol: 'USDC', notes: ['PYUSD'] }, ['PYUSD'], 'USDC', null, 7];
    expect(withoutPyusd(['PYUSD', { tokenSymbol: 'PYUSD', chainId: '1' }, { symbol: 'pyusd' }, ...items])).toEqual(items);
    for (const v of [{}, [], { a: null, b: [1, 'USDC', { c: [] }], '2': 1, '1': { 'X@1': '' } }, ['USDC', 7]]) expect(JSON.stringify(withoutPyusd(v))).toBe(JSON.stringify(v));
  });
});

it.each(['1', '42161', '728126428'])('create with PYUSD on %s: one local text, no request', async (chainId) => {
  for (const tokenSymbol of ['PYUSD', 'pyusd', ' PyUSD ']) {
    const r = await tool('create_deposit_order', { url: LINK, chainId, tokenSymbol, email: 'not an email' }, { quote: { supportedSources: { [chainId]: ['PYUSD'] } } });
    expect(r.body).toEqual({ error: { code: 'UNSUPPORTED_SOURCE', message: 'PYUSD is not available through this tool yet. Pay on the order page of the link, or choose another listed coin.' } });
    expect(r.calls).toEqual([]);
  }
});

describe('status of an order in PYUSD', () => {
  const py = { source: { ...ORDER.source, tokenSymbol: 'PYUSD', txHash: '0xTX' }, pyusd: { stage: 'completed' } };
  const TEXT = `This is a PYUSD order. Check its status on the checkout page: ${PAGE}. Do not pay again from here.`;
  it('one fixed answer, whatever else is stated', async () => {
    for (const status of ['payment_unpaid', 'payment_expired', 'payment_completed', 'payment_bounced', 'x']) for (const settled of [true, false]) {
      const router = { coinbase: { settled } };
      for (const o of [{ payment: { ...py, status }, router }, { payment: { status }, router: { ...router, rozoPayment: { ...py, status } } }]) {
        expect((await tool('payment_status', { rozoPaymentId: ID }, o)).body).toEqual({ guidance: TEXT });
      }
      expect((await tool('payment_status', { url: LINK }, { router: { ...router, rozoPayment: { ...py, status } } })).body).toEqual({ guidance: TEXT });
    }
  });
  it('the symbol counts in any letter case, on either answer', async () => {
    for (const tokenSymbol of ['pyusd', 'PyUsd']) {
      const order = { source: { tokenSymbol } };
      for (const o of [{ payment: { ...order, status: 'payment_expired' } }, { router: { coinbase: { settled: true }, rozoPayment: order } }]) expect((await tool('payment_status', { rozoPaymentId: ID }, o)).body).toEqual({ guidance: TEXT });
      expect((await tool('payment_status', { url: LINK }, { router: { coinbase: { settled: true }, rozoPayment: order } })).body).toEqual({ guidance: TEXT });
    }
    expect(TEXT).not.toMatch(/\bpaid\b/i);
  });
  it('by url: a link to the page only for a valid order id', async () => {
    for (const rozo_payment_id of [null, '-'.repeat(36), ID.replace(/-/g, 'a'), 7]) {
      const r = await tool('payment_status', { url: LINK }, { router: { rozo_payment_id, rozoPayment: py } });
      expect(r.body).toEqual({ guidance: 'This is a PYUSD order. Check its status on the checkout page. Do not pay again from here.' });
    }
  });
  it('any other symbol value keeps the general answer', async () => {
    for (const tokenSymbol of ['USDC', 'PYUSD2', ['PYUSD'], null, 1]) {
      const o = { payment: { source: { ...ORDER.source, tokenSymbol } }, router: { rozoPayment: { source: { tokenSymbol } } } };
      expect((await tool('payment_status', { rozoPaymentId: ID }, o)).body.guidance).toContain('Awaiting deposit');
      expect((await tool('payment_status', { url: LINK }, o)).body.phase).toBe('pending');
    }
  });
});
