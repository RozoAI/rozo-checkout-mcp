import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleMcp, type Env } from '../src/index';
import { BRIDGE_CHAINS } from '../src/bridge';

/* The four gift order tools against the response shapes of the gift purchase API: quote, order, list and error
 * bodies as the API builds them, one per state. All ids, amounts and addresses are made up. */

const NOW = Date.parse('2026-12-08T10:05:00.000Z');
beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
afterEach(() => void vi.useRealTimers());

const TOKEN = 'gb_live_' + 'T'.repeat(43); // synthetic
const ON: Env = { EXPOSE_GIFT_TOOLS: 'true', EXPOSE_GIFT_ORDER_TOOLS: 'true' };
const QUOTE_ID = '6aca3fb4-a42b-44f8-8e81-87b457b73035', ORDER_ID = '858bf78f-f8c3-4d0c-88bd-3e63dda8a569', KEY = '3b241101-e2bb-4255-8caf-4136c566a962';
const EVM_DEPOSIT = `0x${'cd'.repeat(20)}`, SOL_DEPOSIT = '5'.repeat(43);
const PAY_BY = '2026-12-08T10:50:00.000Z';
const usdc = (amount: string | null) => ({ amount, currency: 'USDC' });

// ---- Response shapes ----

const NOTE = 'total is the Base USDC amount the order settles. The source network and bridge fee is added on the source side and shown in next_action.payment.amount after the order is created.';
const quoteBody = (extra: Record<string, unknown> = {}) => ({
  quote_id: QUOTE_ID, status: 'payable', product_id: 'netflix-usa', package_id: 'netflix-usa<&>30', face: { amount: '30', currency: 'USD' }, supplier: usdc('30.5'),
  service_fee: { ...usdc('0'), bps: 0 }, total: usdc('30.5'), source: { chainId: '8453', tokenSymbol: 'USDC' }, network_fee_note: NOTE, expires_at: '2026-12-08T10:20:00.000Z', ...extra,
});
const indicativeBody = (reason: string) => ({
  quote_id: null, status: 'indicative', reason, product_id: 'netflix-usa', package_id: 'netflix-usa<&>30', face: { amount: '30', currency: 'USD' }, supplier: usdc(null),
  service_fee: { ...usdc(null), bps: 0 }, total: usdc(null), source: { chainId: '8453', tokenSymbol: 'USDC' }, network_fee_note: 'Indicative only: no supplier invoice is frozen. Request a new quote to get a payable price.', expires_at: null,
});
const PAYMENT = { rozoPaymentId: '9ca1bdd2-139a-4960-86c8-023134987fa2', chainId: '8453', tokenSymbol: 'USDC', tokenAddress: BRIDGE_CHAINS.base.usdc, amount: '30.55', receiverAddress: EVM_DEPOSIT, decimals: 6 };
const PAY = { type: 'pay', payment: PAYMENT, pay_by: PAY_BY };
const orderBody = (extra: Record<string, unknown> = {}) => ({
  order_id: ORDER_ID, product_id: 'netflix-usa', brand: 'Netflix', country: 'US', package_id: 'netflix-usa<&>30', face: { amount: '30', currency: 'USD' }, total: usdc('30.5'),
  service_fee: { ...usdc('0'), bps: 0 }, payment_status: 'awaiting_funds', payout: { status: 'none' }, supplier_settlement: { status: 'none' }, fulfillment_status: 'pending',
  next_action: PAY, created_at: '2026-12-08T10:01:00.000Z', updated_at: '2026-12-08T10:01:00.000Z', ...extra,
});
const PAID = { payment_status: 'received', paid: usdc('30.55') };
const DONE = { status: 'completed', tx_hash: `0x${'1'.repeat(64)}` };
const WAIT = { type: 'wait', poll_after_seconds: 15 }, SUPPORT = { type: 'contact_support' }, REVIEW = { fulfillment_status: 'review_required', next_action: SUPPORT };
const CLAIM = { type: 'open_owner_claim_page', url: `https://gift.rozo.ai/claim-pk/${ORDER_ID}` };

/** Every state of an order: what the API sends, and what the summary has to say. Only `unpaid` may be paid. */
const STATES: [string, Record<string, unknown>, RegExp][] = [
  ['unpaid', {}, /pay exactly 30\.55 USDC on Base \(chainId 8453\).*If it was already sent, do NOT pay again/],
  ['opening, no instruction yet', { next_action: WAIT }, /wait; check again in about 15 seconds.*nothing to pay now/],
  ['payment seen, not confirmed', { payment_detected: true, next_action: WAIT }, /funds were already seen.*Do NOT pay again/],
  ['paid', { ...PAID, fulfillment_status: 'processing', next_action: WAIT }, /payment_status received; payout none; .*nothing to pay now/],
  ['paid, payout started', { ...PAID, payout: { status: 'started' }, fulfillment_status: 'processing', next_action: WAIT }, /payout started/],
  ['supplier being paid', { ...PAID, payout: DONE, supplier_settlement: { status: 'paying' }, fulfillment_status: 'processing', next_action: WAIT }, /supplier_settlement paying/],
  ['supplier paid', { ...PAID, payout: DONE, supplier_settlement: { status: 'paid' }, fulfillment_status: 'processing', next_action: WAIT }, /supplier_settlement paid; fulfillment_status processing/],
  ['delivered', { ...PAID, payout: DONE, supplier_settlement: { status: 'paid' }, fulfillment_status: 'ready_to_claim', next_action: CLAIM }, /ready to claim at https:\/\/gift\.rozo\.ai\/claim-pk\/.*cannot claim or reveal the card code/],
  ['claimed', { ...PAID, payout: DONE, supplier_settlement: { status: 'paid' }, fulfillment_status: 'completed', next_action: { type: 'none' } }, /nothing to do/],
  ['underpaid', { payment_status: 'review_required', case_reason: 'UNDERPAID', ...REVIEW }, /contact Rozo support.*Do not pay again/],
  ['paid too late', { payment_status: 'review_required', case_reason: 'LATE_PAYIN', ...REVIEW }, /contact Rozo support.*Do not pay again/],
  ['failed at the supplier', { ...PAID, payout: DONE, case_reason: 'SUPPLIER_SETTLEMENT_FAILED', ...REVIEW }, /contact Rozo support.*Do not pay again/],
  ['payment returned', { payment_status: 'review_required', case_reason: 'PAYIN_RETURNED_UPSTREAM', ...REVIEW }, /contact Rozo support.*Do not pay again/],
  ['paid, refund by hand', { ...PAID, ...REVIEW }, /contact Rozo support.*Do not pay again/],
  ['expired', { payment_status: 'expired', next_action: { type: 'requote' } }, /do NOT pay this order any more\. If a payment was sent.*do not buy a replacement.*Only if nothing was sent, get a new quote/],
  ['never opened', { payment_status: 'expired', case_reason: 'PAYMENT_OPEN_REFUSED:HTTP_503', next_action: { type: 'requote' } }, /Only if nothing was sent, get a new quote/],
];

// ---- Harness ----

type Reply = { status: number; json?: unknown; text?: string; headers?: Record<string, string> } | 'throw';
function api(reply: Reply | ((method: string, path: string) => Reply)) {
  const calls: { method: string; path: string; body: any; headers: Record<string, string> }[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    const c = { method: init?.method ?? 'GET', path: new URL(url).pathname, body: init?.body ? JSON.parse(String(init.body)) : null, headers: init?.headers as Record<string, string> };
    calls.push(c);
    const r = typeof reply === 'function' ? reply(c.method, c.path) : reply;
    if (r === 'throw') throw new TypeError('network down');
    return new Response(r.text ?? JSON.stringify(r.json), { status: r.status, headers: r.headers });
  }) as unknown as typeof fetch;
  return { fn, calls };
}
async function call(name: string, args: unknown, fn: typeof fetch) {
  const res = await handleMcp(
    new Request('https://mcp.rozo.ai/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', 'x-rozo-gift-buyer-token': TOKEN },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }), fn, ON);
  const raw = await res.text(), result = JSON.parse(raw).result;
  return { isError: Boolean(result.isError), summary: result.content[0].text as string, payload: result.structuredContent as any, raw };
}
const QUOTE = { product_id: 'netflix-usa', package_id: 'netflix-usa<&>30', chainId: '8453', tokenSymbol: 'USDC' };
const CREATE = { quote_id: QUOTE_ID, product_id: 'netflix-usa', total: '30.5', chainId: '8453', tokenSymbol: 'USDC', idempotency_key: KEY };
const { quote_id: _q, idempotency_key: _k, ...CONFIRMED } = CREATE;
const STATUS = { order_id: ORDER_ID, ...CONFIRMED };
const NO_INSTRUCTION = /pay exactly|receiverAddress|0xcdcd|5{43}/;
const without = ({ network_fee_note: _n, ...rest }: Record<string, unknown>) => rest;

// ---- Tests ----

/** A complete purchase schema: gift_quote reads the detail for a custom amount and refuses an incomplete one. */
const schemaOf = (range: Record<string, string>, packages: string[] = [], origin?: unknown) => ({
  type: 'object',
  properties: {
    product_id: { const: 'netflix-usa' }, package_id: { type: 'string', enum: packages },
    face_amount: { type: 'string', 'x-minimum': range.min, 'x-maximum': range.max, 'x-step': range.step, ...(origin !== undefined ? { 'x-step-origin': origin } : {}) },
    source: { type: 'object', properties: { chainId: { enum: ['8453'] } }, 'x-allowed-pairs': [{ chainId: '8453', tokenSymbol: 'USDC' }] },
  },
});

describe('gift_quote', () => {
  it('payable: every field, for a package, a custom amount and a coin with an estimate', async () => {
    const sol = { chainId: '900', tokenSymbol: 'SOL' };
    for (const body of [quoteBody(), quoteBody({ source: sol, source_estimate: { amount: '0.152345678', currency: 'SOL' } }), quoteBody({ network_fee: usdc('0.305') })]) {
      const { fn, calls } = api({ status: 200, json: body });
      const out = await call('gift_quote', { ...QUOTE, ...body.source }, fn);
      expect(out.payload).toEqual(without(body));
      expect(out.summary).toMatch(/total 30\.5 USDC.*Payable quote_id .*explicit confirmation/);
      expect(calls).toHaveLength(1);
    }
    const custom = quoteBody({ package_id: null, amount_type: 'custom' });
    const range = { min: '15', max: '250', step: '5', currency: 'USD' };
    const detail = {
      product_id: 'netflix-usa', brand: 'Netflix', category: 'gift_card', country: 'US', face_currency: 'USD', inventory_status: 'available', observed_at: null, purchase_status: 'buyable',
      packages: [], range, purchase_schema: schemaOf(range),
    };
    const { package_id: _p, ...rest } = QUOTE;
    const out = await call('gift_quote', { ...rest, face_amount: '30' }, api((m) => ({ status: 200, json: m === 'GET' ? detail : custom })).fn);
    expect(out.payload).toEqual(without(custom));
  });

  it.each([
    ['daily invoices of the channel', { status: 429, json: { error: 'DELEGATION_QUOTA_REACHED', reason: 'daily_invoice_limit', message: 'text' }, headers: { 'retry-after': '50100' } }, 'DELEGATION_QUOTA_REACHED', /today's limit.*00:00 UTC.*Wait 50100 seconds/],
    ['daily orders of the channel', { status: 429, json: { error: 'DELEGATION_QUOTA_REACHED', reason: 'daily_order_limit', message: 'text' }, headers: { 'retry-after': '50100' } }, 'DELEGATION_QUOTA_REACHED', /today's limit/],
    ['hourly invoices of the buyer', { status: 429, json: { error: 'RATE_LIMITED' }, headers: { 'retry-after': '3600' } }, 'RATE_LIMITED', /Wait 3600 seconds/],
    ['limits not configured', { status: 503, json: { error: 'PURCHASE_PAUSED', reason: 'delegation_quota_unconfigured', message: 'text' } }, 'PURCHASE_PAUSED', /not open right now/],
  ] as [string, Reply, string, RegExp][])('refused by a limit: %s', async (_name, reply, code, text) => {
    const { fn, calls } = api(reply);
    const out = await call('gift_quote', QUOTE, fn);
    expect(out.payload.error.code).toBe(code);
    expect(out.payload.error.message).toMatch(text);
    expect(calls).toHaveLength(1);
  });

  it('refused by the open invoices or orders of the buyer: not orderable, and no further quotes', async () => {
    const out = await call('gift_quote', QUOTE, api({ status: 200, json: indicativeBody('order_limit_reached') }).fn);
    expect(out.payload).toMatchObject({ status: 'indicative', reason: 'order_limit_reached', quote_id: null });
    expect(out.summary).toMatch(/cannot be ordered\. This buyer has too many open quotes or orders.*do not ask for more quotes now/);
    for (const reason of ['purchase_paused', 'browse_only', 'inventory_unknown', 'supplier_unavailable', 'limit_exceeded']) {
      expect((await call('gift_quote', QUOTE, api({ status: 200, json: indicativeBody(reason) }).fn)).summary).toMatch(new RegExp(`reason ${reason}\\): it cannot be ordered\\. Do not repeat`));
    }
  });

  it('a quote with an unknown status is an unknown outcome, and an indicative one never has a quote_id', async () => {
    for (const status of [undefined, null, '', 'PAYABLE', 'frozen', 1]) {
      const out = await call('gift_quote', QUOTE, api({ status: 200, json: quoteBody({ status }) }).fn);
      expect(out.payload.error, String(status)).toMatchObject({ code: 'OUTCOME_UNKNOWN', message: expect.stringMatching(/invoice may have been reserved/) });
      expect(out.raw).not.toContain(QUOTE_ID);
    }
    const out = await call('gift_quote', QUOTE, api({ status: 200, json: { ...indicativeBody('purchase_paused'), quote_id: QUOTE_ID } }).fn);
    expect(out.payload).toMatchObject({ status: 'indicative', quote_id: null });
    expect(out.raw).not.toContain(QUOTE_ID);
  });

  it('every quote answer that cannot be read says that an invoice may be reserved and allows one more try', async () => {
    const bodies = [{}, [], null, 'x', { status: 'payable' }, quoteBody({ status: undefined }), quoteBody({ product_id: undefined }), quoteBody({ quote_id: null }), quoteBody({ quote_id: 'x' }), quoteBody({ total: undefined }), quoteBody({ total: { amount: 30.5, currency: 'USDC' } }), quoteBody({ source: undefined }), quoteBody({ expires_at: null }), quoteBody({ expires_at: 'soon' })];
    for (const json of bodies) {
      const out = await call('gift_quote', QUOTE, api({ status: 200, json }).fn);
      expect(out.summary, JSON.stringify(json)).toMatch(/invoice may (already be|have been) reserved.*at most once more/);
      expect(out.raw).not.toContain(QUOTE_ID);
    }
  });

  it('an unknown outcome says that an invoice may be reserved and that nothing may be paid', async () => {
    for (const r of ['throw', { status: 502, text: 'bad gateway' }, { status: 200, text: 'x' }] as Reply[]) {
      const { fn, calls } = api(r);
      const out = await call('gift_quote', QUOTE, fn);
      expect(out.payload.error).toMatchObject({ code: 'OUTCOME_UNKNOWN', message: expect.stringMatching(/invoice may have been reserved.*nothing may be paid.*at most once more/) });
      expect(calls).toHaveLength(1);
    }
  });
});

describe('gift_quote: custom amounts', () => {
  const ask = async (face_amount: string, range: Record<string, string>, packages: string[] = [], origin?: unknown) => {
    const detail = {
      product_id: 'netflix-usa', brand: 'Netflix', category: 'gift_card', country: 'US', face_currency: range.currency, inventory_status: 'available', observed_at: null, purchase_status: 'buyable',
      packages: packages.map((face) => ({ package_id: `netflix-usa<&>${face}`, face_amount: face })), range,
      purchase_schema: schemaOf(range, packages.map((face) => `netflix-usa<&>${face}`), origin),
    };
    const { fn, calls } = api((m) => ({ status: 200, json: m === 'GET' ? detail : quoteBody({ package_id: null, amount_type: 'custom', face: { amount: face_amount, currency: range.currency } }) }));
    const { package_id: _p, ...rest } = QUOTE;
    const out = await call('gift_quote', { ...rest, face_amount }, fn);
    return { ...out, quoted: calls.some((c) => c.method === 'POST') };
  };
  const USD = { min: '15', max: '250', step: '5', currency: 'USD' };

  it.each([
    ['26', USD, [], undefined, ['25', '30']],
    ['25.01', USD, [], undefined, ['25', '30']],
    ['14.99', USD, [], undefined, ['15']],
    ['250.01', USD, [], undefined, ['250']],
    // A package value is valid too, inside or outside the range.
    ['26', USD, ['27', '100'], undefined, ['25', '27']],
    ['12', USD, ['10'], undefined, ['10', '15']],
    ['300', USD, ['500'], undefined, ['250', '500']],
    // The step counts from min, not from zero.
    ['10', { min: '7', max: '100', step: '5', currency: 'USD' }, [], undefined, ['7', '12']],
    ['0.3', { min: '0.1', max: '1', step: '0.15', currency: 'USD' }, [], undefined, ['0.25', '0.4']],
    // Or from the origin the schema names.
    ['12', { min: '7', max: '100', step: '5', currency: 'USD' }, [], '0', ['10', '15']],
    ['5', { min: '7', max: '100', step: '5', currency: 'USD' }, [], '0', ['10']],
    ['100.5', { min: '7', max: '99', step: '5', currency: 'USD' }, [], '0', ['95']],
    // A currency without decimals has a whole step.
    ['1000.50', { min: '1000', max: '5000', step: '1', currency: 'JPY' }, [], undefined, ['1000', '1001']],
  ] as [string, Record<string, string>, string[], string | undefined, string[]][])('%s is refused before a quote: %j %j origin %s -> %j', async (face, range, packages, origin, nearest) => {
    const out = await ask(face, range, packages, origin);
    expect(out.payload.error.code).toBe('BAD_VALUE');
    expect(out.payload).toMatchObject({ nearest, range });
    expect(out.payload.error.message).toContain(`Nearest valid amounts: ${nearest.join(' and ')} ${range.currency}. No quote was requested.`);
    expect(out.quoted).toBe(false);
  });

  it.each([
    ['15', USD, [], undefined], ['25', USD, [], undefined], ['25.00', USD, [], undefined], ['250', USD, [], undefined], ['27', USD, ['27'], undefined],
    ['12', { min: '7', max: '100', step: '5', currency: 'USD' }, [], undefined], ['0.1', { min: '0.1', max: '1', step: '0.1', currency: 'USD' }, [], undefined], ['0.3', { min: '0.1', max: '1', step: '0.1', currency: 'USD' }, [], undefined],
    ['10', { min: '7', max: '100', step: '5', currency: 'USD' }, [], '0'], ['999999999.99', { min: '0.01', max: '999999999.99', step: '0.01', currency: 'USD' }, [], undefined],
  ] as [string, Record<string, string>, string[], string | undefined][])('%s is quoted: %j %j origin %s', async (face, range, packages, origin) => {
    expect((await ask(face, range, packages, origin)).quoted).toBe(true);
  });

  it('a step origin that is there but cannot be read refuses the amount; it is never replaced by min', async () => {
    const range = { min: '7', max: '100', step: '5', currency: 'USD' };
    for (const origin of [null, '', 7, 'x', '1e1', '-1', '0.001', {}]) {
      const out = await ask('12', range, ['10'], origin);
      expect(out.payload.error.code, JSON.stringify(origin)).toBe('PRODUCT_INCOMPLETE');
      expect(out.summary).toMatch(/could not be read.*No quote was requested/);
      expect(out.payload.nearest).toBeUndefined();
      expect(out.quoted).toBe(false);
      // A package value needs no step.
      expect((await ask('10', range, ['10'], origin)).quoted).toBe(true);
    }
  });

  it('a range without a usable step is an incomplete product', async () => {
    for (const step of ['0', '0.00', '-1', 'x', '0.001']) {
      const out = await ask('25', { ...USD, step }, ['10']);
      expect(out.payload.error.code).toBe('PRODUCT_INCOMPLETE');
      expect(out.quoted).toBe(false);
    }
  });
});

describe('gift_create_order', () => {
  it('created (201): the order and its instruction, for each payable method', async () => {
    // Decimals are stated for USDC on Base and on Solana only.
    const rows: [string, string, string, string, number | undefined][] = [
      ['1', 'USDC', BRIDGE_CHAINS.ethereum.usdc, '31.2', undefined], ['1', 'USDT', BRIDGE_CHAINS.ethereum.usdt, '31.2', undefined],
      ['56', 'USDC', BRIDGE_CHAINS.bnb.usdc, '30.550000000000000001', undefined], ['56', 'USDT', BRIDGE_CHAINS.bnb.usdt, '30.55', undefined],
      ['137', 'USDC', BRIDGE_CHAINS.polygon.usdc, '30.5', undefined], ['137', 'USDT', BRIDGE_CHAINS.polygon.usdt, '30.55', undefined],
      ['42161', 'USDC', BRIDGE_CHAINS.arbitrum.usdc, '30.55', undefined], ['42161', 'USDT', BRIDGE_CHAINS.arbitrum.usdt, '30.55', undefined],
      ['8453', 'USDC', BRIDGE_CHAINS.base.usdc, '30.55', 6],
      ['900', 'USDC', BRIDGE_CHAINS.solana.usdc, '30.55', 6], ['900', 'USDT', BRIDGE_CHAINS.solana.usdt, '30.55', 6], ['900', 'SOL', 'native', '0.152345678', 9],
    ];
    for (const [chainId, tokenSymbol, tokenAddress, amount, decimals] of rows) {
      const payment = { rozoPaymentId: PAYMENT.rozoPaymentId, chainId, tokenSymbol, tokenAddress, amount, receiverAddress: chainId === '900' ? SOL_DEPOSIT : EVM_DEPOSIT, ...(decimals ? { decimals } : {}) };
      const body = orderBody({ next_action: { ...PAY, payment } });
      const { fn, calls } = api({ status: 201, json: body });
      const out = await call('gift_create_order', { ...CREATE, chainId, tokenSymbol }, fn);
      expect(out.payload, `${chainId} ${tokenSymbol}`).toEqual(body);
      expect(out.summary).toContain(`pay exactly ${amount} ${tokenSymbol} on `);
      expect(/This coin has no fixed price/.test(out.summary)).toBe(tokenSymbol === 'SOL');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/orders', body: { quote_id: QUOTE_ID, payment_method: 'wallet', delivery: { channel: 'chat' } }, headers: { 'idempotency-key': KEY } });
    }
  });

  it('replayed (200): the stored order without its instruction, which may be paid already', async () => {
    const out = await call('gift_create_order', CREATE, api({ status: 200, json: orderBody() }).fn);
    expect(out.payload).toEqual(orderBody({ payment_status: 'not_refreshed', next_action: { type: 'read_order_status' } }));
    expect(out.summary).toMatch(/payment_status not_refreshed.*Before the user pays or orders again, call gift_order_status with this order_id.*already sent a payment, do NOT pay again.*not a new purchase/);
    expect(out.raw).not.toMatch(NO_INSTRUCTION);
    // A stored order that ran out may have been paid in time.
    const old = await call('gift_create_order', CREATE, api({ status: 200, json: orderBody({ payment_status: 'expired', next_action: { type: 'requote' } }) }).fn);
    expect(old.payload).toEqual(out.payload);
    expect(old.raw).not.toMatch(/expired|gift_quote/);
  });

  it('replayed (200): a review, a finished or a paid order says that it may be out of date', async () => {
    for (const [name, extra] of STATES) {
      const out = await call('gift_create_order', CREATE, api({ status: 200, json: orderBody(extra) }).fn);
      expect(out.summary, name).toMatch(/(may be out of date: call gift_order_status with this order_id|Before the user pays or orders again, call gift_order_status with this order_id).*not a new purchase\)$/);
      expect(out.raw).not.toMatch(NO_INSTRUCTION);
      const made = await call('gift_create_order', CREATE, api({ status: 201, json: orderBody(extra) }).fn);
      expect(made.summary, name).not.toMatch(/out of date/);
    }
  });

  it('the price changed or the quote ended (409): requote, nothing to pay', async () => {
    for (const reason of ['pricing_changed', 'quote_expired', 'settlement_changed', 'source_unavailable', 'limit_exceeded', 'quote_not_payable']) {
      const out = await call('gift_create_order', CREATE, api({ status: 409, json: { error: 'REQUOTE_REQUIRED', reason } }).fn);
      expect(out.payload).toMatchObject({ error: { code: 'REQUOTE_REQUIRED', message: expect.stringMatching(/ask the user to confirm it again/) }, reason, idempotency_key: KEY });
      expect(/Check gift_list_orders and then gift_order_status first/.test(out.summary)).toBe(reason === 'quote_not_payable');
    }
  });

  it('an order that is not what the user confirmed is not shown for payment, new or replayed', async () => {
    const other = { ...PAY, payment: { ...PAYMENT, chainId: '42161', tokenAddress: BRIDGE_CHAINS.arbitrum.usdc } };
    for (const extra of [{ total: usdc('30.6') }, { total: { amount: '30.5', currency: 'USD' } }, { product_id: 'steam-usa' }, { product_id: undefined }, { next_action: other }, { next_action: WAIT, total: usdc('99') }]) {
      for (const status of [200, 201]) {
        const out = await call('gift_create_order', CREATE, api({ status, json: orderBody(extra) }).fn);
        expect(out.payload.next_action, JSON.stringify(extra)).toMatchObject({ type: 'do_not_pay' });
        expect(out.payload.order_id).toBe(ORDER_ID);
        expect(out.raw).not.toMatch(NO_INSTRUCTION);
      }
    }
    const out = await call('gift_create_order', CREATE, api({ status: 201, json: orderBody({ product_id: 'steam-usa' }) }).fn);
    expect(out.payload.next_action.reason).toBe('not_as_confirmed');
    expect(out.summary).toMatch(/not the one given as confirmed by the user.*Do not create another order now/);
    // The same total, written differently.
    expect((await call('gift_create_order', { ...CREATE, total: '30.50', chainId: 8453, tokenSymbol: 'usdc' }, api({ status: 201, json: orderBody() }).fn)).payload).toEqual(orderBody());
  });

  it('bad confirmed values are refused before any request', async () => {
    const { fn, calls } = api({ status: 201, json: orderBody() });
    for (const extra of [{ total: '' }, { total: '30,5' }, { total: '1e3' }, { total: '-1' }, { product_id: 'Netflix' }, { chainId: '1500' }, { chainId: '1', tokenSymbol: 'ETH' }, { tokenSymbol: 'DAI' }]) {
      expect((await call('gift_create_order', { ...CREATE, ...extra }, fn)).payload.error.code, JSON.stringify(extra)).toBe('BAD_VALUE');
    }
    expect(calls).toHaveLength(0);
  });

  it('an unknown outcome: do not pay, no new quote, the same call again; one request', async () => {
    for (const r of ['throw', { status: 500, json: { error: 'INTERNAL' } }, { status: 503, text: 'busy' }, { status: 201, text: '<html>' }, { status: 201, json: {} }] as Reply[]) {
      const { fn, calls } = api(r);
      const out = await call('gift_create_order', CREATE, fn);
      expect(out.payload).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' }, idempotency_key: KEY });
      expect(out.summary).toMatch(/Do not pay anything, do not request a new quote and do not start another order.*SAME quote_id and the SAME idempotency_key.*gift_list_orders and then gift_order_status/);
      expect(calls).toHaveLength(1);
    }
  });

  it('a credential refused on create: an order may exist', async () => {
    const out = await call('gift_create_order', CREATE, api({ status: 401, json: { error: 'UNAUTHENTICATED' } }).fn);
    expect(out.payload.error).toMatchObject({ code: 'UNAUTHENTICATED', message: expect.stringMatching(/the order may exist all the same: do not pay anything/) });
    expect((await call('gift_order_status', { order_id: ORDER_ID }, api({ status: 401, json: { error: 'UNAUTHENTICATED' } }).fn)).summary).not.toMatch(/may exist/);
  });
});

describe('recovery after a lost answer', () => {
  it('one order and one payment, through create, repeats, list and status', async () => {
    // A backend with state: one order per quote; only a read of the order looks for a payment.
    const orders = new Map<string, Record<string, unknown>>();
    let paid = false, lose = true;
    const fn = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const answer = (status: number, json: unknown) => new Response(JSON.stringify(json), { status });
      if (init?.method === 'POST') {
        const { quote_id } = JSON.parse(String(init.body));
        const known = orders.get(quote_id);
        if (known) return answer(200, known);
        orders.set(quote_id, orderBody());
        if (lose) { lose = false; throw new TypeError('timeout'); }
        return answer(201, orders.get(quote_id));
      }
      if (path === '/v1/orders') return answer(200, { orders: [...orders.values()] });
      if (paid) orders.set(QUOTE_ID, orderBody({ ...PAID, fulfillment_status: 'processing', next_action: WAIT }));
      return answer(200, orders.get(QUOTE_ID));
    }) as unknown as typeof fetch;

    expect((await call('gift_create_order', CREATE, fn)).payload).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' }, idempotency_key: KEY });
    const again = await call('gift_create_order', CREATE, fn);
    const otherKey = await call('gift_create_order', { ...CREATE, idempotency_key: 'another-key-0001' }, fn);
    for (const out of [again, otherKey]) {
      expect(out.payload).toMatchObject({ order_id: ORDER_ID, payment_status: 'not_refreshed', next_action: { type: 'read_order_status' } });
      expect(out.raw).not.toMatch(NO_INSTRUCTION);
    }
    expect((await call('gift_order_status', STATUS, fn)).payload.next_action.type).toBe('pay');
    paid = true;
    const listed = await call('gift_list_orders', {}, fn);
    expect(listed.payload.orders).toMatchObject([{ order_id: ORDER_ID, payment_status: 'not_refreshed', next_action: { type: 'read_order_status' } }]);
    expect(listed.raw).not.toMatch(NO_INSTRUCTION);
    const read = await call('gift_order_status', STATUS, fn);
    expect(read.payload).toMatchObject({ payment_status: 'received', next_action: { type: 'wait' } });
    expect(read.raw).not.toMatch(NO_INSTRUCTION);
    expect((await call('gift_create_order', CREATE, fn)).payload).toMatchObject({ payment_status: 'received', next_action: { type: 'wait' } });
    expect(orders.size).toBe(1);
  });
});

describe('gift_order_status and gift_list_orders', () => {
  it.each(STATES)('%s: every field, and only an unpaid order can be paid', async (name, extra, text) => {
    const body = orderBody(extra);
    const one = await call('gift_order_status', STATUS, api({ status: 200, json: body }).fn);
    expect(one.payload).toEqual(body);
    expect(one.summary).toMatch(text);
    expect(NO_INSTRUCTION.test(one.raw)).toBe(name === 'unpaid');
    const listed = await call('gift_list_orders', {}, api({ status: 200, json: { orders: [body] } }).fn);
    // The list is a stored state: never "unpaid" or "expired", never a reason to pay or to buy again.
    const seen = name === 'payment seen, not confirmed';
    const open = ['awaiting_funds', 'expired'].includes(body.payment_status);
    if (name === 'delivered') {
      // It may have been claimed since.
      expect(listed.payload.orders).toEqual([{ ...body, fulfillment_status: 'not_refreshed', next_action: { type: 'read_order_status' } }]);
      expect(listed.summary).toMatch(/Whether the card can be claimed also comes only from gift_order_status.*Rozo claim page/);
      expect(listed.raw).not.toMatch(/ready_to_claim|ready to claim|claim-pk/);
    } else expect(listed.payload.orders).toEqual([open ? { ...body, payment_status: 'not_refreshed', ...(seen ? {} : { next_action: { type: 'read_order_status' } }) } : body]);
    if (open && !seen) expect(listed.summary).toMatch(/Before the user pays or orders again, call gift_order_status/);
    expect(listed.summary).toMatch(/this list alone never shows that an order is unpaid or that a new order is safe/);
    expect(listed.raw).not.toMatch(/awaiting_funds|"expired"|gift_quote/);
    expect(listed.raw).not.toMatch(NO_INSTRUCTION);
  });

  it('the instruction needs the four confirmed values, and the order has to match them', async () => {
    const ask = (args: Record<string, unknown>, extra: Record<string, unknown> = {}) => call('gift_order_status', { order_id: ORDER_ID, ...args }, api({ status: 200, json: orderBody(extra) }).fn);
    const partial = Object.keys(CONFIRMED).map((k) => Object.fromEntries(Object.entries(CONFIRMED).filter(([x]) => x !== k)));
    for (const args of [{}, ...partial]) {
      const out = await ask(args);
      expect(out.payload.next_action).toEqual({ type: 'do_not_pay', reason: 'confirmation_missing', pass: ['product_id', 'total', 'chainId', 'tokenSymbol'] });
      expect(out.summary).toMatch(/do NOT pay yet.*with this order_id and product_id, total, chainId and tokenSymbol.*not from this answer.*ask the user/);
      expect(out.raw).not.toMatch(NO_INSTRUCTION);
    }
    for (const other of [{ product_id: 'steam-usa' }, { total: '30.49' }, { total: '30,5' }, { total: '' }, { chainId: '900' }, { chainId: '1500' }, { tokenSymbol: 'USDT' }]) {
      const out = await ask({ ...CONFIRMED, ...other });
      expect(out.payload.next_action, JSON.stringify(other)).toEqual({ type: 'do_not_pay', reason: 'not_as_confirmed' });
      expect(out.summary).toMatch(/Never try other values/);
      expect(out.raw).not.toMatch(NO_INSTRUCTION);
    }
    expect((await ask({ ...CONFIRMED, total: '30.50', chainId: 8453, tokenSymbol: 'usdc' })).payload.next_action).toEqual(PAY);
    // Any other state is told without them, and also when they differ.
    for (const args of [{}, { ...CONFIRMED, total: '99' }]) {
      for (const [name, extra, text] of STATES) if (!['unpaid', 'opening, no instruction yet'].includes(name)) expect((await ask(args, extra)).summary, name).toMatch(text);
    }
  });

  it('an order created as "wait" with the quote of another coin never shows its instruction', async () => {
    const sol = { ...PAY, payment: { ...PAYMENT, chainId: '900', tokenAddress: BRIDGE_CHAINS.solana.usdc, receiverAddress: SOL_DEPOSIT } };
    const made = await call('gift_create_order', CREATE, api({ status: 201, json: orderBody({ next_action: WAIT }) }).fn);
    expect(made.payload.next_action).toEqual(WAIT);
    expect(made.summary).toMatch(/network and coin are not checked yet.*gift_order_status with this order_id and the product_id, total, chainId and tokenSymbol/);
    const opened = api({ status: 200, json: orderBody({ next_action: sol }) }).fn;
    for (const [args, reason] of [[STATUS, 'not_as_confirmed'], [{ order_id: ORDER_ID }, 'confirmation_missing']] as const) {
      const out = await call('gift_order_status', args, opened);
      expect(out.payload.next_action).toMatchObject({ type: 'do_not_pay', reason });
      expect(out.raw).not.toMatch(NO_INSTRUCTION);
    }
    // Another product or total is seen while it still waits.
    const early = await call('gift_order_status', { ...STATUS, total: '31' }, api({ status: 200, json: orderBody({ next_action: WAIT }) }).fn);
    expect(early.payload.next_action).toEqual({ type: 'do_not_pay', reason: 'not_as_confirmed' });
  });

  it('a stablecoin amount that does not fit the total is not shown', async () => {
    const status = (amount: string, total = '30.5') => call('gift_order_status', { ...STATUS, total }, api({ status: 200, json: orderBody({ total: usdc(total), next_action: { ...PAY, payment: { ...PAYMENT, amount } } }) }).fn);
    for (const amount of ['30.499999', '0.30', '43.550001', '305', '30550000']) {
      const out = await status(amount);
      expect(out.payload.next_action, amount).toEqual({ type: 'do_not_pay', reason: 'amount_unexpected' });
      expect(out.raw).not.toMatch(NO_INSTRUCTION);
    }
    for (const amount of ['30.5', '30.55', '43.55']) expect((await status(amount)).payload.next_action.type).toBe('pay');
  });

  it('the order of another buyer is the same "not found" as one that does not exist', async () => {
    const out = await call('gift_order_status', { order_id: ORDER_ID }, api({ status: 404, json: { error: 'NOT_FOUND' } }).fn);
    expect(out.payload).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found, or not visible to this buyer.' }, httpStatus: 404 });
  });

  it('a list is an error, never empty, when it cannot be read', async () => {
    for (const json of [{}, { orders: null }, { orders: {} }, { orders: [orderBody(), null] }, { orders: ['x'] }, { orders: [{}] }, { orders: [{ foo: 1 }] }, { orders: [orderBody(), {}] }, { orders: [orderBody({ order_id: undefined })] }, [], null]) {
      const out = await call('gift_list_orders', {}, api({ status: 200, json }).fn);
      expect(out.payload.error.code, JSON.stringify(json)).toBe('OUTCOME_UNKNOWN');
      expect(out.summary).not.toMatch(/No gift card orders/);
    }
    expect((await call('gift_list_orders', {}, api({ status: 200, json: { orders: [] } }).fn)).summary).toMatch(/^No gift card orders are listed\. This alone does not show that a new order is safe/);
  });

  it('the list has no pages: 20 orders say that there may be older ones', async () => {
    const many = (n: number) => ({ orders: Array.from({ length: n }, () => orderBody({ payment_status: 'expired', next_action: { type: 'requote' } })) });
    expect((await call('gift_list_orders', {}, api({ status: 200, json: many(20) }).fn)).summary).toMatch(/^20 order\(s\) \(the newest\); there may be older orders\. /);
    expect((await call('gift_list_orders', {}, api({ status: 200, json: many(19) }).fn)).summary).toMatch(/^19 order\(s\)\. /);
  });

  it('card material next to or inside an order never comes through', async () => {
    const card = { code: 'ABCD-EFGH-1234', pin: '9876', url: 'https://example.com/redeem' };
    for (const extra of [{ delivery: card }, card, { claim: card }, { next_action: { ...CLAIM, ...card, url: CLAIM.url } }, { case_reason: 'ABCD-EFGH-1234' }]) {
      const json = orderBody({ ...PAID, payout: DONE, supplier_settlement: { status: 'paid' }, fulfillment_status: 'ready_to_claim', next_action: CLAIM, ...extra });
      for (const out of [await call('gift_order_status', { order_id: ORDER_ID }, api({ status: 200, json }).fn), await call('gift_list_orders', {}, api({ status: 200, json: { orders: [json] } }).fn), await call('gift_order_status', { order_id: ORDER_ID }, api({ status: 409, json: { ...json, error: 'NOT_FOUND' } }).fn)]) {
        expect(out.raw).not.toMatch(/ABCD-EFGH|9876|example\.com/);
      }
    }
  });
});
