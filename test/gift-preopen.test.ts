import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleMcp, type Env } from '../src/index';
import { BRIDGE_CHAINS } from '../src/bridge';
import { sha256Hex } from '../src/sha256';

/* The gift tools before their switches are turned on. "recorded" pins complete answers (and the upstream calls) that were
 * recorded on d21b8d9, before the checks below were tightened (the three without a usable token again in 0.9.0, for their new
 * setup guidance); the other tests are the tightened cases. All ids, amounts and
 * addresses are made up. */

const NOW = Date.parse('2026-12-08T10:05:00.000Z');
beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
afterEach(() => void vi.useRealTimers());

const TOKEN = 'gb_live_' + 'T'.repeat(43); // synthetic
const CATALOG: Env = { EXPOSE_GIFT_TOOLS: 'true' };
const ORDERS: Env = { ...CATALOG, EXPOSE_GIFT_ORDER_TOOLS: 'true' };
const QUOTE_ID = '6aca3fb4-a42b-44f8-8e81-87b457b73035', ORDER_ID = '858bf78f-f8c3-4d0c-88bd-3e63dda8a569';
const usdc = (amount: string) => ({ amount, currency: 'USDC' });

const range = (min = '15', step = '5') => ({ min, max: '100', step, currency: 'USD' });
/** A product detail as the Router builds it. origin: x-step-origin, left out when undefined. */
function detail(o: { packages?: string[]; ids?: string[]; range?: ReturnType<typeof range>; origin?: unknown; extra?: Record<string, unknown> } = {}) {
  const packages = (o.packages ?? ['25', '50']).map((p) => ({ package_id: p.includes('=') ? p.split('=')[0]! : `netflix-usa<&>${p}`, face_amount: p.split('=').at(-1)! }));
  const r = o.range;
  return {
    product_id: 'netflix-usa', brand: 'Netflix', category: 'gift_card', country: 'US', face_currency: 'USD', inventory_status: 'available', observed_at: '2026-12-08T09:00:00.000Z',
    purchase_status: 'buyable', packages, ...(r ? { range: r } : {}),
    purchase_schema: {
      type: 'object', required: ['product_id', 'source'], additionalProperties: false,
      properties: {
        product_id: { const: 'netflix-usa' }, package_id: { type: 'string', enum: o.ids ?? packages.map((p) => p.package_id) },
        ...(r ? { face_amount: { type: 'string', 'x-minimum': r.min, 'x-maximum': r.max, 'x-step': r.step, ...(o.origin === undefined ? {} : { 'x-step-origin': o.origin }) } } : {}),
        source: { type: 'object', properties: { chainId: { type: 'string', enum: ['8453', '900'] }, tokenSymbol: { type: 'string' } }, 'x-allowed-pairs': [{ chainId: '8453', tokenSymbol: 'USDC' }, { chainId: '900', tokenSymbol: 'SOL' }] },
      },
    },
    ...o.extra,
  };
}
const quote = (extra: Record<string, unknown> = {}) => ({
  quote_id: QUOTE_ID, status: 'payable', product_id: 'netflix-usa', package_id: 'netflix-usa<&>25', face: { amount: '25', currency: 'USD' }, supplier: usdc('25.5'),
  service_fee: { ...usdc('0'), bps: 0 }, total: usdc('25.5'), source: { chainId: '8453', tokenSymbol: 'USDC' }, expires_at: '2026-12-08T10:20:00.000Z', ...extra,
});
const PAYMENT = { rozoPaymentId: '9ca1bdd2-139a-4960-86c8-023134987fa2', chainId: '8453', tokenSymbol: 'USDC', tokenAddress: BRIDGE_CHAINS.base.usdc, amount: '25.55', receiverAddress: `0x${'cd'.repeat(20)}`, decimals: 6 };
const order = (total = '25.5', amount = '25.55', extra: Record<string, unknown> = {}, payment: Record<string, unknown> = {}) => ({
  order_id: ORDER_ID, product_id: 'netflix-usa', brand: 'Netflix', country: 'US', package_id: 'netflix-usa<&>25', face: { amount: '25', currency: 'USD' }, total: usdc(total),
  service_fee: { ...usdc('0'), bps: 0 }, payment_status: 'awaiting_funds', payout: { status: 'none' }, supplier_settlement: { status: 'none' }, fulfillment_status: 'pending',
  next_action: { type: 'pay', payment: { ...PAYMENT, amount, ...payment }, pay_by: '2026-12-08T10:50:00.000Z' }, created_at: '2026-12-08T10:01:00.000Z', updated_at: '2026-12-08T10:01:00.000Z', ...extra,
});

interface Reply { status: number; json?: unknown; text?: string }
async function call(env: Env, name: string, args: unknown, reply: Reply | ((method: string) => Reply), headers: Record<string, string> = { 'x-rozo-gift-buyer-token': TOKEN }) {
  const calls: string[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method} ${url} ${init?.body ?? ''} ${new Headers(init?.headers).get('authorization')}`);
    const r = typeof reply === 'function' ? reply(init?.method ?? 'GET') : reply;
    return new Response(r.text ?? JSON.stringify(r.json), { status: r.status });
  }) as unknown as typeof fetch;
  const res = await handleMcp(
    new Request('https://mcp.rozo.ai/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }), fn, env);
  const raw = await res.text(), result = JSON.parse(raw).result;
  return { raw, calls, summary: result.content[0].text as string, payload: result.structuredContent as any };
}
const ok = (json: unknown, status = 200): Reply => ({ status, json });
const DETAIL = { product_id: 'netflix-usa' };
const QUOTE = { product_id: 'netflix-usa', package_id: 'netflix-usa<&>25', chainId: '8453', tokenSymbol: 'USDC' };
const { package_id: _p, ...CUSTOM } = QUOTE;
const confirmed = (total = '25.5', chainId = '8453', tokenSymbol = 'USDC') => ({ product_id: 'netflix-usa', total, chainId, tokenSymbol });
const create = (...a: Parameters<typeof confirmed>) => ({ quote_id: QUOTE_ID, idempotency_key: '3b241101-e2bb-4255-8caf-4136c566a962', ...confirmed(...a) });
const status = (...a: Parameters<typeof confirmed>) => ({ order_id: ORDER_ID, ...confirmed(...a) });
const SOL = { chainId: '900', tokenSymbol: 'SOL', tokenAddress: 'native', receiverAddress: '5'.repeat(43), decimals: 9 };

describe('recorded on d21b8d9: answers that the tightened checks must not change', () => {
  const WAIT = { type: 'wait', poll_after_seconds: 15 };
  const CASES: [string, Env, string, unknown, Parameters<typeof call>[3], Record<string, string>?][] = [
    ['search', CATALOG, 'gift_catalog_search', { query: 'netflix' }, ok({ items: [(({ packages: _a, purchase_schema: _b, ...item }) => item)(detail())], total: 1, next_cursor: null })],
    ['detail, packages', CATALOG, 'gift_product_detail', DETAIL, ok(detail())],
    ['detail, packages, orders on', ORDERS, 'gift_product_detail', DETAIL, ok(detail())],
    ['detail, one id missing in the schema', CATALOG, 'gift_product_detail', DETAIL, ok(detail({ ids: ['netflix-usa<&>25'] }))],
    ['detail, range without an origin', CATALOG, 'gift_product_detail', DETAIL, ok(detail({ range: range('7') }))],
    ['detail, range with the origin at min, as the Router sends it', CATALOG, 'gift_product_detail', DETAIL, ok(detail({ range: range('7'), origin: '7' }))],
    ['detail, range with min on the steps of its origin', CATALOG, 'gift_product_detail', DETAIL, ok(detail({ range: range('15'), origin: '0' }))],
    ['detail, no token', CATALOG, 'gift_product_detail', DETAIL, ok({ error: 'UNAUTHENTICATED' }, 401), {}],
    ['detail, bearer token', CATALOG, 'gift_product_detail', DETAIL, ok(detail()), { authorization: `Bearer ${TOKEN}` }],
    ['detail, malformed bearer token', CATALOG, 'gift_product_detail', DETAIL, ok(detail()), { authorization: 'Bearer gb_live_short' }],
    ['detail, bearer of another tool', CATALOG, 'gift_product_detail', DETAIL, ok({ error: 'UNAUTHENTICATED' }, 401), { authorization: 'Bearer ak_abcdefgh' }],
    ['detail, not found', CATALOG, 'gift_product_detail', DETAIL, ok({ error: 'NOT_FOUND' }, 404)],
    ['quote, package', ORDERS, 'gift_quote', QUOTE, ok(quote())],
    ['quote, custom amount', ORDERS, 'gift_quote', { ...CUSTOM, face_amount: '20' }, (m) => ok(m === 'GET' ? detail({ range: range(), origin: '15' }) : quote({ package_id: null, amount_type: 'custom', face: { amount: '20', currency: 'USD' } }))],
    ['quote, custom amount off the step', ORDERS, 'gift_quote', { ...CUSTOM, face_amount: '21' }, ok(detail({ range: range() }))],
    ['quote, indicative', ORDERS, 'gift_quote', QUOTE, ok(quote({ quote_id: null, status: 'indicative', reason: 'purchase_paused' }))],
    ['quote, another product', ORDERS, 'gift_quote', QUOTE, ok(quote({ product_id: 'steam-usa' }))],
    ['quote, without a product', ORDERS, 'gift_quote', QUOTE, ok(quote({ product_id: undefined }))],
    ['quote, unknown status', ORDERS, 'gift_quote', QUOTE, ok(quote({ status: 'frozen' }))],
    ['quote, not payable any more', ORDERS, 'gift_quote', QUOTE, ok({ error: 'REQUOTE_REQUIRED', reason: 'quote_not_payable' }, 409)],
    ['create, new', ORDERS, 'gift_create_order', create(), ok(order(), 201)],
    ['create, new, waiting', ORDERS, 'gift_create_order', create(), ok(order('25.5', '25.55', { next_action: WAIT }), 201)],
    ['create, new, another total', ORDERS, 'gift_create_order', create('26'), ok(order(), 201)],
    ['create, new, waiting, another total', ORDERS, 'gift_create_order', create('26'), ok(order('25.5', '25.55', { next_action: WAIT }), 201)],
    ['create, stored', ORDERS, 'gift_create_order', create(), ok(order())],
    ['create, quote not payable', ORDERS, 'gift_create_order', create(), ok({ error: 'REQUOTE_REQUIRED', reason: 'quote_not_payable' }, 409)],
    ['status, 10', ORDERS, 'gift_order_status', status('10'), ok(order('10', '21'))],
    ['status, 10, one unit over', ORDERS, 'gift_order_status', status('10'), ok(order('10', '21.000001'))],
    ['status, 10.01', ORDERS, 'gift_order_status', status('10.01'), ok(order('10.01', '21.011'))],
    ['status, 10.01, one unit over', ORDERS, 'gift_order_status', status('10.01'), ok(order('10.01', '21.011001'))],
    ['status, 500', ORDERS, 'gift_order_status', status('500'), ok(order('500', '560'))],
    ['status, 500, one unit over', ORDERS, 'gift_order_status', status('500'), ok(order('500', '560.000001'))],
    ['status, 5 with the largest real fee', ORDERS, 'gift_order_status', status('5'), ok(order('5', '5.1'))],
    ['status, SOL', ORDERS, 'gift_order_status', status('5', '900', 'SOL'), ok(order('5', '0.031234567', {}, SOL))],
    ['status, not confirmed', ORDERS, 'gift_order_status', { order_id: ORDER_ID }, ok(order())],
    ['list', ORDERS, 'gift_list_orders', {}, ok({ orders: [order(), order('25.5', '25.55', { next_action: WAIT })] })],
  ];
  it('complete answers and upstream calls', async () => {
    const seen: Record<string, string> = {};
    for (const [name, env, tool, args, reply, headers] of CASES) {
      const { raw, calls } = await call(env, tool, args, reply, headers);
      seen[name] = sha256Hex(JSON.stringify([raw, calls])).slice(0, 16);
    }
    expect(Object.keys(seen)).toHaveLength(CASES.length);
    expect(seen).toMatchInlineSnapshot(`
      {
        "create, new": "079ea0451e352193",
        "create, new, another total": "a21f010ee7cb05b5",
        "create, new, waiting": "d4a45611e73b3dd1",
        "create, new, waiting, another total": "a21f010ee7cb05b5",
        "create, quote not payable": "e53fa22257081898",
        "create, stored": "56dd8c23d4b92d58",
        "detail, bearer of another tool": "bf1521f821b6e9f1",
        "detail, bearer token": "f29426dd0209ea82",
        "detail, malformed bearer token": "91a9d44a71c23054",
        "detail, no token": "bf1521f821b6e9f1",
        "detail, not found": "59dc83063f281401",
        "detail, one id missing in the schema": "912e2d921895d434",
        "detail, packages": "f29426dd0209ea82",
        "detail, packages, orders on": "e7f5c627fffb3695",
        "detail, range with min on the steps of its origin": "46653ed9130c09f4",
        "detail, range with the origin at min, as the Router sends it": "67c94c294d73ea89",
        "detail, range without an origin": "61e8ed8a6d668c0d",
        "list": "1d0a571d3512e5dc",
        "quote, another product": "b654d86aa2d7b669",
        "quote, custom amount": "cbf1cc39d89d87b2",
        "quote, custom amount off the step": "60bd3369eefd11bb",
        "quote, indicative": "30d3a8bdb6355317",
        "quote, not payable any more": "5b5d7e815e03496d",
        "quote, package": "471e52f7788d11e5",
        "quote, unknown status": "78fd04eebb99780d",
        "quote, without a product": "b654d86aa2d7b669",
        "search": "d025c08b52e47302",
        "status, 10": "f2884e2482257159",
        "status, 10, one unit over": "b555de4415be692f",
        "status, 10.01": "8c1e7422757f0be4",
        "status, 10.01, one unit over": "1d11e32563d864dc",
        "status, 5 with the largest real fee": "d59be4896900f92c",
        "status, 500": "b596d54017905acf",
        "status, 500, one unit over": "5572c5bec6f9ee0e",
        "status, SOL": "150ffa7ef89f9a96",
        "status, not confirmed": "b473c83af5c7217b",
      }
    `);
  });
});

describe('tightened before opening', () => {
  it.each([
    // total, the most that is shown, the least that is not
    ['0.5', '1.05', '1.050001'],
    ['1', '2.1', '2.100001'],
    ['9.99', '20.979', '20.979001'],
    ['10', '21', '21.000001'],
    ['10.01', '21.011', '21.011001'],
    ['500', '560', '560.000001'],
  ])('a total of %s allows at most %s to send', async (total, most, over) => {
    const read = async (amount: string) => (await call(ORDERS, 'gift_order_status', status(total), ok(order(total, amount)))).payload.next_action;
    for (const amount of [total, most]) expect(await read(amount)).toMatchObject({ type: 'pay', payment: { amount } });
    expect(await read(over)).toEqual({ type: 'do_not_pay', reason: 'amount_unexpected' });
    const made = await call(ORDERS, 'gift_create_order', create(total), ok(order(total, over), 201));
    expect(made.payload.next_action).toEqual({ type: 'do_not_pay', reason: 'amount_unexpected' });
    expect(made.raw).not.toMatch(/receiverAddress|0xcdcd/);
  });

  it('ten times a total of 1 is not shown', async () => {
    const out = await call(ORDERS, 'gift_order_status', status('1'), ok(order('1', '10')));
    expect(out.payload.next_action).toEqual({ type: 'do_not_pay', reason: 'amount_unexpected' });
  });

  it.each([
    ['one id with two face amounts', { packages: ['A=10', 'A=20'], ids: ['A', 'B'] }],
    ['one id twice on both sides', { packages: ['A=10', 'A=10'], ids: ['A', 'A'] }],
    ['the schema has an id twice', { packages: ['A=10', 'B=20'], ids: ['A', 'A'] }],
    ['the schema has another id', { packages: ['A=10', 'B=20'], ids: ['A', 'C'] }],
  ])('packages and schema differ: %s', async (_name, o) => {
    for (const env of [CATALOG, ORDERS]) {
      const out = await call(env, 'gift_product_detail', DETAIL, ok(detail(o)));
      expect(out.payload.error.code).toBe('PRODUCT_INCOMPLETE');
      expect(out.raw).not.toContain('Netflix');
    }
  });

  it('packages and schema in another order are the same set', async () => {
    expect((await call(CATALOG, 'gift_product_detail', DETAIL, ok(detail({ packages: ['A=10', 'B=20'], ids: ['B', 'A'] })))).payload.packages).toHaveLength(2);
  });

  it.each([
    // min 7, step 5, counted from 0: 7 and 12 cannot be bought.
    ['0', range('7'), 'Custom face_amount from 10 to 100 USD in steps of 5.', '10', '100'],
    ['8', range('7'), 'Custom face_amount from 8 to 98 USD in steps of 5.', '8', '98'],
    ['0.25', range('0.5', '0.5'), 'Custom face_amount from 0.75 to 99.75 USD in steps of 0.5.', '0.75', '99.75'],
  ])('custom amounts in the summary follow the step origin %s', async (origin, r, text, first, last) => {
    const body = detail({ range: r, origin });
    const out = await call(CATALOG, 'gift_product_detail', DETAIL, ok(body));
    expect(out.summary).toContain(text);
    expect(out.payload.range).toEqual(r);
    // Both amounts named are ones that gift_quote takes; min is not.
    const quoted = async (face_amount: string) => (await call(ORDERS, 'gift_quote', { ...CUSTOM, face_amount }, (m) => ok(m === 'GET' ? body : quote({ package_id: null, amount_type: 'custom', face: { amount: face_amount, currency: 'USD' } })))).payload;
    for (const amount of [first, last]) expect(await quoted(amount)).toMatchObject({ status: 'payable' });
    expect((await quoted(r.min)).error.code).toBe('BAD_VALUE');
  });

  it('no custom amount is named when none is valid or the origin cannot be read; without a package nothing can be bought', async () => {
    for (const [r, origins] of [[range('7', '500'), ['0']], [range('7'), ['x', 5, null]]] as const) for (const origin of origins) {
      const summary = async (packages: string[]) => (await call(ORDERS, 'gift_product_detail', DETAIL, ok(detail({ packages, range: r, origin })))).summary;
      expect(await summary(['25'])).toMatch(/No custom face_amount can be ordered now\. Use purchase_schema .* then gift_quote/);
      const none = await summary([]);
      expect(none).toMatch(/Not purchasable now: no package or amount can be chosen/);
      expect(none).not.toContain('buyable');
      expect(none).not.toMatch(/in steps of|then gift_quote/);
    }
  });

  it('a custom amount is not quoted for a product with a package id twice', async () => {
    const out = await call(ORDERS, 'gift_quote', { ...CUSTOM, face_amount: '20' }, ok(detail({ packages: ['A=10', 'A=20'] })));
    expect(out.payload.error.code).toBe('PRODUCT_INCOMPLETE');
    expect(out.calls.every((c) => c.startsWith('GET '))).toBe(true);
  });

  it('a 200 quote answer without a status is an unknown outcome, whatever else is missing', async () => {
    for (const json of [{}, { product_id: 'steam-usa' }, { status: 'x' }, { status: null, product_id: 'netflix-usa' }]) {
      const out = await call(ORDERS, 'gift_quote', QUOTE, ok(json));
      expect(out.payload.error, JSON.stringify(json)).toMatchObject({ code: 'OUTCOME_UNKNOWN', message: expect.stringMatching(/nothing may be paid.*at most once more/) });
    }
  });

  it('a malformed bearer token with a space is malformed, and nothing is sent', async () => {
    for (const authorization of ['Bearer gb_live_short extra', `Bearer ${TOKEN} extra`]) {
      const out = await call(CATALOG, 'gift_product_detail', DETAIL, ok(detail()), { authorization });
      expect(out.payload.error.code).toBe('GIFT_CREDENTIAL_MALFORMED');
      expect(out.calls).toEqual([]);
      expect(out.raw).not.toMatch(/gb_live_(short|TTT)/);
    }
  });

  it('a catalog error never names an order tool while only the catalog is on', async () => {
    for (const error of ['REQUOTE_REQUIRED', 'QUOTE_ALREADY_ORDERED', 'PURCHASE_PAUSED', 'NOT_FOUND']) {
      const out = await call(CATALOG, 'gift_product_detail', DETAIL, ok({ error, reason: 'quote_not_payable' }, 409));
      expect(out.raw).not.toMatch(/gift_(quote|create_order|order_status|list_orders)/);
    }
  });

  it('a new order that comes back without its details is incomplete, not "another order"', async () => {
    for (const json of [{ order_id: ORDER_ID }, order('25.5', '25.55', { product_id: undefined }), order('25.5', '25.55', { total: undefined }),
      order('25.5', '25.55', { total: undefined, next_action: { type: 'wait' } }), order('25.5', '25.55', { product_id: undefined, next_action: { type: 'wait' } })]) {
      const out = await call(ORDERS, 'gift_create_order', create(), ok(json, 201));
      expect(out.payload.next_action).toEqual({ type: 'do_not_pay', reason: 'instruction_invalid' });
      expect(out.summary).toMatch(/do NOT pay\. The payment instruction is incomplete/);
      expect(out.raw).not.toMatch(/receiverAddress|0xcdcd/);
    }
  });

  it('a custom amount of a product that is not for sale is refused before a quote', async () => {
    const quoted = (extra: Record<string, unknown>, face_amount = '30') =>
      call(ORDERS, 'gift_quote', { ...CUSTOM, face_amount }, (m) => ok(m === 'GET' ? detail({ range: range(), extra }) : quote({ package_id: null, amount_type: 'custom', face: { amount: face_amount, currency: 'USD' } })));
    const noSource = structuredClone(detail({ range: range() }).purchase_schema);
    noSource.properties.source['x-allowed-pairs'] = [];
    for (const [extra, text] of [
      [{ inventory_status: 'sold_out' }, /it is sold out/], [{ inventory_status: 'unknown' }, /stock is unknown/], [{ purchase_status: 'browse_only' }, /only lists this product/], [{ purchase_schema: noSource }, /no payment source is open/],
    ] as [Record<string, unknown>, RegExp][]) {
      // 25 is also the amount of a package.
      for (const face of ['30', '25']) {
        const out = await quoted(extra, face);
        expect(out.payload.error.code).toBe('NOT_FOR_SALE');
        expect(out.summary).toMatch(text);
        expect(out.summary).toMatch(/No quote was requested\.$/);
        expect(out.calls).toHaveLength(1);
        expect(out.calls[0]).toMatch(/^GET /);
      }
    }
    const out = await quoted({});
    expect(out.payload.status).toBe('payable');
    expect(out.calls).toHaveLength(2);
  });

  it('a payable quote whose total is not in USDC cannot be ordered', async () => {
    for (const currency of ['CAD', 'USD', 'USDT', 'usdc']) {
      const out = await call(ORDERS, 'gift_quote', QUOTE, ok(quote({ total: { amount: '30', currency } })));
      expect(out.payload, currency).toMatchObject({ status: 'not_orderable', reason: 'total_not_usdc', quote_id: null });
      expect(out.summary).toMatch(/total is not in USDC, so do NOT ask the user to confirm it/);
      expect(out.summary).not.toMatch(/Payable quote_id/);
    }
    const out = await call(ORDERS, 'gift_quote', QUOTE, ok(quote({ total: { amount: '30', currency: 'USDC' } })));
    expect(out.payload.status).toBe('payable');
    expect(out.payload.quote_id).toBeTruthy();
  });

  it('at the order limit the text does not send the user to a list of quotes, nor to an earlier quote', async () => {
    const out = await call(ORDERS, 'gift_quote', QUOTE, ok(quote({ quote_id: null, status: 'indicative', reason: 'order_limit_reached' })));
    expect(out.summary).toMatch(/gift_list_orders shows the existing orders, not open quotes/);
    expect(out.summary).toMatch(/do not order an earlier quote instead unless the user now asks for exactly that one/);
  });
});
