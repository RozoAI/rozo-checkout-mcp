import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleMcp, type Env } from '../src/index';
import { GIFT_ARGUMENTS_REFUSED, GIFT_ORIGIN, giftCredentialFromRequest, maskCredentials, result, scrub } from '../src/gift';
import { X402_BASE } from '../src/x402';
import { AC_BASE } from '../src/agent-checkout';
import { toChecksumAddress } from '../src/address';
import { ADDRESSES } from '../src/blacklist';
import { BRIDGE_CHAINS } from '../src/bridge';
import { tokenDecimals } from '../src/coins';

const GB = 'gb_live_' + 'Ab-' + 'c'.repeat(20) + '_' + 'D'.repeat(19); // synthetic, 43 chars after the prefix
const GB2 = 'gb_live_' + 'Q'.repeat(20) + '_-' + 'z'.repeat(21);
const AK = 'ak_testkey_' + '1234567890'.repeat(4).slice(0, 35); // synthetic, 43 chars after the prefix
const AC = 'ac_test_' + 'A'.repeat(20) + '_-' + 'b'.repeat(21);
const WRAPPED_SOL = 'So11111111111111111111111111111111111111112'; // the public wrapped SOL mint
const SOL_DEPOSIT = '5'.repeat(43); // synthetic, 32 bytes, stands in for a deposit address
const CATALOG_ONLY: Env = { EXPOSE_GIFT_TOOLS: 'true' };
const ON: Env = { ...CATALOG_ONLY, EXPOSE_GIFT_ORDER_TOOLS: 'true' };
const HDR = { 'x-rozo-gift-buyer-token': GB };
const CATALOG_TOOLS = ['gift_catalog_search', 'gift_product_detail'];
const GIFT_TOOLS = ['gift_catalog_search', 'gift_create_order', 'gift_list_orders', 'gift_order_status', 'gift_product_detail', 'gift_quote'];

// ---- Fixtures: captured Router responses (rtr examples / OpenAPI examples) ----

/** Fixed clock: inside the payment window of the fixtures (pay_by 10:50). Date only, so timeouts still run. */
const NOW = Date.parse('2026-12-08T10:05:00.000Z');
beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
afterEach(() => void vi.useRealTimers());

const catalogItem = (product_id: string, brand: string) => ({
  product_id, brand, category: 'gift_card', country: 'US', face_currency: 'USD', inventory_status: 'available', observed_at: '2026-12-08T10:00:00.000Z', purchase_status: 'buyable',
});
const schemaFor = (id: string, pkgs: string[]) => ({
  type: 'object', required: ['product_id', 'package_id', 'source'], additionalProperties: false,
  properties: {
    product_id: { const: id },
    package_id: { type: 'string', enum: pkgs },
    source: { type: 'object', required: ['chainId', 'tokenSymbol'], properties: { chainId: { type: 'string', enum: ['1', '56', '137', '900', '8453', '42161'] }, tokenSymbol: { type: 'string' } }, 'x-allowed-pairs': [{ chainId: '8453', tokenSymbol: 'USDC' }, { chainId: '42161', tokenSymbol: 'USDC' }] },
  },
});

interface Brand {
  name: string; product_id: string; brand: string; pkg: string; face: string; total: string; fee: string; paid: string;
  quoteId: string; orderId: string; chainId: string; packages: string[];
}

const BRANDS: Brand[] = [
  { name: 'netflix-usa', product_id: 'netflix-usa', brand: 'Netflix', pkg: 'netflix-usa<&>30', face: '30', total: '30.81', fee: '0.31', paid: '30.86', quoteId: '6aca3fb4-a42b-44f8-8e81-87b457b73035', orderId: '858bf78f-f8c3-4d0c-88bd-3e63dda8a569', chainId: '8453', packages: ['netflix-usa<&>30', 'netflix-usa<&>60'] },
  { name: 'steam-usa', product_id: 'steam-usa', brand: 'Steam', pkg: 'steam-usa<&>20', face: '20', total: '20.71', fee: '0.21', paid: '20.76', quoteId: 'b1a4f0f7-b0bb-400b-9642-664c00c42ffe', orderId: '7be8affb-f705-4ecb-bd50-459f26fbfc9b', chainId: '42161', packages: ['steam-usa<&>20', 'steam-usa<&>30', 'steam-usa<&>50'] },
];

const catalog = () => ({ items: [catalogItem('netflix-usa', 'Netflix'), catalogItem('steam-usa', 'Steam')] });
const detail = (b: Brand) => ({ ...catalogItem(b.product_id, b.brand), packages: b.packages.map((p) => ({ package_id: p, face_amount: p.split('<&>')[1] })), purchase_schema: schemaFor(b.product_id, b.packages) });
const quote = (b: Brand, status: 'payable' | 'indicative' = 'payable') => ({
  quote_id: status === 'payable' ? b.quoteId : null, status, ...(status === 'indicative' ? { reason: 'purchase_paused' } : {}),
  product_id: b.product_id, package_id: b.pkg,
  face: { amount: b.face, currency: 'USD' }, supplier: { amount: String(Number(b.face) + 0.5), currency: 'USDC' }, service_fee: { amount: b.fee, currency: 'USDC', bps: 100 },
  total: { amount: b.total, currency: 'USDC' }, source: { chainId: b.chainId, tokenSymbol: 'USDC' },
  network_fee_note: 'total is the Base USDC amount the order settles. The source network and bridge fee is added on the source side and shown in next_action.payment.amount after the order is created.',
  expires_at: status === 'payable' ? '2026-12-08T10:15:00.000Z' : null,
});
/** Arguments of gift_create_order: the quote and what the user confirmed of it. The chain is the one of the quote and of unpaid(). */
const buy = (b: Brand, idempotency_key: string) => ({ quote_id: b.quoteId, product_id: b.product_id, total: b.total, chainId: b.chainId, tokenSymbol: 'USDC', idempotency_key });
/** What gift_order_status needs for the instruction of an order: the values of the order itself, as if the user had confirmed exactly them. */
const confirmedFor = (o: any) => {
  const p = o?.next_action?.payment;
  const text = (v: unknown, re: RegExp, other: string) => (typeof v === 'string' && re.test(v) ? v : other);
  return {
    product_id: text(o?.product_id, /^[a-z0-9_-]{1,128}$/, 'netflix-usa'), total: text(o?.total?.amount, /^[\d.]{1,60}$/, '30.81'),
    chainId: text(p?.chainId, /^\d{1,12}$/, '8453'), tokenSymbol: text(p?.tokenSymbol, /^[A-Za-z0-9]{1,16}$/, 'USDC'),
  };
};
/** An unpaid order as a list or a repeated create shows it: not as unpaid, no payment instruction, only where to read it. */
const stored = (o: any) => ({ ...o, payment_status: 'not_refreshed', next_action: { type: 'read_order_status' } });
/** What the tools return for a Router body: the same, without the free-text note. */
const shown = ({ network_fee_note: _note, ...rest }: Record<string, unknown>) => rest;
const orderBase = (b: Brand) => ({
  order_id: b.orderId, product_id: b.product_id, brand: b.brand, country: 'US', package_id: b.pkg,
  face: { amount: b.face, currency: 'USD' }, total: { amount: b.total, currency: 'USDC' }, service_fee: { amount: b.fee, currency: 'USDC', bps: 100 },
  created_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-08T10:00:00.000Z',
});
const USDC_ON: Record<string, string> = { '8453': '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', '42161': BRIDGE_CHAINS.arbitrum.usdc };
const unpaid = (b: Brand) => ({
  ...orderBase(b), payment_status: 'awaiting_funds', payout: { status: 'none' }, supplier_settlement: { status: 'none' }, fulfillment_status: 'pending',
  next_action: { type: 'pay', payment: { rozoPaymentId: '9ca1bdd2-139a-4960-86c8-023134987fa2', chainId: b.chainId, tokenSymbol: 'USDC', tokenAddress: USDC_ON[b.chainId]!, amount: b.paid, receiverAddress: '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' }, pay_by: '2026-12-08T10:50:00.000Z' },
});
const ready = (b: Brand) => ({
  ...orderBase(b), payment_status: 'received', paid: { amount: b.paid, currency: 'USDC' }, payout: { status: 'completed', tx_hash: '0x' + '1'.repeat(64) },
  supplier_settlement: { status: 'paid' }, fulfillment_status: 'ready_to_claim',
  next_action: { type: 'open_owner_claim_page', url: `https://gift.rozo.ai/claim-pk/${b.orderId}` },
  updated_at: '2026-12-08T10:00:55.000Z',
});
const processing = (b: Brand) => ({
  ...orderBase(b), payment_status: 'received', paid: { amount: b.paid, currency: 'USDC' }, payout: { status: 'completed', tx_hash: '0x' + '1'.repeat(64) },
  supplier_settlement: { status: 'unknown' }, fulfillment_status: 'processing', next_action: { type: 'wait', poll_after_seconds: 15 },
});

// ---- Harness: real JSON-RPC through handleMcp with an injected fetch ----

type Call = { url: string; method: string; body: any; headers: Record<string, string>; redirect?: string };
type Reply = { status: number; json?: unknown; text?: string; headers?: Record<string, string> } | 'throw';

function mockFetch(handler: (c: Call) => Reply) {
  const calls: Call[] = [];
  const fn = async (url: string, init?: RequestInit) => {
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const c: Call = { url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null, headers, redirect: init?.redirect };
    calls.push(c);
    const r = handler(c);
    if (r === 'throw') throw new TypeError('network down');
    const body = r.text !== undefined ? r.text : JSON.stringify(r.json);
    return new Response(body, { status: r.status, headers: { 'content-type': r.text !== undefined ? 'text/plain' : 'application/json', ...(r.headers ?? {}) } });
  };
  return { fn: fn as unknown as typeof fetch, calls };
}

function mcpRequest(method: string, params: unknown, headers: Record<string, string> = {}) {
  return new Request('https://mcp.rozo.ai/mcp?src=test', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

async function list(env: Env, fn: typeof fetch) {
  const res = await handleMcp(mcpRequest('tools/list', {}), fn, env);
  return ((await res.json()) as any).result.tools as any[];
}

async function call(name: string, args: unknown, fn: typeof fetch, headers: Record<string, string> = HDR, env: Env = ON) {
  const res = await handleMcp(mcpRequest('tools/call', { name, arguments: args }, headers), fn, env);
  expect(res.status).toBe(200);
  const raw = await res.text();
  const out = JSON.parse(raw) as any;
  return {
    isError: Boolean(out.result.isError),
    summary: out.result.content[0].text as string,
    payload: out.result.structuredContent as any,
    jsonText: out.result.content[1]?.text as string | undefined,
    raw,
  };
}

/** A Router double that answers the documented paths for both brands. */
function router(orderReply: (b: Brand) => unknown = unpaid) {
  return mockFetch((c) => {
    const u = new URL(c.url);
    if (u.pathname === '/v1/catalog') return { status: 200, json: catalog() };
    const prod = /^\/v1\/catalog\/(.+)$/.exec(u.pathname);
    if (prod) {
      const b = BRANDS.find((x) => x.product_id === decodeURIComponent(prod[1]!));
      return b ? { status: 200, json: detail(b) } : { status: 404, json: { error: 'NOT_FOUND' } };
    }
    if (u.pathname === '/v1/quotes') return { status: 200, json: quote(BRANDS.find((x) => x.product_id === c.body.product_id)!) };
    if (u.pathname === '/v1/orders' && c.method === 'POST') return { status: 201, json: orderReply(BRANDS.find((x) => x.quoteId === c.body.quote_id)!) };
    if (u.pathname === '/v1/orders') return { status: 200, json: { orders: BRANDS.map(ready) } };
    const ord = /^\/v1\/orders\/(.+)$/.exec(u.pathname);
    if (ord) {
      const b = BRANDS.find((x) => x.orderId === ord[1]);
      return b ? { status: 200, json: orderReply(b) } : { status: 404, json: { error: 'NOT_FOUND' } };
    }
    return { status: 404, text: 'Not Found' };
  });
}

const fixed = (r: Reply) => mockFetch(() => r);

// ---- Tests ----

describe('flag', () => {
  it('hides the gift tools unless EXPOSE_GIFT_TOOLS is on, and makes no call when hidden', async () => {
    const { fn, calls } = router();
    for (const env of [{}, { EXPOSE_GIFT_TOOLS: '0' }, { EXPOSE_GIFT_TOOLS: 'false' }, { EXPOSE_GIFT_TOOLS: 'yes' }, { EXPOSE_GIFT_ORDER_TOOLS: '1' }, { EXPOSE_GIFT_TOOLS: '0', EXPOSE_GIFT_ORDER_TOOLS: '1' }] as Env[]) {
      expect((await list(env, fn)).some((t) => String(t.name).startsWith('gift_'))).toBe(false);
    }
    for (const v of ['true', 'TRUE', '1']) {
      const names = async (env: Env) => (await list(env, fn)).map((t) => t.name).filter((n: string) => n.startsWith('gift_')).sort();
      expect(await names({ EXPOSE_GIFT_TOOLS: v, EXPOSE_GIFT_ORDER_TOOLS: v })).toEqual(GIFT_TOOLS);
      for (const off of [{}, { EXPOSE_GIFT_ORDER_TOOLS: '0' }, { EXPOSE_GIFT_ORDER_TOOLS: 'yes' }]) expect(await names({ EXPOSE_GIFT_TOOLS: v, ...off })).toEqual(CATALOG_TOOLS);
    }
    const res = await handleMcp(mcpRequest('tools/call', { name: 'gift_list_orders', arguments: {} }, HDR), fn, {});
    expect(((await res.json()) as any).result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('without the first flag the public answers are the same bytes, with 14 tools', async () => {
    const { fn, calls } = router();
    const init = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } };
    for (const [method, params] of [['initialize', init], ['tools/list', {}], ...CATALOG_TOOLS.map((name) => ['tools/call', { name, arguments: {} }] as const)] as const) {
      const [unset, orderOnly] = await Promise.all([{}, { EXPOSE_GIFT_ORDER_TOOLS: '1' }].map(async (flags) => (await handleMcp(mcpRequest(method, params), fn, flags)).text()));
      expect(orderOnly).toBe(unset);
      if (method === 'tools/list') expect(JSON.parse(unset!).result.tools).toHaveLength(14);
    }
    expect(calls).toHaveLength(0);
  });

  it('existing tools are still listed with the flag on; schemas have no credential field', async () => {
    const { fn } = router();
    const tools = await list(ON, fn);
    const names = tools.map((t) => t.name);
    for (const n of ['quote_invoice', 'create_deposit_order', 'payment_status']) expect(names).toContain(n);
    for (const t of tools.filter((x) => String(x.name).startsWith('gift_'))) {
      const props = Object.keys(t.inputSchema.properties ?? {});
      expect(props.some((p) => /cred|token|auth|secret|bearer/i.test(p) && p !== 'tokenSymbol')).toBe(false);
    }
    const order = tools.find((t) => t.name === 'gift_create_order');
    expect(order.inputSchema.required.sort()).toEqual(['chainId', 'idempotency_key', 'product_id', 'quote_id', 'tokenSymbol', 'total']);
    expect(order.description).toMatch(/ONLY after the user has seen the payable quote/);
    expect(order.description).toMatch(/indicative quote cannot be ordered/i);
    expect(order.description).toMatch(/one new UUID per purchase confirmation/);
  });

  it('server instructions mention gift cards only when the flag is on', async () => {
    const init = async (env: Env) => {
      const res = await handleMcp(mcpRequest('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }), fetch, env);
      return ((await res.json()) as any).result.instructions as string;
    };
    expect(await init({})).not.toMatch(/gift/i);
    expect(await init({ EXPOSE_GIFT_ORDER_TOOLS: '1' })).not.toMatch(/gift/i);
    expect(await init(ON)).toMatch(/gift_create_order/);
    expect(await init(ON)).toMatch(/gift_quote once per confirmed choice \(each payable quote reserves a real supplier invoice/);
    expect(await init(ON)).not.toMatch(/Buying is not available/);
    const first = await init(CATALOG_ONLY);
    expect(first).toMatch(/gift_catalog_search -> gift_product_detail .*Buying is not available through this connector; to buy, the user continues on the Rozo website\./);
    expect(first).not.toMatch(HIDDEN);
  });

  const HIDDEN = /gift_quote|gift_create_order|gift_order_status|gift_list_orders|quote_id|next_action|idempotency/;
  const WEBSITE = /Buying is not available through this connector; to buy, the user can continue on the Rozo website/;

  it('with the first flag only, both tools are read only and no text leads to a quote or an order here', async () => {
    const b = BRANDS[0]!;
    const { fn, calls } = router();
    const gift = async (env: Env) => (await list(env, fn)).filter((t) => String(t.name).startsWith('gift_'));
    const tools = await gift(CATALOG_ONLY);
    expect(JSON.stringify(tools)).not.toMatch(HIDDEN);
    for (const t of tools) {
      expect(t.description).toMatch(WEBSITE);
      expect(t.annotations.readOnlyHint).toBe(true);
    }
    const cases = [['gift_catalog_search', { query: 'netflix' }], ['gift_product_detail', { product_id: b.product_id }]] as const;
    for (const [name, args] of cases) expect((await call(name, args, fn, HDR, CATALOG_ONLY)).raw).not.toMatch(HIDDEN);
    const detailed = await call('gift_product_detail', { product_id: b.product_id }, fn, HDR, CATALOG_ONLY);
    expect(detailed.payload).toEqual(detail(b));
    expect(detailed.summary).toMatch(WEBSITE);

    // Every error the Router could send, and every refused argument.
    const errors = ['UNAUTHENTICATED', 'NOT_FOUND', 'INPUT_REQUIRED', 'UNSUPPORTED_SOURCE', 'IDEMPOTENCY_CONFLICT', 'QUOTE_ALREADY_ORDERED', 'REQUOTE_REQUIRED', 'ORDER_LIMIT_REACHED', 'DELEGATION_QUOTA_REACHED', 'RATE_LIMITED', 'PURCHASE_PAUSED'];
    const replies: Reply[] = [...errors.map((error) => ({ status: 409, json: { error } })), { status: 401, json: {} }, { status: 500, text: 'x' }, { status: 404, text: 'x' }, 'throw'];
    for (const [name, args] of cases) {
      for (const r of replies) for (const h of [HDR, {}]) {
        const { raw } = await call(name, args, fixed(r).fn, h, CATALOG_ONLY);
        expect(raw, JSON.stringify(r)).not.toMatch(/gift_quote|gift_create_order|gift_order_status|gift_list_orders/);
      }
      expect((await call(name, { ...args, extra: 1 }, fn, HDR, CATALOG_ONLY)).raw).not.toMatch(HIDDEN);
    }

    // The hidden tools cannot be called either, so nothing here can make a supplier invoice.
    const before = calls.length;
    for (const [name, args] of [
      ['gift_quote', { product_id: b.product_id, package_id: b.pkg, chainId: '8453', tokenSymbol: 'USDC' }], ['gift_create_order', buy(b, 'key-00000001')],
      ['gift_order_status', { order_id: b.orderId }], ['gift_list_orders', {}],
    ] as const) {
      const res = await handleMcp(mcpRequest('tools/call', { name, arguments: args }, HDR), fn, CATALOG_ONLY);
      expect(((await res.json()) as any).result.isError).toBe(true);
    }
    expect(calls).toHaveLength(before);
    expect(calls.every((c) => c.method === 'GET' && new URL(c.url).pathname.startsWith('/v1/catalog'))).toBe(true);

    // With both flags the catalog tools lead to a quote, and nothing says that buying is not available.
    const all = await gift(ON);
    expect(JSON.stringify(all)).not.toMatch(WEBSITE);
    expect(all.find((t) => t.name === 'gift_product_detail').description).toMatch(/Use this, not gift_quote, to browse/);
    expect((await call('gift_product_detail', { product_id: b.product_id }, fn)).summary).toMatch(/then gift_quote\.$/);
  });
});

describe('credential parsing', () => {
  const req = (h: Record<string, string>) => new Request('https://x/mcp', { headers: h });
  it('reads the dedicated header (wins) and Bearer gb_; ak_ and ac_ bearers are not gift credentials', () => {
    expect(giftCredentialFromRequest(req({ 'x-rozo-gift-buyer-token': GB }))).toEqual({ state: 'ok', value: GB });
    expect(giftCredentialFromRequest(req({ 'x-rozo-gift-buyer-token': `Bearer ${GB}` }))).toEqual({ state: 'ok', value: GB });
    expect(giftCredentialFromRequest(req({ authorization: `Bearer ${GB2}` }))).toEqual({ state: 'ok', value: GB2 });
    expect(giftCredentialFromRequest(req({ 'x-rozo-gift-buyer-token': GB, authorization: `Bearer ${GB2}` }))).toEqual({ state: 'ok', value: GB });
    expect(giftCredentialFromRequest(req({ authorization: `Bearer ${AK}` }))).toEqual({ state: 'missing' });
    expect(giftCredentialFromRequest(req({ authorization: `Bearer ${AC}` }))).toEqual({ state: 'missing' });
    expect(giftCredentialFromRequest(req({}))).toEqual({ state: 'missing' });
    expect(giftCredentialFromRequest(req({ authorization: 'Bearer gb_live_short' }))).toEqual({ state: 'malformed' });
    expect(giftCredentialFromRequest(req({ 'x-rozo-gift-buyer-token': 'nope' }))).toEqual({ state: 'malformed' });
    // A dedicated header that is there never falls back to another credential.
    for (const bad of ['', '   ', 'Bearer ', 'nope', 'gb_live_short', `${GB}A`, `${GB}, ${GB2}`, AK]) {
      expect(giftCredentialFromRequest(req({ 'x-rozo-gift-buyer-token': bad, authorization: `Bearer ${GB2}` })), bad).toEqual({ state: 'malformed' });
    }
  });

  it('an empty or malformed dedicated header is refused by every tool, without a call', async () => {
    const { fn, calls } = router();
    const args: Record<string, unknown> = {
      gift_product_detail: { product_id: 'netflix-usa' }, gift_quote: { product_id: 'netflix-usa', package_id: 'netflix-usa<&>30', chainId: '8453', tokenSymbol: 'USDC' },
      gift_create_order: buy(BRANDS[0]!, 'key-00000001'), gift_order_status: { order_id: BRANDS[0]!.orderId },
    };
    for (const name of GIFT_TOOLS) for (const bad of ['', 'gb_live_short']) {
      const out = await call(name, args[name] ?? {}, fn, { 'x-rozo-gift-buyer-token': bad, authorization: `Bearer ${GB2}` });
      expect(out.payload.error.code, `${name}: ${bad}`).toBe('GIFT_CREDENTIAL_MALFORMED');
      expect(out.raw).not.toContain(GB2);
    }
    expect(calls).toHaveLength(0);
  });

  it('CORS allows the gift header', async () => {
    const mod = await import('../src/index');
    const res = await mod.default.fetch(new Request('https://mcp.rozo.ai/mcp', { method: 'OPTIONS' }), {});
    expect(res.headers.get('access-control-allow-headers')).toContain('x-rozo-gift-buyer-token');
    expect(res.headers.get('access-control-allow-headers')).toContain('x-rozo-agent-checkout-credential');
  });
});

describe.each(BRANDS)('happy path: $name', (b) => {
  it('gift_catalog_search passes the server fields through unchanged', async () => {
    const { fn, calls } = router();
    const out = await call('gift_catalog_search', { query: b.brand.toLowerCase(), country: 'us' }, fn);
    expect(out.isError).toBe(false);
    expect(out.payload).toEqual(catalog());
    expect(JSON.parse(out.jsonText!)).toEqual(catalog());
    expect(out.summary).toContain(`${b.brand} (${b.product_id}, US, USD, buyable`);
    expect(calls[0]!.url).toBe(`${GIFT_ORIGIN}/v1/catalog?query=${b.brand.toLowerCase()}&country=US`);
    expect(calls[0]!.method).toBe('GET');
  });

  it('gift_product_detail passes packages and purchase_schema through unchanged', async () => {
    const { fn, calls } = router();
    const out = await call('gift_product_detail', { product_id: b.product_id }, fn);
    expect(out.payload).toEqual(detail(b));
    expect(out.summary).toContain(b.pkg);
    expect(calls[0]!.url).toBe(`${GIFT_ORIGIN}/v1/catalog/${b.product_id}`);
  });

  it('gift_quote sends the documented body and returns the documented quote fields', async () => {
    const { fn, calls } = router();
    const out = await call('gift_quote', { product_id: b.product_id, package_id: b.pkg, chainId: Number(b.chainId), tokenSymbol: 'USDC' }, fn);
    expect(out.isError).toBe(false);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe(`${GIFT_ORIGIN}/v1/quotes`);
    expect(calls[0]!.body).toEqual({ product_id: b.product_id, package_id: b.pkg, source: { chainId: b.chainId, tokenSymbol: 'USDC' } });
    expect(out.payload).toEqual(shown(quote(b)));
    expect(out.summary).toContain(`total ${b.total} USDC`);
    expect(out.summary).toContain(`Payable quote_id ${b.quoteId}`);
    expect(out.summary).toMatch(/explicit confirmation before calling gift_create_order/);
  });

  it('one purchase stays on its chain: quote, order and status, each built from the answer before', async () => {
    const { fn, calls } = router(unpaid);
    const quoted = await call('gift_quote', { product_id: b.product_id, package_id: b.pkg, chainId: b.chainId, tokenSymbol: 'USDC' }, fn);
    const q = quoted.payload;
    expect(q).toMatchObject({ status: 'payable', source: { chainId: b.chainId, tokenSymbol: 'USDC' } });
    const confirmed = { product_id: q.product_id, total: q.total.amount, chainId: q.source.chainId, tokenSymbol: q.source.tokenSymbol };
    const made = await call('gift_create_order', { quote_id: q.quote_id, ...confirmed, idempotency_key: 'key-00000001' }, fn);
    expect(calls[1]!.body.quote_id).toBe(q.quote_id);
    const read = await call('gift_order_status', { order_id: made.payload.order_id, ...confirmed }, fn);
    for (const out of [made, read]) {
      expect(out.payload.next_action).toMatchObject({ type: 'pay', payment: { chainId: b.chainId, tokenSymbol: 'USDC', tokenAddress: USDC_ON[b.chainId] } });
      expect(out.payload.total.amount).toBe(q.total.amount);
      expect(out.summary).toContain(`(chainId ${b.chainId})`);
    }
    // The other brand's chain is not the confirmed one.
    const other = b.chainId === '8453' ? '42161' : '8453';
    const wrong = await call('gift_order_status', { order_id: made.payload.order_id, ...confirmed, chainId: other }, fn);
    expect(wrong.payload.next_action).toEqual({ type: 'do_not_pay', reason: 'not_as_confirmed' });
    expect(calls).toHaveLength(4);
  });

  it('gift_create_order sends wallet/chat and the Idempotency-Key exactly; shows only the server payment instruction', async () => {
    const { fn, calls } = router();
    const key = `idem-57d21ead-eb5c-4c8e-a744-9a241e988eb1-${b.name}`;
    const out = await call('gift_create_order', buy(b, key), fn);
    expect(out.isError).toBe(false);
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    expect(c.url).toBe(`${GIFT_ORIGIN}/v1/orders`);
    expect(c.method).toBe('POST');
    expect(c.headers['idempotency-key']).toBe(key);
    expect(c.body).toEqual({ quote_id: b.quoteId, payment_method: 'wallet', delivery: { channel: 'chat' } });
    expect(out.payload).toEqual(unpaid(b));
    for (const stage of ['payment_status', 'payout', 'supplier_settlement', 'fulfillment_status', 'next_action']) expect(out.payload).toHaveProperty(stage);
    expect(out.summary).toContain('payment_status awaiting_funds; payout none; supplier_settlement none; fulfillment_status pending');
    expect(out.summary).toContain(`pay exactly ${b.paid} USDC on ${b.chainId === '8453' ? 'Base' : 'Arbitrum'} (chainId ${b.chainId})`);
    expect(out.summary).toContain('to 0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd');
    expect(out.summary).toContain('by 2026-12-08T10:50:00.000Z');
  });

  it('gift_order_status shows the four stages and the claim URL, never a code', async () => {
    const { fn, calls } = router(ready);
    const out = await call('gift_order_status', { order_id: b.orderId.toUpperCase() }, fn);
    expect(calls[0]!.url).toBe(`${GIFT_ORIGIN}/v1/orders/${b.orderId}`);
    expect(out.payload).toEqual(ready(b));
    expect(out.payload.payout).toEqual({ status: 'completed', tx_hash: '0x' + '1'.repeat(64) });
    expect(out.payload.supplier_settlement).toEqual({ status: 'paid' });
    expect(out.summary).toContain('payment_status received; payout completed; supplier_settlement paid; fulfillment_status ready_to_claim');
    expect(out.summary).toContain(`https://gift.rozo.ai/claim-pk/${b.orderId}`);
    expect(out.summary).toMatch(/Only the original buyer can claim it there, with their Passkey/);
    expect(out.raw).not.toMatch(/"(code|pin|delivery)"/);
  });

  it('a processing order with unknown supplier settlement says wait', async () => {
    const { fn } = router(processing);
    const out = await call('gift_order_status', { order_id: b.orderId }, fn);
    expect(out.payload).toEqual(processing(b));
    expect(out.summary).toContain('supplier_settlement unknown');
    expect(out.summary).toMatch(/check again in about 15 seconds/);
  });
});

describe('gift_list_orders', () => {
  it('lists both brands, without the stored claim state', async () => {
    const { fn, calls } = router();
    const out = await call('gift_list_orders', {}, fn);
    expect(calls[0]!.url).toBe(`${GIFT_ORIGIN}/v1/orders`);
    expect(calls[0]!.method).toBe('GET');
    expect(out.payload).toEqual({ orders: BRANDS.map((b) => ({ ...ready(b), fulfillment_status: 'not_refreshed', next_action: { type: 'read_order_status' } })) });
    expect(out.summary).toMatch(/^2 order\(s\)/);
    expect(out.summary).toContain('Netflix');
    expect(out.summary).toContain('Steam');
  });
});

describe('credential handling', () => {
  it('forwards the credential from either header form as Authorization Bearer, and never echoes it', async () => {
    const forms: Record<string, string>[] = [{ 'x-rozo-gift-buyer-token': GB }, { authorization: `Bearer ${GB}` }];
    for (const headers of forms) {
      const { fn, calls } = router();
      const outs = [
        await call('gift_catalog_search', {}, fn, headers),
        await call('gift_product_detail', { product_id: 'netflix-usa' }, fn, headers),
        await call('gift_quote', { product_id: 'steam-usa', package_id: 'steam-usa<&>20', chainId: '42161', tokenSymbol: 'USDC' }, fn, headers),
        await call('gift_create_order', buy(BRANDS[0]!, 'key-00000001'), fn, headers),
        await call('gift_order_status', { order_id: BRANDS[1]!.orderId }, fn, headers),
        await call('gift_list_orders', {}, fn, headers),
      ];
      expect(calls).toHaveLength(6);
      for (const c of calls) {
        expect(c.headers.authorization).toBe(`Bearer ${GB}`);
        expect(c.url.startsWith(`${GIFT_ORIGIN}/v1/`)).toBe(true);
        expect(c.redirect).toBe('manual'); // workerd throws on 'error'
        expect(JSON.stringify(c.body ?? {})).not.toContain('gb_');
        expect(c.url).not.toContain('gb_');
      }
      for (const o of outs) {
        expect(o.isError).toBe(false);
        expect(o.raw).not.toContain(GB);
        expect(o.raw).not.toContain('gb_live_');
      }
    }
  });

  it('a credential reflected by the server is masked', async () => {
    const { fn } = fixed({ status: 401, json: { error: 'UNAUTHENTICATED', reason: `bad ${GB}` } });
    const out = await call('gift_list_orders', {}, fn);
    expect(out.payload.error.code).toBe('UNAUTHENTICATED');
    expect(out.raw).not.toContain(GB);
  });

  it('catalog tools work anonymously; buyer tools need a credential and make no call', async () => {
    const { fn, calls } = router();
    const cat = await call('gift_catalog_search', {}, fn, {});
    expect(cat.isError).toBe(false);
    expect(calls[0]!.headers.authorization).toBeUndefined();
    const det = await call('gift_product_detail', { product_id: 'steam-usa' }, fn, { authorization: `Bearer ${AK}` });
    expect(det.isError).toBe(false);
    expect(calls[1]!.headers.authorization).toBeUndefined();
    expect(calls).toHaveLength(2);
    for (const [name, args] of [
      ['gift_quote', { product_id: 'netflix-usa', package_id: 'netflix-usa<&>30', chainId: '8453', tokenSymbol: 'USDC' }],
      ['gift_create_order', buy(BRANDS[0]!, 'key-00000001')],
      ['gift_order_status', { order_id: BRANDS[0]!.orderId }],
      ['gift_list_orders', {}],
    ] as const) {
      const out = await call(name, args, fn, {});
      expect(out.isError).toBe(true);
      expect(out.payload.error.code).toBe('GIFT_CREDENTIAL_REQUIRED');
      expect(out.payload.error.message).toMatch(/https:\/\/rozo\.ai\/connect-agent, sign in with Rozo Wallet \(Passkey\).*must support custom request headers/);
      expect(out.payload.error.message).toMatch(/X-Rozo-Gift-Buyer-Token: gb_live_/);
    }
    expect(calls).toHaveLength(2);
  });

  it('anonymous catalog 401 (catalog not public) explains how to get a credential', async () => {
    const { fn } = fixed({ status: 401, json: { error: 'UNAUTHENTICATED' } });
    const out = await call('gift_catalog_search', {}, fn, {});
    expect(out.payload.error.code).toBe('GIFT_CREDENTIAL_REQUIRED');
    expect(out.payload.error.message).toMatch(/not public/);
  });

  it('a malformed credential is refused before any call', async () => {
    const { fn, calls } = router();
    for (const name of ['gift_catalog_search', 'gift_list_orders']) {
      const out = await call(name, {}, fn, { 'x-rozo-gift-buyer-token': 'gb_live_short' });
      expect(out.payload.error.code).toBe('GIFT_CREDENTIAL_MALFORMED');
    }
    expect(calls).toHaveLength(0);
  });

  it('ak_ and ac_ bearers still reach their own tools; a gb_ bearer reaches neither', async () => {
    const env: Env = { EXPOSE_X402_TOOLS: '1', EXPOSE_AGENT_CHECKOUT_TOOLS: '1', ...ON };
    const accepts = [{ scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0x' + '1'.repeat(40) }];
    const sign = { name: 'x402_sign', arguments: { accepts, budget: '1', idempotencyKey: '0f8fad5b-d9cb-469f-a165-70867728950e' } };

    // ak_ in Authorization + gift header: x402 gets ak_, gift gets gb_.
    const m1 = mockFetch((c) => (c.url.startsWith(X402_BASE) ? { status: 200, json: { paymentSignature: 'sig' } } : { status: 200, json: { orders: [] } }));
    const h1 = { authorization: `Bearer ${AK}`, 'x-rozo-gift-buyer-token': GB };
    const r1 = await handleMcp(mcpRequest('tools/call', sign, h1), m1.fn, env);
    expect(((await r1.json()) as any).result.isError).toBeFalsy();
    expect((await call('gift_list_orders', {}, m1.fn, h1, env)).isError).toBe(false);
    expect(m1.calls[0]!.headers.authorization).toBe(`Bearer ${AK}`);
    expect(m1.calls[1]!.headers.authorization).toBe(`Bearer ${GB}`);

    // ac_ in Authorization: Agent Checkout reads it; gift sees no credential.
    const m2 = mockFetch((c) => (c.url.startsWith(AC_BASE) ? { status: 200, json: { request: { spendRequestId: '0f8fad5b-d9cb-469f-a165-70867728950e', status: 'pending_approval' } } } : { status: 500, json: {} }));
    const r2 = await handleMcp(mcpRequest('tools/call', { name: 'agent_checkout_request_status', arguments: { spendRequestId: '0f8fad5b-d9cb-469f-a165-70867728950e' } }, { authorization: `Bearer ${AC}` }), m2.fn, env);
    expect(((await r2.json()) as any).result.isError).toBeFalsy();
    expect(m2.calls[0]!.headers.authorization).toBe(`Bearer ${AC}`);
    const g2 = await call('gift_list_orders', {}, m2.fn, { authorization: `Bearer ${AC}` }, env);
    expect(g2.payload.error.code).toBe('GIFT_CREDENTIAL_REQUIRED');
    expect(m2.calls).toHaveLength(1);

    // gb_ in Authorization: x402 has no key, Agent Checkout is not bound.
    const m3 = mockFetch(() => ({ status: 500, json: {} }));
    const r3 = await handleMcp(mcpRequest('tools/call', sign, { authorization: `Bearer ${GB}` }), m3.fn, env);
    expect(JSON.parse(((await r3.json()) as any).result.content[0].text).error.code).toBe('X402_NO_KEY');
    const r4 = await handleMcp(mcpRequest('tools/call', { name: 'agent_checkout_request_status', arguments: { spendRequestId: '0f8fad5b-d9cb-469f-a165-70867728950e' } }, { authorization: `Bearer ${GB}` }), m3.fn, env);
    expect(JSON.parse(((await r4.json()) as any).result.content[0].text).error.code).toBe('AC_NOT_BOUND');
    expect(m3.calls).toHaveLength(0);
  });
});

describe('errors', () => {
  const ORDER_ARGS = buy(BRANDS[0]!, 'same-key-0001');
  const QUOTE_ARGS = { product_id: 'netflix-usa', package_id: 'netflix-usa<&>30', chainId: '8453', tokenSymbol: 'USDC' };

  it.each([
    ['gift_list_orders', {}, 401, { error: 'UNAUTHENTICATED' }, {}],
    ['gift_order_status', { order_id: BRANDS[0]!.orderId }, 404, { error: 'NOT_FOUND' }, {}],
    ['gift_quote', { ...QUOTE_ARGS }, 422, { error: 'INPUT_REQUIRED', fields: ['package_id'], allowed: { package_id: ['netflix-usa<&>30', 'netflix-usa<&>60'] } }, { fields: ['package_id'], allowed: { package_id: ['netflix-usa<&>30', 'netflix-usa<&>60'] } }],
    ['gift_quote', QUOTE_ARGS, 422, { error: 'UNSUPPORTED_SOURCE', fields: ['source'], allowed: { '8453': ['USDC'], lightning: ['BTC'] } }, { fields: ['source'], allowed: { '8453': ['USDC'] } }],
    ['gift_create_order', ORDER_ARGS, 409, { error: 'IDEMPOTENCY_CONFLICT' }, { idempotency_key: 'same-key-0001' }],
    ['gift_create_order', ORDER_ARGS, 409, { error: 'QUOTE_ALREADY_ORDERED' }, {}],
    ['gift_create_order', ORDER_ARGS, 409, { error: 'REQUOTE_REQUIRED', reason: 'quote_expired' }, { reason: 'quote_expired' }],
    ['gift_create_order', ORDER_ARGS, 503, { error: 'PURCHASE_PAUSED', reason: 'funder_send_off' }, { reason: 'funder_send_off' }],
    ['gift_create_order', ORDER_ARGS, 422, { error: 'INPUT_REQUIRED', fields: ['Idempotency-Key'] }, { fields: ['Idempotency-Key'] }],
  ])('%s -> %i keeps the server code and fields', async (name, args, status, json, expected) => {
    const { fn, calls } = fixed({ status, json });
    const out = await call(name, args, fn);
    expect(out.isError).toBe(true);
    expect(out.payload.error.code).toBe((json as any).error);
    expect(out.payload.httpStatus).toBe(status);
    expect(out.payload).toMatchObject(expected);
    expect(out.summary.startsWith(`${(json as any).error}: `)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('429 keeps the code and exposes retry_after from Retry-After', async () => {
    const { fn, calls } = fixed({ status: 429, json: { error: 'RATE_LIMITED' }, headers: { 'retry-after': '30' } });
    const out = await call('gift_quote', QUOTE_ARGS, fn);
    expect(out.payload.error.code).toBe('RATE_LIMITED');
    expect(out.payload.retry_after).toBe(30);
    expect(out.payload.httpStatus).toBe(429);
    expect(calls).toHaveLength(1);
    const noBody = await call('gift_list_orders', {}, fixed({ status: 429, text: 'slow down', headers: { 'retry-after': '7' } }).fn);
    expect(noBody.payload.error.code).toBe('RATE_LIMITED');
    expect(noBody.payload.retry_after).toBe(7);
  });

  it('the dark API (plain text 404) is GIFT_NOT_AVAILABLE on every tool', async () => {
    const { fn } = fixed({ status: 404, text: 'Not Found' });
    const cases: [string, unknown][] = [
      ['gift_catalog_search', {}], ['gift_product_detail', { product_id: 'steam-usa' }], ['gift_quote', QUOTE_ARGS],
      ['gift_create_order', ORDER_ARGS], ['gift_order_status', { order_id: BRANDS[1]!.orderId }], ['gift_list_orders', {}],
    ];
    for (const [name, args] of cases) {
      const out = await call(name, args, fn);
      expect(out.isError).toBe(true);
      expect(out.payload.error.code).toBe('GIFT_NOT_AVAILABLE');
      expect(out.payload.httpStatus).toBe(404);
    }
  });

  it('an unclear order POST outcome is OUTCOME_UNKNOWN with the same key, never retried', async () => {
    for (const r of [{ status: 500, json: { error: 'INTERNAL' } }, { status: 502, text: 'bad gateway' }, 'throw', { status: 201, text: 'not json' }] as Reply[]) {
      const { fn, calls } = fixed(r);
      const out = await call('gift_create_order', ORDER_ARGS, fn);
      expect(out.payload.error.code).toBe('OUTCOME_UNKNOWN');
      expect(out.payload.idempotency_key).toBe('same-key-0001');
      expect(out.payload.error.message).toMatch(/SAME idempotency_key/);
      expect(calls).toHaveLength(1);
    }
  });

  it('bad input is refused locally without a call', async () => {
    const { fn, calls } = router();
    expect((await call('gift_create_order', { ...buy(BRANDS[0]!, 'key-00000001'), quote_id: 'not-a-uuid' }, fn)).payload.error.code).toBe('BAD_VALUE');
    expect((await call('gift_create_order', buy(BRANDS[0]!, 'short'), fn)).payload.error.code).toBe('BAD_VALUE');
    expect((await call('gift_create_order', buy(BRANDS[0]!, 'has space here'), fn)).payload.error.code).toBe('BAD_VALUE');
    expect((await call('gift_order_status', { order_id: '../catalog' }, fn)).payload.error.code).toBe('BAD_VALUE');
    expect((await call('gift_product_detail', { product_id: '../orders' }, fn)).payload.error.code).toBe('BAD_VALUE');
    expect((await call('gift_catalog_search', { country: 'U' }, fn)).payload.error.code).toBe('BAD_VALUE');
    expect(calls).toHaveLength(0);
  });

  it('an indicative quote is shown as not orderable', async () => {
    const { fn } = fixed({ status: 200, json: quote(BRANDS[0]!, 'indicative') });
    const out = await call('gift_quote', QUOTE_ARGS, fn);
    expect(out.isError).toBe(false);
    expect(out.payload.status).toBe('indicative');
    expect(out.summary).toMatch(/Indicative only .*reason purchase_paused.*cannot be ordered/);
  });

  it('a retried order (200) returns the original order, without its stored payment instruction', async () => {
    const { fn } = fixed({ status: 200, json: unpaid(BRANDS[1]!) });
    const out = await call('gift_create_order', buy(BRANDS[1]!, 'web-key-0001'), fn);
    expect(out.payload).toEqual(stored(unpaid(BRANDS[1]!)));
    expect(out.summary).toMatch(/gift_order_status with this order_id.*If the user has already sent a payment, do NOT pay again.*existing order for this quote/);
    expect(out.raw).not.toMatch(/pay exactly|receiverAddress|0xcdcd/);
  });
});

describe('defensive strip', () => {
  it('keeps documented fields only: card material, delivery objects and unknown fields are gone', async () => {
    const leaky = {
      ...ready(BRANDS[0]!),
      code: 'XXXX-SECRET-CODE', pin: '1234',
      delivery: { code: 'Y', url: 'https://x' },
      next_action: { type: 'open_owner_claim_page', url: `https://gift.rozo.ai/claim-pk/${BRANDS[0]!.orderId}`, pin: '9999' },
      extra: [{ Code: 'ABCD-EFGH', PIN: '5555', keep: 1 }],
      claim: { card: { code: 'CLAIM-CODE-1' }, status: 'ready' },
      secret_bits: { redemption_code: 'R-1', card_code: 'C-1', claim_code: 'K-1', ack_token: 'T-1', secret: 'S-1', label: 'x' },
    };
    const { fn } = fixed({ status: 200, json: leaky });
    const out = await call('gift_order_status', { order_id: BRANDS[0]!.orderId }, fn);
    for (const v of ['XXXX-SECRET-CODE', '1234"', '9999', 'ABCD-EFGH', '5555', 'CLAIM-CODE-1', 'R-1', 'C-1', 'K-1', 'T-1', 'S-1', '"Y"']) expect(out.raw).not.toContain(v);
    expect(out.raw).not.toMatch(/"(pin|PIN|delivery|code|Code)"/);
    expect(out.payload).toEqual(ready(BRANDS[0]!));
  });

  it('keeps legitimate code fields: error codes, product and currency codes', () => {
    expect(scrub({ error: { code: 'UNSUPPORTED_CHAIN' } })).toEqual({ error: { code: 'UNSUPPORTED_CHAIN' } });
    expect(scrub({ error: 'INPUT_REQUIRED', fields: ['code'] })).toEqual({ error: 'INPUT_REQUIRED', fields: ['code'] });
    expect(scrub({ product: { code: 'STEAM_US', name: 'Steam' } })).toEqual({ product: { code: 'STEAM_US', name: 'Steam' } });
    expect(scrub({ items: [{ code: 'NETFLIX_US' }], currency: { code: 'USD' } })).toEqual({ items: [{ code: 'NETFLIX_US' }], currency: { code: 'USD' } });
    expect(scrub({ card: { code: 'ABCD-EFGH', pin: '1234', brand: 'Steam' } })).toEqual({ card: { brand: 'Steam' } });
    expect(scrub({ a: { delivery: { code: 'X', link: 'y' }, b: 2 } })).toEqual({ a: { b: 2 } });
    expect(scrub({ claim: { code: 'X', status: 'ok' } })).toEqual({ claim: { status: 'ok' } });
  });

  it('unknown fields next to documented ones are dropped in errors and catalog items', async () => {
    const err = await call('gift_quote', { product_id: 'steam-usa', package_id: 'steam-usa<&>20', chainId: '1', tokenSymbol: 'USDT' }, fixed({ status: 422, json: { error: 'UNSUPPORTED_SOURCE', code: 'X1', allowed: { '8453': ['USDC'], note: ['ABCD-EFGH'] } } }).fn);
    expect(err.payload.error.code).toBe('UNSUPPORTED_SOURCE');
    expect(err.payload.allowed).toEqual({ '8453': ['USDC'] });
    expect(err.raw).not.toMatch(/ABCD-EFGH|X1/);
    const cat = await call('gift_catalog_search', {}, fixed({ status: 200, json: { items: [{ ...catalogItem('steam-usa', 'Steam'), code: 'STEAM_US' }] } }).fn);
    expect(cat.payload).toEqual({ items: [catalogItem('steam-usa', 'Steam')] });
  });
});

describe('idempotency_key that looks like a credential', () => {
  it('is refused before any call and never echoed', async () => {
    const { fn, calls } = router();
    const bad = [GB, GB2, AK, AC, GB.toUpperCase(), `x-${GB}`, `key-ac_${'a'.repeat(10)}`];
    for (const k of bad) {
      const out = await call('gift_create_order', buy(BRANDS[0]!, k), fn);
      expect(out.isError).toBe(true);
      expect(out.payload.error.code).toBe(k.startsWith('key-') ? 'BAD_VALUE' : 'GIFT_ARGUMENTS_REFUSED');
      expect(out.payload.idempotency_key).toBeUndefined();
      expect(out.raw).not.toContain(k);
      expect(out.raw).not.toMatch(/gb_live_[A-Za-z0-9_-]{8}/i);
    }
    expect(calls).toHaveLength(0);
    // A UUID still works.
    const ok = await call('gift_create_order', buy(BRANDS[0]!, '3b241101-e2bb-4255-8caf-4136c566a962'), fn);
    expect(ok.isError).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('every result is masked at the output boundary, text and structuredContent', async () => {
    const leak = (s: string) => ({ ...unpaid(BRANDS[1]!), brand: s, case_reason: `see ${s}` });
    for (const s of [GB, GB2, AK, AC]) {
      const ok = await call('gift_order_status', { order_id: BRANDS[1]!.orderId }, fixed({ status: 200, json: leak(s) }).fn);
      expect(ok.raw).not.toContain(s);
      expect(ok.summary).not.toContain(s);
      expect(JSON.stringify(ok.payload)).not.toContain(s);
      expect(ok.payload.brand).toMatch(/^(gb|ak|ac)_<redacted>$/);
      const err = await call('gift_create_order', buy(BRANDS[1]!, 'key-00000002'), fixed({ status: 409, json: { error: 'REQUOTE_REQUIRED', reason: s } }).fn);
      expect(err.raw).not.toContain(s);
      expect(err.payload.reason).toBeUndefined();
      expect(err.payload.idempotency_key).toBe('key-00000002');
    }
  });
});

describe('output boundary', () => {
  it('masks an echoed credential-shaped key in summary, JSON text and structuredContent', () => {
    for (const s of [GB, GB2, AK, AC]) {
      const r = result(`OUTCOME_UNKNOWN: retry with ${s}`, { error: { code: 'OUTCOME_UNKNOWN', message: 'x' }, idempotency_key: s }, true);
      expect(JSON.stringify(r)).not.toContain(s);
      expect(r.content[0]!.text).toMatch(/_<redacted>$/);
      expect(r.structuredContent.idempotency_key).toMatch(/^(gb|ak|ac)_<redacted>$/);
      expect((r.structuredContent.error as any).code).toBe('OUTCOME_UNKNOWN');
    }
    // Help text that only names the prefix is left readable.
    expect(result('set X-Rozo-Gift-Buyer-Token: gb_live_...', {}).content[0]!.text).toContain('gb_live_...');
  });

  it('finds a credential glued after an underscore, a letter or a digit, in text and structuredContent', async () => {
    const forms = (s: string) => [`see ${s}.`, `token:${s}`, `(${s})`];
    for (const s of [GB, AC, AK]) {
      for (const glued of [...forms(s), `buyer_token_${s}`, `x${s}`, `9${s}`, `-${s}`, `${s}_x`]) {
        expect(maskCredentials(glued)).not.toContain(s);
        expect(maskCredentials(glued)).toContain(`${s.slice(0, 2)}_<redacted>`);
        const err = await call('gift_list_orders', {}, fixed({ status: 409, json: { error: 'REQUOTE_REQUIRED', reason: glued } }).fn);
        expect(err.raw).not.toContain(s);
        expect(err.payload.reason).toBeUndefined();
        const ok = await call('gift_order_status', { order_id: BRANDS[0]!.orderId }, fixed({ status: 200, json: { ...unpaid(BRANDS[0]!), brand: glued } }).fn);
        expect(ok.raw).not.toContain(s);
        expect(ok.summary).not.toContain(s);
        expect(ok.payload.brand).toBe(maskCredentials(glued));
      }
    }
  });

  it('leaves shorter look-alikes, ids, hashes and addresses unchanged', async () => {
    const url = `https://gift.rozo.ai/claim-pk/${BRANDS[1]!.orderId}`;
    const order = {
      ...ready(BRANDS[1]!),
      next_action: { type: 'open_owner_claim_page', url },
      payout: { status: 'completed', tx_hash: '0x9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0' },
      brand: 'gb_live_short ac_live_short ac_summer2026 ak_short',
    };
    const out = await call('gift_order_status', { order_id: BRANDS[1]!.orderId }, fixed({ status: 200, json: order }).fn);
    expect(out.payload).toEqual(order);
    expect(out.summary).toContain(url);
    expect(out.summary).toContain(BRANDS[1]!.orderId);
    for (const v of ['ac_summer2026', BRANDS[1]!.orderId, '9ca1bdd2-139a-4960-86c8-023134987fa2', '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd']) {
      expect(maskCredentials(v)).toBe(v);
    }
  });
});

describe('web session token is refused by design', () => {
  const JWS = 'eyJhbGciOiJFZERTQSJ9.eyJhdWQiOiJnaWZ0LWNhcmRzIn0.c2lnbmF0dXJl';
  it('in the dedicated header: malformed, explained, no Router call', async () => {
    const { fn, calls } = router();
    for (const v of [JWS, `Bearer ${JWS}`]) {
      const out = await call('gift_list_orders', {}, fn, { 'x-rozo-gift-buyer-token': v });
      expect(out.payload.error.code).toBe('GIFT_CREDENTIAL_MALFORMED');
      expect(out.payload.error.message).toMatch(/Only a delegation credential \(gb_live_\.\.\.\) works here/);
      expect(out.payload.error.message).toMatch(/one single request and expires within 60 seconds/);
      expect(out.raw).not.toContain(JWS);
    }
    expect(calls).toHaveLength(0);
  });

  it('in Authorization: not a gift credential; buyer tools explain and make no call', async () => {
    const { fn, calls } = router();
    const out = await call('gift_quote', { product_id: 'netflix-usa', package_id: 'netflix-usa<&>30', chainId: '8453', tokenSymbol: 'USDC' }, fn, { authorization: `Bearer ${JWS}` });
    expect(out.payload.error.code).toBe('GIFT_CREDENTIAL_REQUIRED');
    expect(out.payload.error.message).toMatch(/web session token itself cannot be used here/);
    expect(calls).toHaveLength(0);
  });
});

describe('current purchase API: ids, custom amounts, quota errors, descriptions', () => {
  const RANGE = { min: '15', max: '250', step: '5', currency: 'USD' };
  const openaiSchema = (range: any, id = 'openai-usa') => {
    const base = schemaFor(id, ['openai-usa<&>10', 'openai-usa<&>20']);
    if (!range) return base;
    const face_amount = { type: 'string', 'x-minimum': range.min, 'x-maximum': range.max, 'x-step': range.step, 'x-step-origin': range.min };
    return { ...base, required: ['product_id', 'source'], oneOf: [{ required: ['package_id'] }, { required: ['face_amount'] }], properties: { ...base.properties, face_amount } };
  };
  const openai = (range: unknown = RANGE) => ({
    ...catalogItem('openai-usa', 'OpenAI (US only)'),
    packages: [{ package_id: 'openai-usa<&>10', face_amount: '10' }, { package_id: 'openai-usa<&>20', face_amount: '20' }],
    ...(range ? { range } : {}),
    purchase_schema: openaiSchema(range),
  });
  const customQuote = { ...quote(BRANDS[0]!), product_id: 'openai-usa', package_id: null, amount_type: 'custom', face: { amount: '25', currency: 'USD' }, total: { amount: '25', currency: 'USDC' } };
  const SRC = { chainId: '8453', tokenSymbol: 'USDC' };
  const ARGS = { product_id: 'openai-usa', face_amount: '25', ...SRC };
  const shop = (detailReply: Reply, quoteReply: Reply = { status: 200, json: customQuote }) => mockFetch((c) => (c.method === 'GET' ? detailReply : quoteReply));
  const posts = (calls: Call[]) => calls.filter((c) => c.method === 'POST');

  it('product ids follow the Router rule: up to 128 chars, underscore allowed', async () => {
    for (const id of ['a_b-c1', '1' + 'x'.repeat(127)]) {
      const { fn, calls } = fixed({ status: 200, json: { ...openai(), product_id: id, purchase_schema: openaiSchema(RANGE, id) } });
      const out = await call('gift_product_detail', { product_id: id }, fn);
      expect(out.isError).toBe(false);
      expect(out.summary).toContain(id);
      expect(calls[0]!.url).toBe(`${GIFT_ORIGIN}/v1/catalog/${id}`);
    }
    const { fn, calls } = router();
    for (const id of ['_a', '-a', 'Netflix', 'a b', 'a/b', '']) {
      expect((await call('gift_product_detail', { product_id: id }, fn)).payload.error.code).toBe('BAD_VALUE');
      expect((await call('gift_quote', { ...ARGS, product_id: id }, fn)).payload.error.code).toBe('BAD_VALUE');
    }
    expect((await call('gift_product_detail', { product_id: 'x'.repeat(129) }, fn)).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('gift_product_detail shows the custom range', async () => {
    const out = await call('gift_product_detail', { product_id: 'openai-usa' }, fixed({ status: 200, json: openai() }).fn);
    expect(out.payload).toEqual(openai());
    expect(out.summary).toContain('Custom face_amount from 15 to 250 USD in steps of 5');
  });

  it('gift_product_detail refuses a range that is incomplete, contradictory or not in the schema', async () => {
    const changed = (change: (d: any) => void) => {
      const d: any = structuredClone(openai());
      change(d);
      return d;
    };
    for (const d of [
      ...[{}, null, { ...RANGE, min: undefined }, { ...RANGE, max: 250 }, { ...RANGE, step: '0' }, { ...RANGE, min: '0' }, { ...RANGE, min: '300' }, { ...RANGE, currency: 'EUR' }, { ...RANGE, currency: undefined }, { ...RANGE, max: '200' }]
        .map((range) => changed((x) => (x.range = range))),
      changed((x) => delete x.range), changed((x) => delete x.purchase_schema.properties.face_amount),
    ]) {
      const out = await call('gift_product_detail', { product_id: 'openai-usa' }, fixed({ status: 200, json: d }).fn);
      expect(out.payload, JSON.stringify(d.range)).toEqual({ error: { code: 'PRODUCT_INCOMPLETE', message: expect.any(String) } });
    }
    // A product sold only by range has no package and is complete.
    const only = changed((x) => { x.packages = []; x.purchase_schema.properties.package_id.enum = []; });
    const out = await call('gift_product_detail', { product_id: 'openai-usa' }, fixed({ status: 200, json: only }).fn);
    expect(out.summary).toMatch(/Packages: none\. Custom face_amount from 15 to 250 USD in steps of 5\. Use purchase_schema .* then gift_quote\.$/);
  });

  it('an incomplete purchase schema is refused by gift_product_detail and, before any quote is requested, by gift_quote', async () => {
    const changes: ((p: any) => void)[] = [
      (p) => { for (const key of Object.keys(p)) delete p[key]; },
      (p) => delete p.product_id, (p) => (p.product_id.const = 'steam-usa'), (p) => delete p.package_id, (p) => p.package_id.enum.pop(),
      (p) => delete p.face_amount, (p) => (p.face_amount['x-maximum'] = '500'), (p) => delete p.source, (p) => delete p.source['x-allowed-pairs'], (p) => delete p.source.properties.chainId,
    ];
    for (const change of changes) {
      const d: any = structuredClone(openai());
      change(d.purchase_schema.properties);
      const { fn, calls } = shop({ status: 200, json: d });
      for (const [tool, args] of [['gift_product_detail', { product_id: 'openai-usa' }], ['gift_quote', ARGS]] as const) {
        expect((await call(tool, args, fn)).payload.error.code, `${tool} ${JSON.stringify(d.purchase_schema)}`).toBe('PRODUCT_INCOMPLETE');
      }
      expect(calls.map((c) => c.method)).toEqual(['GET', 'GET']);
    }
  });

  it('gift_quote sends face_amount instead of package_id, unchanged', async () => {
    for (const face_amount of ['25', '25.00']) {
      const { fn, calls } = shop({ status: 200, json: openai() });
      const out = await call('gift_quote', { ...ARGS, face_amount }, fn);
      expect(out.isError).toBe(false);
      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${GIFT_ORIGIN}/v1/catalog/openai-usa`, `POST ${GIFT_ORIGIN}/v1/quotes`]);
      expect(calls[1]!.body).toEqual({ product_id: 'openai-usa', face_amount, source: SRC });
      expect(out.payload).toEqual(shown(customQuote));
      expect(out.summary).toContain('Quote for openai-usa custom amount: face 25 USD');
    }
  });

  it('an order for a custom amount is summarized without a package', async () => {
    const order = { ...unpaid(BRANDS[0]!), package_id: null, amount_type: 'custom' };
    const out = await call('gift_order_status', { order_id: BRANDS[0]!.orderId }, fixed({ status: 200, json: order }).fn);
    expect(out.summary).toContain('(Netflix custom amount, face 30 USD');
  });

  it('refuses an amount outside min and max without a quote; a package value passes', async () => {
    for (const face_amount of ['14.99', '250.01', '5']) {
      const { fn, calls } = shop({ status: 200, json: openai() });
      const out = await call('gift_quote', { ...ARGS, face_amount }, fn);
      expect(out.payload.error.code).toBe('BAD_VALUE');
      expect(out.payload.error.message).toContain('from 15 to 250 USD in steps of 5');
      expect(out.payload.range).toEqual(RANGE);
      expect(posts(calls)).toHaveLength(0);
    }
    for (const face_amount of ['10', '15', '250']) {
      const { fn, calls } = shop({ status: 200, json: openai() });
      await call('gift_quote', { ...ARGS, face_amount }, fn);
      expect(posts(calls)).toHaveLength(1);
    }
  });

  it('a product detail that does not confirm the product and amount stops before the quote', async () => {
    for (const [d, code] of [
      ['throw', 'OUTCOME_UNKNOWN'], [{ status: 500, text: 'x' }, 'OUTCOME_UNKNOWN'], [{ status: 302, text: '' }, 'OUTCOME_UNKNOWN'], [{ status: 404, json: { error: 'NOT_FOUND' } }, 'NOT_FOUND'],
      [{ status: 200, json: null }, 'OUTCOME_UNKNOWN'], [{ status: 200, text: 'x' }, 'OUTCOME_UNKNOWN'], [{ status: 200, json: { ...openai(), packages: undefined } }, 'OUTCOME_UNKNOWN'],
      [{ status: 200, json: { ...openai(), product_id: 'steam-usa' } }, 'PRODUCT_MISMATCH'], [{ status: 200, json: { ...openai(), product_id: undefined } }, 'PRODUCT_MISMATCH'],
      [{ status: 200, json: openai(null) }, 'BAD_VALUE'], [{ status: 200, json: openai({ ...RANGE, max: 250 }) }, 'PRODUCT_INCOMPLETE'], [{ status: 200, json: openai({}) }, 'PRODUCT_INCOMPLETE'],
    ] as [Reply, string][]) {
      const { fn, calls } = shop(d);
      const out = await call('gift_quote', ARGS, fn);
      expect(out.payload.error.code, JSON.stringify(d)).toBe(code);
      expect(calls.map((c) => c.method)).toEqual(['GET']);
      if (code === 'BAD_VALUE') {
        expect(out.payload.error.message).toMatch(/does not take a custom amount.*No quote was requested/);
        expect(out.payload.allowed).toEqual({ face_amount: ['10', '20'] });
      }
    }
    // Without a range, the amount of a package is still confirmed.
    const { fn, calls } = shop({ status: 200, json: openai(null) });
    await call('gift_quote', { ...ARGS, face_amount: '20.00' }, fn);
    expect(posts(calls)).toHaveLength(1);
  });

  it('explains the Router reason when it refuses the amount', async () => {
    for (const [reason, text] of [['no_range', /does not take a custom amount/], ['below_min', /below the minimum/], ['above_max', /above the maximum/], ['off_grid', /counted from x-step-origin.*or from min when it names none.*gift_product_detail again/], ['format', /plain positive decimal/]] as const) {
      const { fn } = shop({ status: 200, json: openai() }, { status: 422, json: { error: 'INPUT_REQUIRED', fields: ['face_amount'], reason, allowed: { face_amount: ['10', '20'] } } });
      const out = await call('gift_quote', ARGS, fn);
      expect(out.payload.error.message).toMatch(text);
      expect(out.payload).toMatchObject({ reason, allowed: { face_amount: ['10', '20'] } });
    }
    // Custom amounts off at the Router: face_amount is unknown there and package_id is missing.
    const off = shop({ status: 200, json: openai() }, { status: 422, json: { error: 'INPUT_REQUIRED', fields: ['package_id'] } });
    expect((await call('gift_quote', ARGS, off.fn)).payload.error.message).toMatch(/custom amounts are not accepted right now/);
  });

  it('a 401 or 429 on the range check stops before the quote', async () => {
    for (const [status, error] of [[401, 'UNAUTHENTICATED'], [429, 'RATE_LIMITED']] as const) {
      const { fn, calls } = shop({ status, json: { error } });
      expect((await call('gift_quote', ARGS, fn)).payload.error.code).toBe(error);
      expect(posts(calls)).toHaveLength(0);
    }
  });

  it('needs exactly one of package_id and face_amount, and a plain amount', async () => {
    const { fn, calls } = router();
    const { face_amount: _omit, ...none } = ARGS;
    for (const args of [none, { ...ARGS, package_id: 'openai-usa<&>20' }, { ...none, package_id: 'openai-usa<&>20', face_amount: '' }, { ...ARGS, package_id: '' }]) {
      const out = await call('gift_quote', args, fn);
      expect(out.payload.error).toEqual({ code: 'BAD_VALUE', message: 'Send exactly one of package_id and face_amount.' });
    }
    for (const package_id of ['', ' ']) {
      expect((await call('gift_quote', { ...none, package_id }, fn)).payload.error).toEqual({ code: 'BAD_VALUE', message: expect.stringMatching(/package_id must not be empty/) });
    }
    for (const face_amount of ['', '0', '0.00', '-5', '1e3', '25.001', '25.000000000000001', '$25', '025', ' 25', '25.', '.5']) {
      expect((await call('gift_quote', { ...ARGS, face_amount }, fn)).payload.error.message).toMatch(/plain positive decimal/);
    }
    for (const face_amount of [25, 0, 25.000000000000001]) {
      const res = await handleMcp(mcpRequest('tools/call', { name: 'gift_quote', arguments: { ...ARGS, face_amount } }, HDR), fn, ON);
      const raw = await res.text();
      expect(JSON.parse(raw).result.isError).toBe(true);
      expect(raw).toMatch(/face_amount must be a decimal string such as/);
    }
    expect(calls).toHaveLength(0);
  });

  const LEAK = 'Your code is ABCD-EFGH-1234';
  const POSTS = [
    ['gift_quote', { product_id: 'netflix-usa', package_id: 'netflix-usa<&>30', ...SRC }],
    ['gift_create_order', buy(BRANDS[0]!, 'key-00000001')],
  ] as const;

  it.each(POSTS)('%s: DELEGATION_QUOTA_REACHED has a fixed text and the wait, once', async (name, args) => {
    const { fn, calls } = fixed({ status: 429, json: { error: 'DELEGATION_QUOTA_REACHED', reason: 'daily_order_limit', message: LEAK }, headers: { 'retry-after': '3600' } });
    const out = await call(name, args, fn);
    expect(out.payload.error).toEqual({
      code: 'DELEGATION_QUOTA_REACHED',
      message: 'Gift card purchases through connected assistants have reached today\'s limit, which resets at 00:00 UTC. The user can also buy on the Rozo website. Wait 3600 seconds before trying again.',
    });
    expect(out.payload).toMatchObject({ reason: 'daily_order_limit', retry_after: 3600, httpStatus: 429 });
    expect(out.raw).not.toContain('ABCD-EFGH');
    expect(calls).toHaveLength(1);
  });

  it.each(POSTS)('%s: PURCHASE_PAUSED delegation_quota_unconfigured says the channel is closed, once', async (name, args) => {
    const { fn, calls } = fixed({ status: 503, json: { error: 'PURCHASE_PAUSED', reason: 'delegation_quota_unconfigured', message: LEAK } });
    const out = await call(name, args, fn);
    expect(out.payload.error).toEqual({ code: 'PURCHASE_PAUSED', message: 'Gift card purchases through connected assistants are not open right now. The user can buy on the Rozo website.' });
    expect(out.payload.reason).toBe('delegation_quota_unconfigured');
    expect(out.raw).not.toContain('ABCD-EFGH');
    expect(calls).toHaveLength(1);
  });

  it('a Router message, an unknown error code, a code-like reason and a bad Retry-After are never shown', async () => {
    const bodies = [{ error: 'REQUOTE_REQUIRED', message: LEAK, reason: 'ABCD-EFGH' }, { error: 'ABCD1234EFGH' }, { error: 'REQUOTE_REQUIRED', reason: 'abcd1234efgh' }, { error: LEAK }];
    for (const json of bodies) {
      const out = await call('gift_list_orders', {}, fixed({ status: 409, json }).fn);
      expect(out.isError).toBe(true);
      expect(out.raw).not.toMatch(/ABCD|abcd1234/);
    }
    for (const h of ['soon', '12abc', '-1', '1.5']) {
      const out = await call('gift_list_orders', {}, fixed({ status: 429, json: { error: 'RATE_LIMITED', retry_after: 'ABCD' }, headers: { 'retry-after': h } }).fn);
      expect(out.payload.error.message).toBe('Too many requests. Wait before trying again.');
      expect(out.payload.retry_after).toBeNull();
    }
  });

  it('RATE_LIMITED repeats Retry-After in the message', async () => {
    const out = await call('gift_list_orders', {}, fixed({ status: 429, json: { error: 'RATE_LIMITED' }, headers: { 'retry-after': '60' } }).fn);
    expect(out.payload.error.message).toBe('Too many requests. Wait 60 seconds before trying again.');
  });

  it('gift_product_detail without a credential returns the help text when the catalog is not public', async () => {
    const { fn, calls } = fixed({ status: 401, json: { error: 'UNAUTHENTICATED' } });
    const out = await call('gift_product_detail', { product_id: 'netflix-usa' }, fn, {});
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(out.payload.error.code).toBe('GIFT_CREDENTIAL_REQUIRED');
    expect(out.payload.error.message).toMatch(/not public/);
    expect(out.payload.error.message).toMatch(/"Connect an agent" panel/);
    expect(out.payload.error.message).toMatch(/never be pasted into the chat/);
    expect(out.payload.error.message).toMatch(/the buyer claims card codes on https:\/\/gift\.rozo\.ai with their Passkey/);
  });

  it('descriptions are product-neutral and warn against speculative quotes; so do the instructions', async () => {
    const { fn } = router();
    const tools = (await list(ON, fn)).filter((t) => String(t.name).startsWith('gift_'));
    expect(JSON.stringify(tools)).not.toMatch(/GrabFood|Steam/i);
    expect(tools.find((t) => t.name === 'gift_catalog_search').description).toMatch(/for example Netflix or OpenAI\/ChatGPT in the US/);
    const q = tools.find((t) => t.name === 'gift_quote');
    expect(q.description).toMatch(/reserves a real supplier invoice/);
    expect(q.description).toMatch(/Never quote speculatively/);
    expect(q.inputSchema.required.sort()).toEqual(['chainId', 'product_id', 'tokenSymbol']);
    const res = await handleMcp(mcpRequest('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }), fn, ON);
    expect(((await res.json()) as any).result.instructions).toMatch(/never quote speculatively/);
  });
});

describe('summaries never lead to a wrong payment', () => {
  const b = BRANDS[0]!;
  const payOrder = (payment: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    ...unpaid(b), ...extra, next_action: { type: 'pay', payment: { ...unpaid(b).next_action.payment, ...payment }, pay_by: '2026-12-08T10:50:00.000Z' },
  });
  const status = async (order: unknown) => call('gift_order_status', { order_id: b.orderId, ...confirmedFor(order) }, fixed({ status: 200, json: order }).fn);
  const INVOICE = 'lnbc310u1' + 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'.repeat(20); // synthetic, 649 chars

  it('shows a long memo complete', async () => {
    const memo = 'm'.repeat(200);
    expect((await status(payOrder({ memo }))).summary).toContain(` with memo ${memo} by `);
  });

  const refuse = async (order: any, reason: string, text: RegExp) => {
    const outs = [
      await status(order),
      await call('gift_create_order', buy(b, 'key-00000001'), fixed({ status: 201, json: order }).fn),
      await call('gift_list_orders', {}, fixed({ status: 200, json: { orders: [order] } }).fn),
    ];
    for (const out of outs) {
      const o = out.payload.orders ? out.payload.orders[0] : out.payload;
      if (out.payload.orders && ['expired', 'window_closing', 'not_awaiting_payment', 'chain_not_offered_here'].includes(reason)) {
        // A stored state may be out of date, so the list only sends the caller to gift_order_status.
        expect(o).toMatchObject({ payment_status: 'not_refreshed', next_action: { type: 'read_order_status' } });
        expect(out.raw).not.toMatch(/pay exactly|receiverAddress|expired|awaiting_funds|gift_quote|on the page where/);
        continue;
      }
      expect(o.next_action).toEqual({ type: 'do_not_pay', reason });
      expect(out.summary).toMatch(/do NOT pay|Do NOT pay again/);
      expect(out.summary).toMatch(text);
      expect(out.raw).not.toMatch(/pay exactly|receiverAddress|0xcdcd|pay_by/);
    }
  };

  it.each([
    [{ payment_status: 'received', fulfillment_status: 'processing' }, 'payment_received', /already received/],
    [{ payment_status: 'received' }, 'payment_received', /already received/],
    [{ paid: { amount: '1', currency: 'USDC' } }, 'payment_received', /already received/],
    [{ payment_status: 'review_required', fulfillment_status: 'review_required' }, 'under_review', /manual review/],
    [{ fulfillment_status: 'review_required' }, 'under_review', /manual review/],
    [{ payment_status: 'expired' }, 'expired', /payment window of this order has passed/],
    [{ payment_detected: true }, 'payment_detected', /funds were already seen/],
    [{ payment_detected: 'yes' }, 'payment_detected', /funds were already seen/],
    ...['processing', 'ready_to_claim', 'completed'].map((f) => [{ fulfillment_status: f }, 'not_awaiting_payment', /not waiting for a payment/]),
    ...['started', 'completed'].map((x) => [{ payout: { status: x } }, 'not_awaiting_payment', /not waiting for a payment/]),
    ...['paying', 'paid', 'unknown'].map((x) => [{ supplier_settlement: { status: x } }, 'not_awaiting_payment', /not waiting for a payment/]),
    [{ payment_status: 'something_new' }, 'not_awaiting_payment', /not waiting for a payment/],
    [{ payment_status: undefined }, 'not_awaiting_payment', /not waiting for a payment/],
  ] as [Record<string, unknown>, string, RegExp][])('an order that is not awaiting payment shows no instruction: %j', async (extra, reason, text) => {
    await refuse(payOrder({}, extra), reason, text);
  });

  it.each([
    // An amount that is not an exact decimal string.
    { amount: 30.86 }, { amount: 30 }, { amount: null }, { amount: undefined }, { amount: '' }, { amount: '0' }, { amount: '0.00' }, { amount: '1e3' }, { amount: '-1' }, { amount: '1,5' }, { amount: ' 1' }, { amount: '01' }, { amount: '1.' },
    // A memo that is present but not usable.
    { memo: 0 }, { memo: 12345678 }, { memo: null }, { memo: '' }, { memo: false }, { memo: AK }, { memo: `a${GB}` }, { memo: 'a\u200bb' },
    // Destination, chain and token.
    { receiverAddress: AK }, { receiverAddress: `UQ${AC}xyz` }, { receiverAddress: '' }, { receiverAddress: undefined }, { tokenAddress: AK }, { tokenAddress: `x${GB}` }, { tokenAddress: undefined },
    { chainId: 8453 }, { chainId: undefined }, { tokenSymbol: 'US DC' }, { rozoPaymentId: undefined }, { decimals: '6' },
    // A field this server does not know may matter for the payment.
    { receiverAddressContract: 'C1', receiverMemoContract: 'memo_1' }, { stellarWallet: true }, { comment: 'x' },
  ] as Record<string, unknown>[])('an invalid payment field shows no instruction: %j', async (p) => {
    await refuse(payOrder(p), 'instruction_invalid', /incomplete or cannot be shown exactly/);
  });

  it('an instruction on a chain that is not offered is not shown, with or without a memo', async () => {
    const ln = { chainId: 'lightning', tokenSymbol: 'BTC', tokenAddress: '', amount: '0.00031', receiverAddress: INVOICE };
    const G = `G${'A'.repeat(55)}`;
    for (const p of [
      ln, { ...ln, chainId: 'Lightning' }, { chainId: '1500', receiverAddress: G }, { chainId: '1500', tokenSymbol: 'XLM', tokenAddress: '', receiverAddress: G },
      { chainId: '1600', tokenSymbol: 'USDT' }, { chainId: '9133', tokenSymbol: 'ZEC', tokenAddress: '' }, { chainId: '9000' }, { chainId: '2' }, { chainId: 'base' }, { chainId: '' }, { chainId: ' 8453' },
    ]) {
      for (const memo of [{}, { memo: '12345678' }, { memo: '' }]) {
        const order = payOrder({ ...p, ...memo }), args = confirmedFor(order), elsewhere = /If you already sent a payment for this order, do not pay again; check the order on the page where it was created, or contact Rozo support.*Only if nothing was sent can the user pay it/;
        const read = (confirmed: object) => call('gift_order_status', { order_id: b.orderId, ...confirmed }, fixed({ status: 200, json: order }).fn);
        // Without the confirmed values, or with those of the order: the user is told where it is paid.
        for (const values of [{}, ...(args.chainId === p.chainId ? [args] : [])]) {
          const out = await read(values);
          expect(out.payload.next_action).toEqual({ type: 'do_not_pay', reason: 'chain_not_offered_here' });
          expect(out.summary).toMatch(elsewhere);
        }
        // Another order than the confirmed one is never sent to another page to be paid.
        for (const other of [{ product_id: 'steam-usa' }, { total: '1' }, { chainId: '8453' }, { tokenSymbol: 'SOL' }]) {
          const out = await read({ ...args, ...other });
          expect(out.payload.next_action, JSON.stringify({ p, other })).toEqual({ type: 'do_not_pay', reason: 'not_as_confirmed' });
          expect(out.summary).not.toMatch(/on the page where/);
        }
        const made = await call('gift_create_order', buy(b, 'key-00000001'), fixed({ status: 201, json: order }).fn);
        expect(made.payload.next_action).toEqual({ type: 'do_not_pay', reason: 'not_as_confirmed' });
        expect(made.raw).not.toMatch(/pay exactly|receiverAddress|pay_by|on the page where/);
        const listed = await call('gift_list_orders', {}, fixed({ status: 200, json: { orders: [order] } }).fn);
        expect(listed.payload.orders[0]).toMatchObject({ payment_status: 'not_refreshed', next_action: { type: 'read_order_status' } });
        expect(listed.raw).not.toMatch(/pay exactly|receiverAddress|on the page where/);
      }
      expect((await status(payOrder(p))).raw).not.toMatch(/lnbc|qpzry9x8|GAAAA/i);
    }
    // The state of the order still comes first.
    await refuse(payOrder(ln, { payment_detected: true }), 'payment_detected', /Do NOT pay again/);
  });

  const ZERO = `0x${'0'.repeat(40)}`;
  /** The whole table, written out: chain, token, accepted token address. Decimals: see DECIMALS. */
  const TABLE: [string, string, string][] = [
    ['1', 'USDC', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'], ['1', 'USDT', '0xdAC17F958D2ee523a2206206994597C13D831ec7'],
    ['56', 'USDC', BRIDGE_CHAINS.bnb.usdc], ['56', 'USDT', BRIDGE_CHAINS.bnb.usdt], ['137', 'USDC', BRIDGE_CHAINS.polygon.usdc], ['137', 'USDT', BRIDGE_CHAINS.polygon.usdt],
    ['900', 'USDC', BRIDGE_CHAINS.solana.usdc], ['900', 'USDT', BRIDGE_CHAINS.solana.usdt], ['900', 'SOL', 'native'],
    ['8453', 'USDC', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'], ['42161', 'USDC', BRIDGE_CHAINS.arbitrum.usdc], ['42161', 'USDT', BRIDGE_CHAINS.arbitrum.usdt],
  ];
  const DECIMALS = (chainId: string, token: string) => (chainId === '56' ? 18 : token === 'SOL' ? 9 : 6);
  const TRON_USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'; // the public USDT contract
  const rowOrder = ([chainId, tokenSymbol, tokenAddress]: readonly [string, string, string], extra: Record<string, unknown> = {}) =>
    payOrder({ chainId, tokenSymbol, tokenAddress, ...(chainId === '900' ? { receiverAddress: SOL_DEPOSIT } : {}), ...extra });

  it('gift_quote accepts exactly the pairs of the table, and only those are ever shown', async () => {
    const quotable: string[] = [], shownPairs: string[] = [];
    for (const chainId of ['1', '56', '137', '900', '999', '1500', '1600', '5042', '8453', '9000', '9133', '42161', '42220', '728126428', 'lightning']) {
      for (const token of ['USDC', 'USDT', 'SOL', 'ETH', 'BNB', 'POL', 'TRX', 'XLM', 'BTC', 'constructor', 'toString']) {
        const { fn, calls } = fixed({ status: 200, json: {} });
        const out = await call('gift_quote', { product_id: b.product_id, package_id: b.pkg, chainId, tokenSymbol: token }, fn);
        if (calls.length) quotable.push(`${chainId} ${token}`);
        else {
          expect(out.payload.error.code).toBe('BAD_VALUE');
          expect(out.raw).not.toMatch(/\b5042\b|\b42220\b/);
        }
        const addresses = [...TABLE.map((r) => r[2]), '', 'native', ZERO, token, TRON_USDT];
        const orders = addresses.map((tokenAddress) => rowOrder([chainId, token, tokenAddress]));
        const listed = await call('gift_list_orders', {}, fixed({ status: 200, json: { orders } }).fn);
        expect(listed.payload.orders).toHaveLength(addresses.length);
        expect(listed.raw).not.toMatch(/pay exactly|receiverAddress/);
        let shown = false;
        for (const order of orders) shown = (await status(order)).payload.next_action.type === 'pay' || shown;
        if (shown) shownPairs.push(`${chainId} ${token}`);
      }
    }
    expect(quotable.sort()).toEqual(TABLE.map(([c, t]) => `${c} ${t}`).sort());
    expect(shownPairs.sort()).toEqual(quotable);
    const eth = await call('gift_quote', { product_id: b.product_id, package_id: b.pkg, chainId: '1', tokenSymbol: 'ETH' }, router().fn);
    expect(eth.summary).toContain('with ETH on Ethereum is not available through this connector yet; choose another supported coin or buy on the Rozo website');
  }, 60_000); // Every chain, token and address through the whole server: thousands of calls.

  it('shows an instruction for each row unchanged, EVM token addresses in any letter case', async () => {
    for (const row of TABLE) {
      const forms = row[2].startsWith('0x') ? [row[2], row[2].toLowerCase(), `0x${row[2].slice(2).toUpperCase()}`] : [row[2]];
      for (const form of forms) {
        const order = rowOrder([row[0], row[1], form]);
        const out = await status(order);
        expect(out.payload.next_action, row.join(' ')).toEqual(order.next_action);
        expect(out.summary).toContain(` to ${order.next_action.payment.receiverAddress} by `);
      }
    }
  });

  it('a token that matches no row exactly is not shown', async () => {
    const text = /not one this connector recognises on that network/;
    for (const row of TABLE) {
      const others = [ZERO, `0x${'cd'.repeat(20)}`, TRON_USDT, SOL_DEPOSIT, row[1], ...TABLE.filter((x) => x[2] !== row[2]).map((x) => x[2]), '', ...(row[2] === 'native' ? ['NATIVE', 'Native', WRAPPED_SOL] : ['native'])];
      for (const other of others) {
        const out = await status(rowOrder([row[0], row[1], other]));
        expect(out.payload.next_action, `${row.join(' ')} <- ${other}`).toEqual({ type: 'do_not_pay', reason: 'token_not_recognised' });
        expect(out.summary).toMatch(text);
      }
    }
    // A Solana mint is compared with its letter case; a symbol too.
    await refuse(rowOrder(['900', 'USDC', BRIDGE_CHAINS.solana.usdc.toLowerCase()]), 'token_not_recognised', text);
    await refuse(payOrder({ tokenSymbol: 'usdc' }), 'token_not_recognised', text);
    // Native EVM coins come with the zero address, which is never accepted.
    for (const [chainId, coin] of [['1', 'ETH'], ['8453', 'ETH'], ['42161', 'ETH'], ['56', 'BNB'], ['137', 'POL']] as const) {
      for (const address of [ZERO, '', 'native']) await refuse(rowOrder([chainId, coin, address]), 'token_not_recognised', text);
    }
  });

  it('a destination that is not valid on its chain is not shown', async () => {
    const EVM = `0x${'cd'.repeat(20)}`;
    const CHECKSUMMED = toChecksumAddress(EVM);
    const c = CHECKSUMMED[2]!, otherCase = c === 'c' ? 'C' : 'c';
    const usdc = TABLE.find((r) => r[0] === '8453')!, sol = TABLE.find((r) => r[1] === 'SOL')!;
    for (const good of [EVM, CHECKSUMMED]) expect((await status(rowOrder(usdc, { receiverAddress: good }))).summary).toContain(` to ${good} by `);
    for (const [row, values] of [
      [usdc, [SOL_DEPOSIT, TRON_USDT, EVM.slice(0, -1), `${EVM}0`, EVM.slice(2), `0x${'zz'.repeat(20)}`, `0x${otherCase}${CHECKSUMMED.slice(3)}`, ZERO, `0x${'0'.repeat(36)}dEaD`, INVOICE, 'x'.repeat(129)]],
      [sol, [EVM, TRON_USDT, SOL_DEPOSIT.slice(0, -2), `${SOL_DEPOSIT}11`, SOL_DEPOSIT.replace('5', '0'), '1'.repeat(32)]],
    ] as const) {
      for (const v of values) {
        const order = rowOrder(row, { receiverAddress: v });
        await refuse(order, 'bad_destination', /not a valid address on its network/);
        expect((await status(order)).raw).not.toContain(v);
      }
    }
  });

  it('a token contract is never a destination, of its own chain or another one', async () => {
    const all: { usdc: string; usdt?: string }[] = Object.values(BRIDGE_CHAINS);
    const contracts = [...all.flatMap((c) => [c.usdc, c.usdt ?? '']), WRAPPED_SOL].filter(Boolean);
    expect(contracts.length).toBeGreaterThan(TABLE.length);
    for (const row of TABLE) {
      const values = contracts.flatMap((c) => (c.startsWith('0x') ? [c, `0x${c.slice(2).toUpperCase()}`] : [c]));
      const orders = values.map((receiverAddress) => rowOrder(row, { receiverAddress }));
      const out = await call('gift_list_orders', {}, fixed({ status: 200, json: { orders } }).fn);
      expect(out.payload.orders).toHaveLength(values.length);
      for (const o of out.payload.orders) expect(o.next_action).toEqual({ type: 'do_not_pay', reason: 'bad_destination' });
      expect(out.raw).not.toMatch(/pay exactly|receiverAddress/);
    }
    await refuse(payOrder({ receiverAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' }), 'bad_destination', /token contract or burn address.*Do NOT send anything/);
  });

  it('a destination on the block list is not shown', async () => {
    const pick = (re: RegExp) => ADDRESSES.find((a) => re.test(a))!;
    const usdc = TABLE.find((r) => r[0] === '8453')!, sol = TABLE.find((r) => r[1] === 'SOL')!;
    for (const [row, bad] of [[usdc, pick(/^0x/)], [usdc, pick(/^0x/).toLowerCase()], [sol, pick(/^(?!0x|G|T)/)]] as const) {
      const order = rowOrder(row, { receiverAddress: bad });
      await refuse(order, 'blocked_destination', /known compromised address\. Do NOT send anything/);
      expect((await status(order)).raw).not.toContain(bad);
    }
  });

  it('an order without a valid id shows no instruction, in the list and after creating', async () => {
    for (const order_id of [undefined, null, '', 'x', 1, `${b.orderId}0`]) {
      const listed = await call('gift_list_orders', {}, fixed({ status: 200, json: { orders: [unpaid(b), { ...unpaid(b), order_id }] } }).fn);
      expect(listed.payload.error.code).toBe('OUTCOME_UNKNOWN');
      expect(listed.raw).not.toMatch(/pay exactly|receiverAddress/);
      const made = await call('gift_create_order', buy(b, 'key-00000001'), fixed({ status: 201, json: { ...unpaid(b), order_id } }).fn);
      const read = await status({ ...unpaid(b), order_id });
      expect(made.payload.error.code).toBe('OUTCOME_UNKNOWN');
      expect(read.payload.error.code).toBe('ORDER_MISMATCH');
      for (const out of [made, read]) expect(out.raw).not.toMatch(/pay exactly|receiverAddress|0xcdcd/);
    }
  });

  it('the decimals of the table decide, whether the instruction states them or not', async () => {
    for (const row of TABLE) {
      const d = DECIMALS(row[0], row[1]);
      expect(tokenDecimals(row[0], row[1]), row.join(' ')).toBe(d);
      const exactly = `1.${'1'.repeat(d)}`;
      for (const stated of [{}, { decimals: d }]) {
        expect((await status({ ...rowOrder(row, { ...stated, amount: exactly }), total: { amount: '1', currency: 'USDC' } })).summary).toContain(`pay exactly ${exactly} ${row[1]}`);
        for (const more of ['1', '0']) {
          // 18 decimals is also the most an amount may have at all.
          const [reason, text] = d === 18 ? ['instruction_invalid', /incomplete/] as const : ['amount_precision', /more decimals than the token/] as const;
          await refuse(rowOrder(row, { ...stated, amount: exactly + more }), reason, text);
        }
      }
      for (const decimals of [0, d - 1, d + 1, d === 6 ? 18 : 6]) {
        for (const amount of ['30', '30.86']) await refuse(rowOrder(row, { amount, decimals }), 'decimals_mismatch', /other decimals than this token has/);
      }
    }
  });

  it('a quote for something else than asked is not orderable and shows nothing of it', async () => {
    const Q = { product_id: b.product_id, chainId: '8453', tokenSymbol: 'USDC' };
    const ask = (choice: Record<string, unknown>, extra: Record<string, unknown>) => call('gift_quote', { ...Q, ...choice }, mockFetch((c) =>
      c.method === 'GET' ? { status: 200, json: detail(b) } : { status: 200, json: { ...quote(b), ...extra } }).fn);
    const face = (amount: unknown) => ({ face: { amount, currency: 'USD' } });
    const pkg = { package_id: b.pkg }, custom = { face_amount: '30' }, asCustom = { package_id: null, amount_type: 'custom' };
    for (const [choice, extra] of [
      [pkg, { product_id: 'steam-usa' }], [pkg, { product_id: null }], [pkg, { product_id: undefined }], [pkg, { package_id: undefined }], [pkg, { status: 'indicative', package_id: undefined }], [custom, { ...asCustom, product_id: undefined }], [pkg, { package_id: b.packages[1] }], [pkg, { package_id: null }], [pkg, { amount_type: 'custom' }],
      [pkg, { source: { chainId: '1', tokenSymbol: 'USDC' } }], [pkg, { source: { chainId: '8453', tokenSymbol: 'ETH' } }], [pkg, { status: 'indicative', product_id: 'steam-usa' }],
      [custom, { ...asCustom, ...face('31') }], [custom, { ...asCustom, ...face('30.01') }], [custom, { ...asCustom, ...face(30) }], [custom, { package_id: b.packages[1], ...face('60') }],
    ] as const) {
      const out = await ask(choice, extra);
      expect(out.payload, JSON.stringify(extra)).toEqual({ status: 'not_orderable', reason: 'quote_mismatch', quote_id: null });
      expect(out.summary).toMatch(/not clearly a quote for what was asked.*do not order it/);
      expect(out.raw).not.toMatch(/steam|explicit confirmation/);
    }
    // The same choice, written differently.
    for (const [choice, extra] of [
      [pkg, {}], [{ ...pkg, tokenSymbol: 'usdc' }, {}],
      [custom, asCustom], [{ face_amount: '30.00' }, { ...asCustom, ...face('30') }], [custom, { ...asCustom, ...face('30.0') }], [custom, {}],
    ] as const) {
      expect((await ask(choice, extra)).payload, JSON.stringify([choice, extra])).toMatchObject({ status: 'payable', quote_id: b.quoteId });
    }
  });

  it('a redirect is refused and never followed', async () => {
    for (const code of [301, 302, 303, 307, 308]) {
      for (const [name, args] of [['gift_order_status', { order_id: b.orderId }], ['gift_create_order', buy(b, 'key-00000001')]] as const) {
        const { fn, calls } = fixed({ status: code, json: unpaid(b), headers: { location: 'https://example.com/' } });
        const out = await call(name, args, fn);
        expect(out.payload.error.code).toBe('OUTCOME_UNKNOWN');
        expect(out.raw).not.toMatch(/pay exactly|receiverAddress|example\.com/);
        expect(calls).toHaveLength(1);
      }
    }
  });

  it('an answer for another order is refused as a whole', async () => {
    const other = BRANDS[1]!;
    for (const order of [unpaid(other), ready(other), { ...unpaid(b), order_id: undefined }, { ...unpaid(b), order_id: null }, { ...unpaid(b), order_id: 'x' }, {}]) {
      const out = await status(order);
      expect(out.isError).toBe(true);
      expect(out.payload.error.code).toBe('ORDER_MISMATCH');
      expect(out.raw).not.toMatch(/pay exactly|receiverAddress|0xcdcd|next_action|claim-pk|Netflix|Steam/);
      expect(out.raw).not.toContain(other.orderId);
    }
    // Ids compare without letter case.
    expect((await call('gift_order_status', { order_id: b.orderId.toUpperCase() }, fixed({ status: 200, json: unpaid(b) }).fn)).isError).toBe(false);
    const create = (extra: Record<string, unknown>, code: number) =>
      call('gift_create_order', buy(b, 'key-00000001'), fixed({ status: code, json: { ...unpaid(b), ...extra } }).fn);
    for (const code of [200, 201]) {
      const wrong = await create({ quote_id: other.quoteId }, code);
      expect(wrong.payload).toMatchObject({ error: { code: 'ORDER_MISMATCH' }, idempotency_key: 'key-00000001' });
      expect(wrong.raw).not.toMatch(/pay exactly|receiverAddress|0xcdcd/);
      expect((await create({ quote_id: b.quoteId }, code)).payload).toEqual(code === 201 ? unpaid(b) : stored(unpaid(b)));
      expect((await create({ order_id: undefined }, code)).payload.error.code).toBe('OUTCOME_UNKNOWN');
    }
  });

  it('a payable quote without a supplier amount is not orderable', async () => {
    const out = await call('gift_quote', { product_id: b.product_id, package_id: b.pkg, chainId: '8453', tokenSymbol: 'USDC' }, fixed({ status: 200, json: { ...quote(b), supplier: undefined } }).fn);
    expect(out.payload).toMatchObject({ status: 'not_orderable', reason: 'amount_not_exact', quote_id: null });
  });

  it('chains that are not offered are refused by name before any request and are not listed as a source', async () => {
    const { fn, calls } = router();
    for (const [chainId, token, name] of [['1500', 'USDC', 'Stellar'], [1500, 'XLM', 'Stellar'], ['1600', 'USDT', 'TON'], [1600, 'TON', 'TON'], ['9133', 'ZEC', 'Zcash'], ['728126428', 'USDT', 'TRON'], ['5042', 'USDC', 'Arc'], ['42220', 'USDT', 'Celo']] as const) {
      for (const choice of [{ package_id: b.pkg }, { face_amount: '25' }]) {
        const out = await call('gift_quote', { product_id: b.product_id, ...choice, chainId, tokenSymbol: token }, fn);
        expect(out.payload.error.code).toBe('BAD_VALUE');
        expect(out.summary).toContain(`on ${name} is not available through this connector yet; choose another supported coin or buy on the Rozo website`);
      }
    }
    expect(calls).toHaveLength(0);
    expect(JSON.stringify((await list(ON, fn)).filter((t) => String(t.name).startsWith('gift_')))).not.toMatch(/stellar|zcash|\bTON\b|\btron\b|celo|1500|1600|9133|728126428/i);
    const raw = detail(b) as any;
    raw.purchase_schema.properties.source.properties.chainId.enum.push('1500', '1600', '9133', '9000', '728126428', '5042', '42220');
    raw.purchase_schema.properties.source['x-allowed-pairs'].push({ chainId: '1500', tokenSymbol: 'USDC' }, { chainId: '1500', tokenSymbol: 'XLM' }, { chainId: '1600', tokenSymbol: 'USDT' }, { chainId: '1', tokenSymbol: 'ETH' }, { chainId: '728126428', tokenSymbol: 'TRX' });
    expect((await call('gift_product_detail', { product_id: b.product_id }, fixed({ status: 200, json: raw }).fn)).payload).toEqual(detail(b));
    const Q = { product_id: b.product_id, package_id: b.pkg, chainId: '8453', tokenSymbol: 'USDC' };
    const allowed = { '8453': ['USDC', 'ETH'], '56': ['BNB'], '1500': ['USDC', 'XLM'], '1600': ['USDT'] };
    expect((await call('gift_quote', Q, fixed({ status: 422, json: { error: 'UNSUPPORTED_SOURCE', allowed } }).fn)).payload.allowed).toEqual({ '8453': ['USDC'] });
    for (const chainId of ['1500', '1600']) {
      const quoted = await call('gift_quote', Q, fixed({ status: 200, json: { ...quote(b), source: { chainId, tokenSymbol: 'USDC' } } }).fn);
      expect(quoted.payload).toMatchObject({ status: 'not_orderable', quote_id: null });
    }
  });

  it('Lightning is refused before any request and is not listed as a source', async () => {
    const { fn, calls } = router();
    for (const chainId of ['lightning', 'Lightning', ' LIGHTNING ']) {
      const out = await call('gift_quote', { product_id: b.product_id, package_id: b.pkg, chainId, tokenSymbol: 'BTC' }, fn);
      expect(out.payload.error.code).toBe('BAD_VALUE');
      expect(out.summary).toMatch(/over Lightning is not available through this connector yet; choose another supported coin or buy on the Rozo website/);
    }
    // gift_create_order refuses it too, before any request.
    const res = await handleMcp(mcpRequest('tools/call', { name: 'gift_create_order', arguments: { ...buy(b, 'key-00000001'), chainId: 'lightning' } }, HDR), fn, ON);
    expect(((await res.json()) as any).result.isError).toBe(true);
    expect(calls).toHaveLength(0);
    expect(JSON.stringify((await list(ON, fn)).filter((t) => String(t.name).startsWith('gift_')))).not.toMatch(/lightning/i);
    const raw = detail(b) as any;
    raw.purchase_schema.properties.source.properties.chainId.enum.push('lightning');
    raw.purchase_schema.properties.source['x-allowed-pairs'].push({ chainId: 'lightning', tokenSymbol: 'BTC' });
    const shownDetail = await call('gift_product_detail', { product_id: b.product_id }, fixed({ status: 200, json: raw }).fn);
    expect(shownDetail.raw).not.toMatch(/lightning/i);
    // A pair without a chain would be meaningless, so the whole pair goes.
    expect(shownDetail.payload).toEqual(detail(b));
    const quoted = await call('gift_quote', { product_id: b.product_id, package_id: b.pkg, chainId: '8453', tokenSymbol: 'USDC' }, fixed({ status: 200, json: { ...quote(b), source: { chainId: 'lightning', tokenSymbol: 'BTC' } } }).fn);
    expect(quoted.payload).toMatchObject({ status: 'not_orderable', quote_id: null });
  });

  it('a date that does not exist is not a time, for pay_by and expires_at', async () => {
    const q = (expires_at: string) => call('gift_quote', { product_id: b.product_id, package_id: b.pkg, chainId: '8453', tokenSymbol: 'USDC' }, fixed({ status: 200, json: { ...quote(b), expires_at } }).fn);
    const o = (pay_by: string) => ({ ...unpaid(b), next_action: { ...unpaid(b).next_action, pay_by } });
    for (const t of ['2027-02-30T10:00:00Z', '2027-02-29T10:00:00.000Z', '2027-04-31T10:00:00Z', '2027-01-01T24:00:00Z', '2027-13-01T10:00:00Z', '2027-01-01T10:60:00Z', '2027-01-01T10:00:00+09:00', '2027-01-01']) {
      expect((await q(t)).payload, t).toMatchObject({ status: 'not_orderable', reason: 'expires_at_invalid', quote_id: null });
      await refuse(o(t), 'instruction_invalid', /incomplete/);
    }
    for (const t of ['2028-02-29T10:00:00Z', '2027-01-01T10:00:00.5Z', '2026-12-31T23:59:59.999Z']) {
      expect((await q(t)).payload, t).toMatchObject({ status: 'payable', expires_at: t });
      expect((await status(o(t))).payload.next_action, t).toMatchObject({ type: 'pay', pay_by: t });
    }
  });

  it('a missing payment or an invalid pay_by shows no instruction', async () => {
    for (const next_action of [{ type: 'pay' }, { type: 'pay', payment: [] }, { ...unpaid(b).next_action, pay_by: undefined }, { ...unpaid(b).next_action, pay_by: 'soon' }, { ...unpaid(b).next_action, pay_by: '2026-13-45T10:50:00.000Z' }]) {
      await refuse({ ...unpaid(b), next_action }, 'instruction_invalid', /incomplete/);
    }
  });

  it('pay_by: payable until two minutes before, never later, on create, status and list', async () => {
    const payBy = Date.parse('2026-12-08T10:50:00.000Z');
    vi.setSystemTime(payBy - 120_001);
    const outs = [
      await status(unpaid(b)),
      await call('gift_create_order', buy(b, 'key-00000001'), fixed({ status: 201, json: unpaid(b) }).fn),
    ];
    for (const out of outs) {
      expect(out.summary).toContain('pay exactly');
      expect(out.payload).toEqual(unpaid(b));
    }
    const listed = await call('gift_list_orders', {}, fixed({ status: 200, json: { orders: [unpaid(b), unpaid(b)] } }).fn);
    expect(listed.payload).toEqual({ orders: [stored(unpaid(b)), stored(unpaid(b))] });
    for (const at of [payBy - 120_000, payBy - 1]) {
      vi.setSystemTime(at);
      await refuse(unpaid(b), 'window_closing', /about to close.*confirmed too late.*if a payment was sent, do not pay again/);
    }
    for (const at of [payBy, payBy + 1]) {
      vi.setSystemTime(at);
      await refuse(unpaid(b), 'expired', /payment window of this order has passed.*get a new quote/);
    }
  });

  it('a quote is payable only before a valid expires_at', async () => {
    const ask = (extra: Record<string, unknown>) =>
      call('gift_quote', { product_id: b.product_id, package_id: b.pkg, chainId: '8453', tokenSymbol: 'USDC' }, fixed({ status: 200, json: { ...quote(b), ...extra } }).fn);
    const refused = async (extra: Record<string, unknown>, reason: string, text: RegExp) => {
      const out = await ask(extra);
      expect(out.payload).toMatchObject({ status: 'not_orderable', reason, quote_id: null });
      expect(out.summary).toMatch(text);
      expect(out.raw).not.toContain(b.quoteId);
      expect(out.raw).not.toContain('explicit confirmation');
    };
    const expires = Date.parse('2026-12-08T10:15:00.000Z');
    vi.setSystemTime(expires - 1);
    expect((await ask({})).payload).toMatchObject({ status: 'payable', quote_id: b.quoteId });
    for (const expires_at of [undefined, null, '', 'soon', 1796724900, '2026-13-45T10:15:00.000Z', '2026-12-08 10:15']) {
      await refused({ expires_at }, 'expires_at_invalid', /cannot be shown exactly here.*do not order it/);
    }
    for (const at of [expires, expires + 1]) {
      vi.setSystemTime(at);
      await refused({}, 'expired', /already expired.*do not order it.*Only if the user still wants to buy.*invoice may already be reserved.*at most once more/);
    }
  });

  it('the window is checked when the answer arrives, not when the call starts', async () => {
    const { fn } = mockFetch(() => {
      vi.setSystemTime(Date.parse('2026-12-08T10:50:00.000Z'));
      return { status: 200, json: unpaid(b) };
    });
    const out = await call('gift_order_status', { order_id: b.orderId }, fn);
    expect(out.payload.next_action).toEqual({ type: 'do_not_pay', reason: 'expired' });
  });

  it('shows the memo "0" and a long decimal amount verbatim', async () => {
    const out = await status(payOrder({ chainId: '56', tokenAddress: BRIDGE_CHAINS.bnb.usdc, memo: '0', amount: '0.012345678901234567' }, { total: { amount: '0.01', currency: 'USDC' } }));
    expect(out.summary).toContain('pay exactly 0.012345678901234567 USDC');
    expect(out.summary).toContain(' with memo 0 by ');
    expect(out.payload.next_action.payment).toMatchObject({ memo: '0', amount: '0.012345678901234567' });
  });

  it('a quote shows the network fee as the Router states it, and adds nothing up', async () => {
    const q = { ...quote(b), total: { amount: '30.5', currency: 'USDC' }, service_fee: { amount: '0', currency: 'USDC', bps: 0 }, network_fee: { amount: '0.305', currency: 'USDC' }, source: { chainId: '1', tokenSymbol: 'USDT' } };
    const out = await call('gift_quote', { product_id: b.product_id, package_id: b.pkg, chainId: '1', tokenSymbol: 'USDT' }, fixed({ status: 200, json: q }).fn);
    expect(out.summary).toContain('total 30.5 USDC; service_fee 0 USDC (included in total); network_fee 0.305 USDC (added on the paying side, not in total)');
    expect(out.summary).toMatch(/total is not the amount to send/);
    expect(out.summary).not.toContain('30.805');
    expect(out.payload).toEqual(shown(q));
  });

  it('an order shows the network fee and confirms the exact Router amount', async () => {
    const order = payOrder(
      { chainId: '1', tokenSymbol: 'USDT', tokenAddress: BRIDGE_CHAINS.ethereum.usdt, amount: '30.81' },
      { total: { amount: '30.5', currency: 'USDC' }, network_fee: { amount: '0.305', currency: 'USDC' } },
    );
    const { summary } = await status(order);
    expect(summary).toContain('network_fee 0.305 USDC');
    expect(summary).toContain('pay exactly 30.81 USDT');
    expect(summary).toContain('30.81 USDT is the full amount to send');
  });

  it('a native coin quote shows the Router estimate', async () => {
    const out = await call('gift_quote', { product_id: b.product_id, package_id: b.pkg, chainId: '900', tokenSymbol: 'SOL' }, fixed({ status: 200, json: { ...quote(b), source: { chainId: '900', tokenSymbol: 'SOL' }, source_estimate: { amount: '0.0123', currency: 'SOL' } } }).fn);
    expect(out.summary).toContain('estimated amount to send 0.0123 SOL');
  });

  it('payment_detected: funds seen, do not pay again, no payment instruction', async () => {
    const waiting = { ...unpaid(b), payment_detected: true, next_action: { type: 'wait', poll_after_seconds: 15 } };
    for (const order of [waiting, payOrder({}, { payment_detected: true })]) {
      const { summary } = await status(order);
      expect(summary).toMatch(/funds were already seen .* Do NOT pay again/);
      expect(summary).not.toMatch(/pay exactly|0xcdcd/);
    }
  });
});

describe('catalog paging', () => {
  it('sends limit and cursor and points to the next page', async () => {
    const page = { ...catalog(), total: 120, next_cursor: '52' };
    const { fn, calls } = fixed({ status: 200, json: page });
    const out = await call('gift_catalog_search', { country: 'US', limit: 2, cursor: '50' }, fn);
    expect(calls[0]!.url).toBe(`${GIFT_ORIGIN}/v1/catalog?country=US&limit=2&cursor=50`);
    expect(out.payload).toEqual(page);
    expect(out.summary).toMatch(/^2 of 120 gift card product\(s\)/);
    expect(out.summary).toContain('repeat this search with cursor "52"');
    const last = await call('gift_catalog_search', { country: 'US' }, fixed({ status: 200, json: { ...page, next_cursor: null } }).fn);
    expect(last.summary).not.toMatch(/cursor/);
  });

  it('a cursor that is not ahead of the page asked for is not offered', async () => {
    for (const [cursor, next_cursor] of [['50', '50'], ['50', '0'], ['50', '49'], [undefined, '0']] as const) {
      for (const env of [ON, CATALOG_ONLY]) {
        const out = await call('gift_catalog_search', { country: 'US', ...(cursor ? { cursor } : {}) }, fixed({ status: 200, json: { ...catalog(), total: 120, next_cursor } }).fn, HDR, env);
        expect(out.payload).toEqual({ ...catalog(), total: 120 });
        expect(out.summary).toMatch(/More products exist: narrow the search\.$/);
        expect(out.summary).not.toMatch(/cursor/);
      }
    }
  });

  it('refuses a bad limit or cursor without a call', async () => {
    const { fn, calls } = router();
    for (const args of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { cursor: 'abc' }, { cursor: '007' }, { cursor: '100000' }]) {
      expect((await handleMcp(mcpRequest('tools/call', { name: 'gift_catalog_search', arguments: args }, HDR), fn, ON).then((r) => r.json()) as any).result.isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });
});

describe('availability is only what the Router says', () => {
  const b = BRANDS[0]!;
  const both = async (name: string, args: unknown, json: unknown) => Promise.all([ON, CATALOG_ONLY].map((e) => call(name, args, fixed({ status: 200, json }).fn, HDR, e)));
  const T = '2026-12-08T10:00:00.000Z';
  const none = { packages: [], purchase_schema: schemaFor(b.product_id, []) };
  const LEADS_ON = /then gift_quote|can buy on the Rozo website|to buy, the user can continue/;

  it.each([
    ['buyable', 'available', T, `buyable, in stock when last checked at ${T}`],
    ['buyable', 'available', null, 'buyable, in stock when last checked (time not given)'],
    ['buyable', 'sold_out', T, `sold out when last checked at ${T}, cannot be bought now`],
    ['buyable', 'unknown', null, 'stock unknown, not confirmed as available'],
    ['buyable', 'unknown', T, 'stock unknown, not confirmed as available'],
    ['browse_only', 'available', T, `browse_only, not purchasable now, in stock when last checked at ${T}`],
    ['browse_only', 'sold_out', T, `browse_only, not purchasable now, sold out when last checked at ${T}`],
    ['browse_only', 'unknown', null, 'browse_only, not purchasable now, stock unknown'],
  ])('%s and %s (%s) in search and detail', async (purchase_status, inventory_status, observed_at, text) => {
    const state = { purchase_status, inventory_status, observed_at };
    const line = `Netflix (netflix-usa, US, USD, ${text})`;
    const items = [{ ...catalogItem('netflix-usa', 'Netflix'), ...state }];
    for (const out of await both('gift_catalog_search', { query: 'netflix' }, { items })) {
      expect(out.summary).toContain(line);
      expect(out.payload).toEqual({ items });
    }
    const usable = purchase_status === 'buyable' && inventory_status === 'available';
    // The Router lists no packages without stock; if it ever did, the status would still decide.
    for (const extra of usable ? [{}] : [{}, none]) {
      const body = { ...detail(b), ...state, ...extra };
      for (const out of await both('gift_product_detail', { product_id: b.product_id }, body)) {
        expect(out.isError).toBe(false);
        expect(out.payload).toEqual(body);
        expect(out.summary).toContain(line);
        expect(LEADS_ON.test(out.summary)).toBe(usable);
        if (purchase_status === 'browse_only') expect(out.summary).toMatch(/Not purchasable now: the Router only lists this product/);
        else if (inventory_status === 'sold_out') expect(out.summary).toMatch(/Not purchasable now: it is sold out/);
        else if (inventory_status === 'unknown') expect(out.summary).toMatch(/stock is unknown: do not say that it is available or sold out/);
      }
    }
  });

  it('an available product without an amount or a payment source is not purchasable', async () => {
    for (const out of await both('gift_product_detail', { product_id: b.product_id }, { ...detail(b), ...none })) {
      expect(out.summary).toMatch(/no package or amount can be chosen/);
      expect(out.summary).not.toMatch(LEADS_ON);
    }
    const withSources = (chains: string[], pairs: unknown[]) => {
      const d: any = structuredClone(detail(b));
      d.purchase_schema.properties.source.properties.chainId.enum = chains;
      d.purchase_schema.properties.source['x-allowed-pairs'] = pairs;
      return d;
    };
    for (const out of await both('gift_product_detail', { product_id: b.product_id }, withSources([], []))) {
      expect(out.summary).toMatch(/no payment source is open/);
      expect(out.summary).not.toMatch(LEADS_ON);
    }
    // Open only on chains that are not offered here: the website can still sell it.
    const elsewhere = withSources(['1500', 'lightning'], [{ chainId: '1500', tokenSymbol: 'USDC' }, { chainId: 'lightning', tokenSymbol: 'BTC' }]);
    const [all, first] = await both('gift_product_detail', { product_id: b.product_id }, elsewhere);
    expect(all!.summary).toMatch(/None of its payment sources is offered through this connector; the user can buy on the Rozo website\.$/);
    expect(all!.summary).not.toMatch(/gift_quote/);
    expect(first!.summary).toMatch(/to buy, the user can continue on the Rozo website\.$/);
  });

  it('the descriptions separate stock from purchase_status', async () => {
    for (const flags of [ON, CATALOG_ONLY]) {
      const tools = (await list(flags, router().fn)).filter((t) => CATALOG_TOOLS.includes(t.name));
      expect(tools).toHaveLength(2);
      for (const { description } of tools) {
        expect(description).toMatch(/inventory_status is the stock when last checked \(observed_at\).*"unknown" \(not known: never call such an item available\)/);
        expect(description).toMatch(/purchase_status is not stock: "buyable" only means the product is open for sale, even while sold out or unknown/);
        expect(description).not.toMatch(/it is on sale|can be quoted and ordered|\blive\b/i);
      }
    }
  });
});

describe('a catalog answer that cannot be read is an error, never an empty result', () => {
  const b = BRANDS[0]!;
  const both = async (name: string, args: unknown, json: unknown) => Promise.all([ON, CATALOG_ONLY].map((env) => call(name, args, fixed({ status: 200, json }).fn, HDR, env)));

  it('search needs items', async () => {
    for (const json of [{}, [], { total: 0 }, { items: null }, { items: {} }, { items: 'x' }, { items: ['x'] }, { items: [{}] }, { error: 'x' },
      // One bad item refuses the whole page.
      ...['product_id', 'brand', 'category', 'country', 'face_currency', 'inventory_status', 'purchase_status'].flatMap((k) =>
        [undefined, null, 1, '', ' '].map((v) => ({ items: [catalogItem('steam-usa', 'Steam'), { ...catalogItem('netflix-usa', 'Netflix'), [k]: v }], total: 2, next_cursor: null }))),
      { items: [catalogItem('steam-usa', 'Steam'), null] }, { items: [catalogItem('steam-usa', 'Steam'), 'x'] }]) {
      for (const out of await both('gift_catalog_search', { query: 'x' }, json)) {
        expect(out.payload, JSON.stringify(json)).toEqual({ error: { code: 'OUTCOME_UNKNOWN', message: expect.stringMatching(/could not be read/) }, httpStatus: 200, cause: 'HTTP_BAD_JSON' });
        expect(out.isError).toBe(true);
        expect(out.raw).not.toMatch(/No gift card products|gift card product\(s\)|steam/i);
      }
    }
    for (const out of await both('gift_catalog_search', { query: 'x' }, { items: [], total: 0, next_cursor: null })) {
      expect(out.isError).toBe(false);
      expect(out.summary).toBe('No gift card products match.');
    }
  });

  it('detail needs every field the Router always sends', async () => {
    const pkg = { package_id: b.pkg, face_amount: '30' };
    for (const extra of [
      ...['brand', 'category', 'country', 'face_currency', 'inventory_status', 'purchase_status', 'packages', 'purchase_schema'].flatMap((k) => [{ [k]: undefined }, { [k]: null }]),
      { purchase_schema: {} }, { purchase_schema: [] }, { purchase_schema: { note: 'x' } }, { packages: [{ ...pkg, package_id: ' ' }] }, { packages: [pkg, { ...pkg, package_id: '\u00a0 ' }] }, { packages: [{ ...pkg, package_id: '' }] },
      { packages: {} }, { packages: 'x' }, { packages: [pkg, 'x'] }, { packages: [pkg, { package_id: b.pkg }] }, { packages: [{ face_amount: '30' }] }, { packages: [{ ...pkg, face_amount: 30 }] },
    ]) {
      for (const out of await both('gift_product_detail', { product_id: b.product_id }, { ...detail(b), ...extra })) {
        expect(out.payload, JSON.stringify(extra)).toEqual({ error: { code: 'OUTCOME_UNKNOWN', message: expect.stringMatching(/could not be read/) }, httpStatus: 200, cause: 'HTTP_BAD_JSON' });
        expect(out.raw).not.toMatch(/Netflix|Packages:/);
      }
    }
    // Sold out: no packages is an answer.
    const none = { ...detail(b), inventory_status: 'sold_out', packages: [], purchase_schema: schemaFor(b.product_id, []) };
    for (const out of await both('gift_product_detail', { product_id: b.product_id }, none)) {
      expect(out.payload).toEqual(none);
      expect(out.summary).toContain('Packages: none.');
    }
  });

  it('a detail that does not say how to buy is refused and nothing of it is shown', async () => {
    const changed = (edit: (properties: any, schema: any) => void) => {
      const d: any = structuredClone(detail(b));
      edit(d.purchase_schema.properties, d.purchase_schema);
      return d;
    };
    for (const d of [
      changed((_, x) => (x.properties = {})), changed((_, x) => delete x.properties), changed((_, x) => (x.properties = null)), changed((_, x) => (x.properties = [])),
      ...['product_id', 'package_id', 'source'].flatMap((k) => [changed((p) => delete p[k]), changed((p) => (p[k] = null)), changed((p) => (p[k] = {}))]),
      changed((p) => (p.product_id.const = 'steam-usa')),
      changed((p) => (p.package_id.enum = [])), changed((p) => p.package_id.enum.pop()), changed((p) => p.package_id.enum.push('other<&>1')), changed((p) => (p.package_id.enum[0] = 'other<&>1')), changed((p) => p.package_id.enum.push(1)),
      changed((p) => delete p.source.properties), changed((p) => delete p.source.properties.chainId.enum), changed((p) => (p.source.properties.chainId.enum = [])),
      changed((p) => delete p.source['x-allowed-pairs']), changed((p) => (p.source['x-allowed-pairs'] = 'x')), changed((p) => (p.source['x-allowed-pairs'] = [{}])),
      changed((p) => p.source['x-allowed-pairs'].push(null)), changed((p) => p.source['x-allowed-pairs'].push({ chainId: '8453' })),
      { ...detail(b), packages: [] }, { ...detail(b), packages: [{ package_id: b.packages[0], face_amount: '0' }, { package_id: b.packages[1], face_amount: '60' }] },
    ]) {
      for (const out of await both('gift_product_detail', { product_id: b.product_id }, d)) {
        expect(out.payload, JSON.stringify(d)).toEqual({ error: { code: 'PRODUCT_INCOMPLETE', message: expect.stringMatching(/without complete purchase details.*Do not tell the user that it can be bought/) } });
        expect(out.isError).toBe(true);
        expect(out.raw).not.toMatch(/Netflix|Packages:|gift_quote|Rozo website/);
      }
    }
  });

  it('detail of another product is refused and nothing of it is shown', async () => {
    for (const product_id of ['steam-usa', 'NETFLIX-USA', 'netflix-usa ', undefined, null, 1]) {
      for (const out of await both('gift_product_detail', { product_id: b.product_id }, { ...detail(BRANDS[1]!), product_id })) {
        expect(out.payload).toEqual({ error: { code: 'PRODUCT_MISMATCH', message: expect.stringMatching(/not for the requested product/) } });
        expect(out.raw).not.toMatch(/steam|Packages:/i);
      }
    }
  });

  it('with the first flag only, the credential help speaks of the catalog and not of quotes or orders', async () => {
    const denied = fixed({ status: 401, json: { error: 'UNAUTHENTICATED' } }).fn;
    for (const [name, args] of [['gift_catalog_search', {}], ['gift_product_detail', { product_id: b.product_id }]] as const) {
      for (const [headers, code] of [[{}, 'GIFT_CREDENTIAL_REQUIRED'], [HDR, 'UNAUTHENTICATED']] as const) {
        const { message, code: got } = (await call(name, args, denied, headers, CATALOG_ONLY)).payload.error;
        expect(got).toBe(code);
        expect(message).toMatch(/"Connect an agent" panel.*used only to read the gift card catalog/);
        expect(message).not.toMatch(/quote|order|claim/i);
        expect((await call(name, args, denied, headers, ON)).payload.error.message).toMatch(/It can quote, order and read orders, but never claim/);
      }
    }
  });
});

describe('results are an allowlist of documented fields', () => {
  const b = BRANDS[0]!;
  const POISON = { [GB]: 1, [`note_${GB2}`]: 'x', 'ABCD-EFGH-1234': true, voucher: 'WXYZ-9876-QRST', message: `use ${GB}`, nested: { [AK]: [AC] } };
  /** Adds the unknown fields to every object, except the payment instruction (an unknown field there blocks it). */
  const poison = (v: any, key = ''): any =>
    Array.isArray(v) ? v.map((x) => poison(x))
    : v && typeof v === 'object' ? { ...Object.fromEntries(Object.entries(v).map(([k, x]) => [k, poison(x, k)])), ...(key === 'payment' ? {} : POISON) }
    : v;
  const clean = (raw: string) => {
    for (const x of [GB, GB2, AK, AC, 'ABCD-EFGH', 'WXYZ-9876', 'voucher', 'nested', 'note_']) expect(raw).not.toContain(x);
  };

  it.each([
    ['gift_catalog_search', {}, { ...catalog(), total: 2, next_cursor: null }],
    ['gift_product_detail', { product_id: b.product_id }, detail(b)],
    ['gift_quote', { product_id: b.product_id, package_id: b.pkg, chainId: '8453', tokenSymbol: 'USDC' }, quote(b)],
    ['gift_create_order', buy(b, 'key-00000001'), unpaid(b)],
    ['gift_order_status', { order_id: b.orderId }, ready(b)],
    ['gift_list_orders', {}, { orders: BRANDS.map(processing) }],
  ] as [string, unknown, Record<string, unknown>][])('%s drops unknown names and values at every level', async (name, args, body) => {
    const out = await call(name, args, fixed({ status: name === 'gift_create_order' ? 201 : 200, json: poison(body) }).fn);
    expect(out.isError).toBe(false);
    clean(out.raw);
    expect(out.payload).toEqual(shown(body));
  });

  it('error bodies too', async () => {
    const out = await call('gift_list_orders', {}, fixed({ status: 422, json: poison({ error: 'INPUT_REQUIRED', fields: ['package_id'], allowed: { package_id: ['a<&>1'] } }) }).fn);
    clean(out.raw);
    expect(out.payload).toMatchObject({ fields: ['package_id'], allowed: { package_id: ['a<&>1'] } });
  });

  it('a payment instruction with an unknown field is blocked and the field is not shown', async () => {
    const o: any = unpaid(b);
    const out = await call('gift_order_status', { order_id: b.orderId }, fixed({ status: 200, json: { ...o, next_action: { ...o.next_action, payment: { ...o.next_action.payment, ...POISON } } } }).fn);
    clean(out.raw);
    expect(out.payload.next_action).toEqual({ type: 'do_not_pay', reason: 'instruction_invalid' });
  });

  it('a claim link that is not the documented one is not shown', async () => {
    for (const url of ['https://evil.example/claim-pk/' + b.orderId, 'https://rozo.ai/claim-pk/' + b.orderId, 'https://other.rozo.ai/claim-pk/' + b.orderId, 'https://evilrozo.ai/claim-pk/' + b.orderId, `https://gift.rozo.ai/claim-pk/${BRANDS[1]!.orderId}`, `https://gift.rozo.ai/claim-pk/${b.orderId}?code=ABCD`]) {
      const out = await call('gift_order_status', { order_id: b.orderId }, fixed({ status: 200, json: { ...ready(b), next_action: { type: 'open_owner_claim_page', url } } }).fn);
      expect(out.raw).not.toContain(url);
      expect(out.summary).toContain('ready to claim on the Rozo gift page');
    }
  });

  it('a next_cursor in another format is not shown, only that more exist', async () => {
    for (const next_cursor of [GB, 'ABCD-EFGH', 50, '']) {
      const out = await call('gift_catalog_search', {}, fixed({ status: 200, json: { ...catalog(), total: 9, next_cursor } }).fn);
      expect(out.payload.next_cursor).toBeUndefined();
      expect(out.summary).toMatch(/More products exist: narrow the search\.$/);
      expect(out.raw).not.toMatch(/ABCD-EFGH|gb_/);
    }
  });
});

describe('a credential in any tool argument is refused before any request', () => {
  const VALID: Record<string, Record<string, unknown>> = {
    gift_catalog_search: { query: 'netflix', country: 'US', limit: 5, cursor: '0' },
    gift_product_detail: { product_id: 'netflix-usa' },
    gift_quote: { product_id: 'netflix-usa', package_id: 'netflix-usa<&>30', face_amount: '25', chainId: '8453', tokenSymbol: 'USDC' },
    gift_create_order: buy(BRANDS[0]!, 'key-00000001'),
    gift_order_status: { order_id: BRANDS[0]!.orderId, product_id: 'netflix-usa', total: '30.81', chainId: '8453', tokenSymbol: 'USDC' },
    gift_list_orders: {},
  };

  it('covers every argument of every tool, in every form, with the same text and no echo', async () => {
    const { fn, calls } = router();
    const tools = (await list(ON, fn)).filter((t) => String(t.name).startsWith('gift_'));
    expect(tools.map((t) => t.name).sort()).toEqual(GIFT_TOOLS);
    const AK20 = `ak_${'k'.repeat(19)}9`; // the shortest ak_ body the guard refuses
    const cut = (c: string, gap: string) => `${c.slice(0, 6)}${gap}${c.slice(6, 20)}${gap}${c.slice(20)}`;
    const values = [
      GB, GB2, AC, AK20, `see ${GB} please`, `x${GB}`, `9${AC}`, `buyer_token_${GB}`, `token:${AC}`, `(${AK20})`, GB.toUpperCase(), AC.replace('test', 'live'),
      `x${AK20}`, `9${AK20}`, `netflix-${AK20}`, `steak_${AK20}`, `st${AK20}`, `x${cut(AK20, '\u200b')}`, cut(GB, '\u200b '), cut(GB, ' '), cut(AC, '\n'), `see ${cut(GB, ' ')}`, cut(AK20, '\u200b'), cut(AK20, '\n'),
    ];
    for (const tool of tools) {
      const args = Object.keys(tool.inputSchema.properties ?? {});
      // A new argument has to be added here, and is then checked like the others.
      expect(args.sort()).toEqual(Object.keys(VALID[tool.name]!).sort());
      for (const arg of args) {
        for (const value of values) {
          const res = await handleMcp(mcpRequest('tools/call', { name: tool.name, arguments: { ...VALID[tool.name], [arg]: value } }, HDR), fn, ON);
          const raw = await res.text();
          expect(JSON.parse(raw).result.isError, `${tool.name}.${arg}`).toBe(true);
          expect(raw, `${tool.name}.${arg}`).toMatch(/must never be pasted into the chat .* revoke it now and create a new one/);
          for (const x of [GB, GB2, AK20, AC, GB.slice(0, 20), GB.toUpperCase()]) expect(raw).not.toContain(x);
        }
      }
    }
    expect(calls).toHaveLength(0);
  });

  it('ordinary ids and words that contain ak_, ac_ or gb_ are not credentials', async () => {
    const ids = ['steak_house_usa', 'black_friday', 'mac_os', 'snack_pack_us', 'mac_live_wallpapers', 'ak_47_skins', 'gb_live_music'];
    for (const id of ids) {
      const { fn, calls } = fixed({ status: 200, json: {} });
      await call('gift_catalog_search', { query: id }, fn);
      await call('gift_catalog_search', { query: `${id.slice(0, 20)} gift card for a friend in us` }, fn);
      await call('gift_product_detail', { product_id: id }, fn);
      await call('gift_quote', { product_id: id, package_id: `${id}<&>20`, chainId: '8453', tokenSymbol: 'USDC' }, fn);
      expect(calls, id).toHaveLength(4);
      expect(calls[0]!.url).toBe(`${GIFT_ORIGIN}/v1/catalog?query=${id}`);
      expect(calls[2]!.url).toBe(`${GIFT_ORIGIN}/v1/catalog/${id}`);
      expect(calls[3]!.body).toMatchObject({ product_id: id, package_id: `${id}<&>20` });
      // The other tools take only UUIDs and keys: refused for their format, not as a credential.
      for (const [name, args] of [['gift_order_status', { order_id: id }], ['gift_create_order', { ...buy(BRANDS[0]!, 'key-00000001'), quote_id: id }]] as const) {
        expect((await call(name, args, fn)).payload.error.code).toBe('BAD_VALUE');
      }
    }
  });

  it('ids from search and detail come back verbatim and can be quoted', async () => {
    for (const id of ['steak_house_usa', 'black_friday', 'mac_os', 'snack_pack_us']) {
      const b: Brand = { ...BRANDS[0]!, product_id: id, pkg: `${id}<&>30`, packages: [`${id}<&>30`] };
      const search = { items: [catalogItem(id, id)] };
      const found = await call('gift_catalog_search', { query: id }, fixed({ status: 200, json: search }).fn);
      expect(found.payload).toEqual(search);
      expect(found.summary).toContain(`(${id}, `);
      const got = await call('gift_product_detail', { product_id: found.payload.items[0].product_id }, fixed({ status: 200, json: detail(b) }).fn);
      expect(got.payload).toEqual(detail(b));
      expect(got.summary).toContain(b.pkg);
      const { fn, calls } = fixed({ status: 200, json: quote(b) });
      const quoted = await call('gift_quote', { product_id: got.payload.product_id, package_id: got.payload.packages[0].package_id, chainId: '8453', tokenSymbol: 'USDC' }, fn);
      expect(calls[0]!.body).toMatchObject({ product_id: id, package_id: b.pkg });
      expect(quoted.payload).toEqual(shown(quote(b)));
      for (const out of [found, got, quoted]) expect(out.raw).not.toContain('redacted');
    }
  });

  it('an ak_ key glued inside an id is refused as an argument and masked in a result', async () => {
    const key = `ak_${'k7'.repeat(10)}`; // the shortest body that counts
    for (const id of [`netflix${key}`, `st${key}`, `gift-${key}`, `a_${key}-usa`]) {
      const { fn, calls } = router();
      for (const [name, args] of [['gift_catalog_search', { query: id }], ['gift_product_detail', { product_id: id }], ['gift_quote', { product_id: id, face_amount: '25', chainId: '8453', tokenSymbol: 'USDC' }]] as const) {
        const out = await call(name, args, fn);
        expect(out.payload.error.code).toBe('GIFT_ARGUMENTS_REFUSED');
        expect(out.raw).not.toContain(key);
      }
      expect(calls).toHaveLength(0);
      const found = await call('gift_catalog_search', {}, fixed({ status: 200, json: { items: [catalogItem(id, `Brand ${id}`)] } }).fn);
      expect(found.payload.items[0].product_id).toContain('ak_<redacted>');
      expect(found.raw).not.toContain(key);
    }
    // One character less is an ordinary id.
    const short = `netflix${key.slice(0, -1)}`;
    expect((await call('gift_catalog_search', {}, fixed({ status: 200, json: { items: [catalogItem(short, 'x')] } }).fn)).payload.items[0].product_id).toBe(short);
    // The price of the rule: a long id with "ak_" in it looks the same. No known catalog id does.
    expect(maskCredentials('big_steak_house_restaurants_and_grill_usa')).toBe('big_steak_<redacted>');
  });

  it('an argument no tool has is never sent', async () => {
    const { fn, calls } = router();
    await handleMcp(mcpRequest('tools/call', { name: 'gift_list_orders', arguments: { note: GB2, [GB2]: 1 } }, HDR), fn, ON);
    expect(JSON.stringify(calls)).not.toContain(GB2);
  });

  it('an unknown argument is refused by every tool, without a request and without repeating it', async () => {
    const { fn, calls } = router();
    const tools = (await list(ON, fn)).filter((t) => String(t.name).startsWith('gift_'));
    for (const tool of tools) {
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
      const ask = async (extra: Record<string, unknown>) => {
        const res = await handleMcp(mcpRequest('tools/call', { name: tool.name, arguments: { ...VALID[tool.name], ...(tool.name === 'gift_quote' ? { face_amount: undefined } : {}), ...extra } }, HDR), fn, ON);
        const raw = await res.text();
        expect(JSON.parse(raw).result.isError, tool.name).toBe(true);
        return raw;
      };
      for (const extra of [{ note: GB }, { [GB]: 1 }, { note: { deep: [`x${AC}`] } }, { note: AK }]) {
        const raw = await ask(extra);
        expect(raw).toMatch(/must never be pasted into the chat/);
        for (const x of [GB, AC, AK]) expect(raw).not.toContain(x);
      }
      const plain = await ask({ zz_extra: 'hello' });
      expect(JSON.parse(plain).result.structuredContent).toEqual({ error: { code: 'GIFT_ARGUMENTS_REFUSED', message: GIFT_ARGUMENTS_REFUSED } });
      expect(plain).not.toMatch(/zz_extra|hello/);
    }
    expect(calls).toHaveLength(0);
  });

  /** The arguments as JSON text: an object literal would lose "__proto__" before the request is built. */
  const rawCall = async (name: string, args: string, fn: typeof fetch, env: Env = ON) => {
    const body = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"${name}","arguments":${args}}}`;
    const req = new Request('https://mcp.rozo.ai/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', ...HDR }, body });
    return (await handleMcp(req, fn, env)).text();
  };

  it('every tool refuses, on the raw arguments, any name it does not take, with one fixed text', async () => {
    const { fn, calls } = router();
    const expected = { error: { code: 'GIFT_ARGUMENTS_REFUSED', message: GIFT_ARGUMENTS_REFUSED } };
    const names = ['buyer_token', '', ' query', 'QUERY', '__proto__', 'constructor', 'prototype', 'toString', GB];
    const values = ['""', '"my-secret-value"', '1', 'null', '{}', `"${GB}"`, `{"a":["${GB}"]}`, `{"__proto__":"${GB}"}`];
    for (const [name, valid] of Object.entries(VALID)) {
      const head = Object.entries(valid).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)},`).join('');
      const texts = names.flatMap((n) => values.map((v) => `{${head}${JSON.stringify(n)}:${v}}`));
      // A name the parser would drop inside a known argument, and arguments that are no object.
      for (const k of Object.keys(valid)) texts.push(JSON.stringify({ ...valid, [k]: 'X' }).replace('"X"', `{"__proto__":"${GB}"}`), JSON.stringify({ ...valid, [k]: 'X' }).replace('"X"', '[{"__proto__":1}]'));
      texts.push('null', '5', '"text"', '[]', JSON.stringify([GB]), JSON.stringify(GB));
      for (const text of texts) {
        const raw = await rawCall(name, text, fn);
        expect(JSON.parse(raw).result, `${name} ${text}`).toMatchObject({ isError: true, structuredContent: expected });
        expect(raw).not.toMatch(/my-secret-value|gb_live_|buyer_token/);
      }
    }
    expect(calls).toHaveLength(0);
  });

  it('with only EXPOSE_GIFT_TOOLS the order tools do not exist, whatever the arguments, and nothing is created', async () => {
    const { fn, calls } = router();
    for (const name of GIFT_TOOLS.filter((n) => !CATALOG_TOOLS.includes(n))) {
      for (const text of [JSON.stringify(VALID[name]), `{"note":"${GB}"}`]) {
        const raw = await rawCall(name, text, fn, CATALOG_ONLY);
        expect(raw).toContain(`Tool ${name} not found`);
        expect(raw).not.toContain(GB);
      }
    }
    expect(calls).toHaveLength(0);
    for (const name of CATALOG_TOOLS) await rawCall(name, JSON.stringify(VALID[name]), fn, CATALOG_ONLY);
    expect(calls.map((c) => c.method)).toEqual(['GET', 'GET']);
    expect(JSON.parse(await rawCall('gift_catalog_search', `{"__proto__":"${GB}"}`, fn, CATALOG_ONLY)).result.structuredContent.error.code).toBe('GIFT_ARGUMENTS_REFUSED');
  });

  it('tools/list and the chainId error do not publish the internal chain ids', async () => {
    const { fn } = router();
    expect(JSON.stringify(await list(ON, fn))).not.toMatch(/\b5042\b|\b42220\b/);
    const { face_amount: _omit, ...q } = VALID.gift_quote!;
    expect((await call('gift_quote', { ...q, chainId: '2' }, fn)).raw).not.toMatch(/\b5042\b|\b42220\b/);
  });

  it('chainId, tokenSymbol, package_id and query outside the contract are refused without a call', async () => {
    const { fn, calls } = router();
    const { face_amount: _omit, ...q } = VALID.gift_quote!;
    for (const bad of [{ chainId: '2' }, { chainId: 2 }, { chainId: 'base' }, { chainId: ' 8453' }, { tokenSymbol: 'US DC' }, { tokenSymbol: '' }, { package_id: 'a\nb' }, { package_id: 'x'.repeat(257) }]) {
      const res = await handleMcp(mcpRequest('tools/call', { name: 'gift_quote', arguments: { ...q, ...bad } }, HDR), fn, ON);
      expect(((await res.json()) as any).result.isError, JSON.stringify(bad)).toBe(true);
    }
    expect((await call('gift_catalog_search', { query: 'a/b?c=1' }, fn)).payload.error.code).toBe('BAD_VALUE');
    expect(calls).toHaveLength(0);
    expect((await call('gift_catalog_search', { query: "Dunkin' D&B" }, fn)).isError).toBe(false);
  });

  it('a provided but invalid cursor is an error, never the first page', async () => {
    const { fn, calls } = router();
    for (const cursor of ['', ' ', '\t', ' 50', '50 ']) {
      const out = await call('gift_catalog_search', { cursor }, fn);
      expect(out.payload.error).toEqual({ code: 'BAD_VALUE', message: expect.stringMatching(/cursor must be the next_cursor/) });
    }
    expect(calls).toHaveLength(0);
  });
});

describe('an amount is shown complete or not at all', () => {
  const b = BRANDS[0]!;
  const Q = { product_id: b.product_id, package_id: b.pkg, chainId: '8453', tokenSymbol: 'USDC' };
  const askQuote = (extra: Record<string, unknown>) => call('gift_quote', Q, fixed({ status: 200, json: { ...quote(b), ...extra } }).fn);
  const askOrder = (extra: Record<string, unknown>) => call('gift_order_status', { order_id: b.orderId, ...confirmedFor({ ...unpaid(b), ...extra }) }, fixed({ status: 200, json: { ...unpaid(b), ...extra } }).fn);
  const usdc = (amount: unknown) => ({ amount, currency: 'USDC' });
  /** `whole` integer digits and `frac` decimals, with a recognizable end. */
  const long = (whole: number, frac: number) => `${'9'.repeat(whole)}.${'1'.repeat(frac - 1)}7`;

  it('every amount field is complete at 40, 41 and 49 characters, in quotes and orders', async () => {
    for (const amount of [long(21, 18), long(22, 18), long(30, 18)]) {
      expect([40, 41, 49]).toContain(amount.length);
      const quoted = await askQuote({ face: usdc(amount), total: usdc(amount), service_fee: usdc(amount), network_fee: usdc(amount), source_estimate: usdc(amount) });
      expect(quoted.summary.split(`${amount} USDC`)).toHaveLength(6);
      expect(quoted.summary).toMatch(/explicit confirmation/);
      const ordered = await askOrder({ face: usdc(amount), total: usdc(amount), service_fee: usdc(amount), network_fee: usdc(amount), next_action: { ...unpaid(b).next_action, payment: { ...unpaid(b).next_action.payment, amount: `${amount.split('.')[0]}.999999` } } });
      expect(ordered.summary.split(`${amount} USDC`)).toHaveLength(5);
      expect(ordered.summary).toContain('pay exactly');
    }
  });

  const BAD = [long(31, 18), long(30, 19), 30.5, null, undefined, '1e3', ''].map(usdc).concat(['30.5', null, { amount: '1', currency: 'US DC' }] as any[]);
  it.each(['face', 'supplier', 'total', 'service_fee', 'network_fee', 'source_estimate'])('a quote whose %s is not exact cannot be confirmed or ordered', async (field) => {
    for (const bad of BAD) {
      const out = await askQuote({ [field]: bad });
      expect(out.payload).toMatchObject({ status: 'not_orderable', reason: 'amount_not_exact', quote_id: null });
      expect(out.summary).toMatch(/do NOT ask the user to confirm it and do not order it/);
      expect(out.raw).not.toMatch(/999999|explicit confirmation/);
      expect(out.raw).not.toContain(b.quoteId);
    }
  });

  it.each(['face', 'total', 'service_fee', 'network_fee'])('an order whose %s is not exact shows no payment instruction', async (field) => {
    for (const bad of BAD) {
      const out = await askOrder({ [field]: bad });
      expect(out.payload.next_action).toEqual({ type: 'do_not_pay', reason: 'instruction_invalid' });
      expect(out.raw).not.toMatch(/999999|pay exactly|receiverAddress/);
    }
  });

  it('long names and ids are complete too', async () => {
    const product_id = 'p'.repeat(127) + 'z', package_id = `${product_id}<&>${'1'.repeat(124)}z`, brand = 'B'.repeat(199) + 'z';
    const item = { ...catalogItem(product_id, brand), packages: [{ package_id, face_amount: '123456789.99' }], purchase_schema: schemaFor(product_id, [package_id]) };
    const out = await call('gift_product_detail', { product_id }, fixed({ status: 200, json: item }).fn);
    expect(package_id).toHaveLength(256);
    for (const x of [product_id, package_id, brand, '123456789.99 USD']) expect(out.summary).toContain(x);
    const o = await askOrder({ brand, package_id });
    expect(o.summary).toContain(`${brand} ${package_id}, face`);
  });
});
