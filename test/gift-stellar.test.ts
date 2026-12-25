import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isStellarAccount } from '../src/address';
import { HASHED } from '../src/blacklist';
import { BRIDGE_CHAINS } from '../src/bridge';
import { handleMcp, type Env } from '../src/index';
import { sha256Hex } from '../src/sha256';

/* Gift cards paid with USDC on Stellar (EXPOSE_GIFT_STELLAR on). All ids, amounts and addresses are made up. The digest
 * of the shared address and the block list are replaced by digests of synthetic addresses. */

const hub = vi.hoisted(() => ({ digest: '', blocked: [] as string[] }));
vi.mock('../src/stellar-hub', () => ({ get STELLAR_HUB_SHA256() { return hub.digest; } }));
vi.mock('../src/blacklist', async (original) => {
  const real = await original<typeof import('../src/blacklist')>();
  return { ...real, isBlacklisted: (a: unknown) => real.blacklistMatcher([], hub.blocked)(a) };
});

/** A valid G address of 32 equal bytes. */
function account(fill: number): string {
  const bytes = [6 << 3, ...Array<number>(32).fill(fill)];
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  const bits = [...bytes, crc & 0xff, crc >> 8].map((b) => b.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{5}/g)!.map((x) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(x, 2)]).join('');
}
const HUB = account(7), OTHER = account(9);

const NOW = Date.parse('2026-12-08T10:05:00.000Z');
beforeEach(() => {
  hub.digest = sha256Hex(HUB);
  hub.blocked = [];
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});
afterEach(() => void vi.useRealTimers());

const TOKEN = 'gb_live_' + 'T'.repeat(43); // synthetic
const ON: Env = { EXPOSE_GIFT_TOOLS: 'true', EXPOSE_GIFT_ORDER_TOOLS: 'true', EXPOSE_GIFT_STELLAR: 'true' };
const QUOTE_ID = '6aca3fb4-a42b-44f8-8e81-87b457b73035', ORDER_ID = '858bf78f-f8c3-4d0c-88bd-3e63dda8a569', ORDER_2 = '7be8affb-f705-4ecb-bd50-459f26fbfc9b', KEY = '3b241101-e2bb-4255-8caf-4136c566a962';
const ISSUER = BRIDGE_CHAINS.stellar.usdc;
const MEMO = '00123456';
const SOURCE = { chainId: '1500', tokenSymbol: 'USDC' };
const usdc = (amount: string) => ({ amount, currency: 'USDC' });

// ---- Response shapes of the gift purchase API ----

const quoteBody = (source: unknown = { ...SOURCE, stellarWallet: true }) => ({
  quote_id: QUOTE_ID, status: 'payable', product_id: 'netflix-usa', package_id: 'netflix-usa<&>30', face: { amount: '30', currency: 'USD' }, supplier: usdc('30.5'),
  service_fee: { ...usdc('0'), bps: 0 }, total: usdc('30.5'), source, expires_at: '2026-12-08T10:20:00.000Z',
});
const PAYMENT = { rozoPaymentId: '9ca1bdd2-139a-4960-86c8-023134987fa2', ...SOURCE, tokenAddress: ISSUER, amount: '30.5', receiverAddress: HUB, memo: MEMO, stellarWallet: true };
const PAY_BY = '2026-12-08T10:50:00.000Z';
const pay = (payment: Record<string, unknown> = {}, pay_by = PAY_BY) => ({ next_action: { type: 'pay', payment: { ...PAYMENT, ...payment }, pay_by } });
const orderBody = (extra: Record<string, unknown> = {}) => ({
  order_id: ORDER_ID, product_id: 'netflix-usa', brand: 'Netflix', country: 'US', package_id: 'netflix-usa<&>30', face: { amount: '30', currency: 'USD' }, total: usdc('30.5'),
  service_fee: { ...usdc('0'), bps: 0 }, payment_status: 'awaiting_funds', payout: { status: 'none' }, supplier_settlement: { status: 'none' }, fulfillment_status: 'pending',
  ...pay(), created_at: '2026-12-08T10:01:00.000Z', updated_at: '2026-12-08T10:01:00.000Z', ...extra,
});
const WAIT = { type: 'wait', poll_after_seconds: 15 };

// ---- Harness ----

type Reply = { status: number; json: unknown } | 'throw';
function api(reply: Reply | ((method: string, path: string) => Reply)) {
  const calls: { method: string; path: string; body: any; headers: Record<string, string> }[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    const c = { method: init?.method ?? 'GET', path: new URL(url).pathname, body: init?.body ? JSON.parse(String(init.body)) : null, headers: init?.headers as Record<string, string> };
    calls.push(c);
    const r = typeof reply === 'function' ? reply(c.method, c.path) : reply;
    if (r === 'throw') throw new TypeError('network down');
    return new Response(JSON.stringify(r.json), { status: r.status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}
async function rpc(method: string, params: unknown, fn: typeof fetch = api('throw').fn, env: Env = ON) {
  const res = await handleMcp(new Request('https://mcp.rozo.ai/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-rozo-gift-buyer-token': TOKEN },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), fn, env);
  const raw = await res.text();
  return { raw, result: JSON.parse(raw).result };
}
async function call(name: string, args: unknown, fn: typeof fetch) {
  const { raw, result } = await rpc('tools/call', { name, arguments: args }, fn);
  return { summary: result.content[0].text as string, payload: result.structuredContent as any, raw };
}
const QUOTE = { product_id: 'netflix-usa', package_id: 'netflix-usa<&>30', ...SOURCE };
const CONFIRMED = { product_id: 'netflix-usa', total: '30.5', ...SOURCE };
const CREATE = { quote_id: QUOTE_ID, ...CONFIRMED, idempotency_key: KEY };
const STATUS = { order_id: ORDER_ID, ...CONFIRMED };
const status = (json: unknown, args: Record<string, unknown> = STATUS) => call('gift_order_status', args, api({ status: 200, json }).fn);

/** Nothing of an instruction, in the structured result or in the text. */
const INSTRUCTION = new RegExp(`pay exactly|receiverAddress|rozoPaymentId|"memo"|memoType|pay_by|${HUB}|${OTHER}|0*123456\\b`);
/** The order is refused by a new order (whichever answer is bad), a repeated one, a read and the list. */
async function refused(order: Record<string, any>, reason: string) {
  const read = await status(order);
  expect(read.payload.next_action).toEqual({ type: 'do_not_pay', reason });
  expect(read.summary).toMatch(/do NOT pay|Do NOT pay/);
  const outs = [
    read,
    await call('gift_create_order', CREATE, api((m) => ({ status: m === 'POST' ? 201 : 200, json: order })).fn),
    // The create answer is good, the order on record is not.
    await call('gift_create_order', CREATE, api((m) => (m === 'POST' ? { status: 201, json: orderBody() } : { status: 200, json: order })).fn),
    await call('gift_create_order', CREATE, api({ status: 200, json: order }).fn),
    await call('gift_list_orders', {}, api({ status: 200, json: { orders: [order] } }).fn),
  ];
  for (const out of outs) expect(out.raw).not.toMatch(INSTRUCTION);
  for (const out of outs.slice(1, 3)) expect(out.payload.next_action).toEqual({ type: 'do_not_pay', reason });
}

// ---- Tests ----

describe('the shared address on record', () => {
  it('is a digest that is not among the hashed entries of the block list', async () => {
    const { STELLAR_HUB_SHA256 } = await vi.importActual<typeof import('../src/stellar-hub')>('../src/stellar-hub');
    expect(STELLAR_HUB_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(HASHED).not.toContain(STELLAR_HUB_SHA256);
  });

  it('the synthetic addresses are valid', () => expect([HUB, OTHER].map(isStellarAccount)).toEqual([true, true]));
});

describe('gift_quote on Stellar', () => {
  it('always asks for the stellarWallet mode and warns before the user confirms', async () => {
    for (const chainId of ['1500', 1500]) {
      const { fn, calls } = api({ status: 200, json: quoteBody() });
      const out = await call('gift_quote', { ...QUOTE, chainId, tokenSymbol: 'usdc' }, fn);
      expect(calls.map((c) => c.body)).toEqual([{ product_id: 'netflix-usa', package_id: 'netflix-usa<&>30', source: { chainId: '1500', tokenSymbol: 'USDC', stellarWallet: true } }]);
      expect(out.payload).toEqual(quoteBody(SOURCE));
      expect(out.summary).toMatch(/source USDC on Stellar \(chainId 1500\).*Payable quote_id.*The amount to send is exactly total; no fee is added to it.*any other amount.*do not pay then, and contact Rozo support.*text memo.*required.*starts with G.*Pay only once/);
    }
  });

  it('another or no mode in the answer is not orderable', async () => {
    const sources = [SOURCE, { ...SOURCE, stellarWallet: false }, { ...SOURCE, stellarWallet: 'true' }, { ...SOURCE, stellarWallet: 1 }, { ...SOURCE, intent: 'stellar_payin_contracts' }, { ...SOURCE, stellarWallet: true, intent: 'stellar_payin_contracts' }, undefined, null];
    for (const source of sources) {
      const out = await call('gift_quote', QUOTE, api({ status: 200, json: { ...quoteBody(), source } }).fn);
      expect(out.payload, JSON.stringify(source)).toEqual({ status: 'not_orderable', reason: 'quote_mismatch', quote_id: null });
      expect(out.raw).not.toContain(QUOTE_ID);
    }
    // The mode without its chain and token.
    expect((await call('gift_quote', QUOTE, api({ status: 200, json: quoteBody({ stellarWallet: true }) }).fn)).payload).toMatchObject({ status: 'not_orderable', quote_id: null });
  });

  it('a total that cannot be sent on Stellar is not orderable', async () => {
    const quoted = (amount: unknown, source?: unknown) => ({ status: 200, json: { ...quoteBody(source), total: { amount, currency: 'USDC' } } });
    for (const amount of ['30.50000001', '0.00000001', '0', '0.0000000', '-30.5', '3.05e1', '1e-7', 30.5, null, undefined, '']) {
      const out = await call('gift_quote', QUOTE, api(quoted(amount)).fn);
      expect(out.payload, String(amount)).toMatchObject({ status: 'not_orderable', reason: 'amount_not_exact', quote_id: null });
      expect(out.summary).toMatch(/do NOT ask the user to confirm it and do not order it/);
      expect(out.raw).not.toContain(QUOTE_ID);
    }
    for (const amount of ['0.0000001', '30.5000001', '30.50000000', '30']) expect((await call('gift_quote', QUOTE, api(quoted(amount)).fn)).payload, amount).toMatchObject({ status: 'payable', quote_id: QUOTE_ID });
    // Another chain keeps its rule.
    const base = { chainId: '8453', tokenSymbol: 'USDC' };
    for (const amount of ['30.50000001', '0']) expect((await call('gift_quote', { ...QUOTE, ...base }, api(quoted(amount, base)).fn)).payload.status).toBe('payable');
  });

  it('XLM is refused before any request, and other coins never send the mode', async () => {
    const { fn, calls } = api({ status: 200, json: quoteBody({ chainId: '8453', tokenSymbol: 'USDC' }) });
    for (const [name, args] of [['gift_quote', QUOTE], ['gift_create_order', CREATE]] as const) {
      const out = await call(name, { ...args, tokenSymbol: 'XLM' }, fn);
      expect(out.payload.error).toMatchObject({ code: 'BAD_VALUE', message: expect.stringMatching(/with XLM on Stellar is not available/) });
    }
    expect(calls).toEqual([]);
    expect((await call('gift_quote', { ...QUOTE, chainId: '8453' }, fn)).payload.status).toBe('payable');
    expect(calls[0]!.body.source).toEqual({ chainId: '8453', tokenSymbol: 'USDC' });
  });

  it('gift_product_detail lists USDC on Stellar as a source, not XLM', async () => {
    const pair = { chainId: '1500', tokenSymbol: 'USDC' };
    const source = (pairs: unknown[]) => ({ type: 'object', properties: { chainId: { type: 'string', enum: ['1500'] } }, 'x-allowed-pairs': pairs });
    const detail = (pairs: unknown[]) => ({
      product_id: 'netflix-usa', brand: 'Netflix', category: 'gift_card', country: 'US', face_currency: 'USD', inventory_status: 'available', observed_at: null, purchase_status: 'buyable',
      packages: [{ package_id: 'netflix-usa<&>30', face_amount: '30' }],
      purchase_schema: { type: 'object', properties: { product_id: { const: 'netflix-usa' }, package_id: { type: 'string', enum: ['netflix-usa<&>30'] }, source: source(pairs) } },
    });
    const contract = { ...pair, intent: 'stellar_payin_contracts' }, wallet = { ...pair, stellarWallet: true }, xlm = { chainId: '1500', tokenSymbol: 'XLM' };
    // Both modes, in either order, are one way to pay here.
    for (const pairs of [[contract, xlm], [contract, wallet], [wallet, xlm, contract], [pair, contract, wallet]]) {
      const out = await call('gift_product_detail', { product_id: 'netflix-usa' }, api({ status: 200, json: detail(pairs) }).fn);
      expect(out.payload).toEqual(detail([pair]));
      expect(out.summary).toMatch(/then gift_quote\.$/);
    }
  });

  it('the pairs of other chains are as the Router sent them, also twice, with the flag on or off', async () => {
    const base = { chainId: '8453', tokenSymbol: 'USDC' }, sol = { chainId: '900', tokenSymbol: 'SOL' };
    const detail = (pairs: unknown[]) => ({
      product_id: 'netflix-usa', brand: 'Netflix', category: 'gift_card', country: 'US', face_currency: 'USD', inventory_status: 'available', observed_at: null, purchase_status: 'buyable',
      packages: [{ package_id: 'netflix-usa<&>30', face_amount: '30' }],
      purchase_schema: { type: 'object', properties: { product_id: { const: 'netflix-usa' }, package_id: { type: 'string', enum: ['netflix-usa<&>30'] }, source: { type: 'object', properties: { chainId: { type: 'string', enum: ['8453', '900'] } }, 'x-allowed-pairs': pairs } } },
    });
    for (const env of [ON, { ...ON, EXPOSE_GIFT_STELLAR: undefined }]) {
      const json = detail([base, sol, base]);
      expect((await rpc('tools/call', { name: 'gift_product_detail', arguments: { product_id: 'netflix-usa' } }, api({ status: 200, json }).fn, env)).result.structuredContent).toEqual(json);
    }
  });
});

describe('the payment instruction on Stellar', () => {
  const SHOWN = { type: 'pay', payment: { ...PAYMENT, memoType: 'text' }, pay_by: PAY_BY };

  it('quote, create and status: the memo keeps its leading zeros and is named a text memo', async () => {
    const { fn, calls } = api((m, path) => (path === '/v1/quotes' ? { status: 200, json: quoteBody() } : { status: m === 'POST' ? 201 : 200, json: orderBody() }));
    const quoted = (await call('gift_quote', QUOTE, fn)).payload;
    const args = { product_id: quoted.product_id, total: quoted.total.amount, ...quoted.source };
    const made = await call('gift_create_order', { quote_id: quoted.quote_id, ...args, idempotency_key: KEY }, fn);
    const read = await call('gift_order_status', { order_id: made.payload.order_id, ...args }, fn);
    for (const out of [made, read]) {
      expect(out.payload).toEqual(orderBody({ next_action: SHOWN }));
      expect(out.payload.next_action.payment.memo).toBe('00123456');
      expect(out.summary).toContain(`pay exactly 30.5 USDC on Stellar (chainId 1500) (token ${ISSUER}) to ${HUB} with the text memo 00123456 by ${PAY_BY}, once`);
      expect(out.summary).toMatch(/memo of the payment instruction is required.*manual handling.*starts with G.*not from a contract wallet.*exchange.*Pay only once.*no automatic refund.*leading zeros/);
    }
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /v1/quotes', 'POST /v1/orders', `GET /v1/orders/${ORDER_ID}`, `GET /v1/orders/${ORDER_ID}`]);
    expect(calls[1]!.headers['idempotency-key']).toBe(KEY);
  });

  it('the issuer may come as "USDC:<issuer>", decimals as 7', async () => {
    for (const p of [{ tokenAddress: `USDC:${ISSUER}` }, { decimals: 7 }]) expect((await status(orderBody(pay(p)))).payload.next_action).toEqual({ ...SHOWN, payment: { ...SHOWN.payment, ...p } });
  });

  it.each([
    // The memo: a number, another length, other characters.
    [{ memo: 123456 }, 'instruction_invalid'], [{ memo: 12345678 }, 'instruction_invalid'], [{ memo: '123456' }, 'instruction_invalid'], [{ memo: '001234567' }, 'instruction_invalid'], [{ memo: '0012345a' }, 'instruction_invalid'],
    [{ memo: '00123456 ' }, 'instruction_invalid'], [{ memo: '00123456\n' }, 'instruction_invalid'], [{ memo: '１２３４５６７８' }, 'instruction_invalid'], [{ memo: '+0123456' }, 'instruction_invalid'], [{ memo: ['00123456'] }, 'instruction_invalid'],
    [{ memo: undefined }, 'memo_missing'], [{ memo: null }, 'memo_missing'], [{ memo: '' }, 'memo_missing'],
    // The mode.
    [{ stellarWallet: undefined }, 'instruction_invalid'], [{ stellarWallet: false }, 'instruction_invalid'], [{ stellarWallet: 'true' }, 'instruction_invalid'], [{ stellarWallet: 1 }, 'instruction_invalid'],
    // Any contract field, also an empty one, and any other unknown field.
    [{ receiverAddressContract: 'C1' }, 'instruction_invalid'], [{ receiverMemoContract: 'memo_1' }, 'instruction_invalid'], [{ receiverAddressContract: null }, 'instruction_invalid'], [{ receiverMemoContract: '' }, 'instruction_invalid'], [{ memoType: 'id' }, 'instruction_invalid'],
    // The token and its issuer.
    [{ tokenAddress: OTHER }, 'token_not_recognised'], [{ tokenAddress: `USDC:${OTHER}` }, 'token_not_recognised'], [{ tokenAddress: `XLM:${ISSUER}` }, 'token_not_recognised'], [{ tokenAddress: '' }, 'token_not_recognised'], [{ tokenAddress: 'native' }, 'token_not_recognised'], [{ tokenAddress: ISSUER.toLowerCase() }, 'token_not_recognised'],
    // The address: another valid account, not an account.
    [{ receiverAddress: OTHER }, 'instruction_invalid'], [{ receiverAddress: `${HUB.slice(0, 30)}${HUB[30] === 'A' ? 'B' : 'A'}${HUB.slice(31)}` }, 'bad_destination'], [{ receiverAddress: `C${HUB.slice(1)}` }, 'bad_destination'],
    [{ receiverAddress: HUB.toLowerCase() }, 'bad_destination'], [{ receiverAddress: `0x${'cd'.repeat(20)}` }, 'bad_destination'], [{ receiverAddress: '5'.repeat(43) }, 'bad_destination'], [{ receiverAddress: undefined }, 'instruction_invalid'],
    // The amount.
    [{ amount: '30.55000001' }, 'amount_precision'], [{ amount: '30.55000000' }, 'amount_precision'], [{ amount: '0' }, 'instruction_invalid'], [{ amount: '0.0000000' }, 'instruction_invalid'], [{ amount: '-30.55' }, 'instruction_invalid'],
    [{ amount: '3.055e1' }, 'instruction_invalid'], [{ amount: 30.55 }, 'instruction_invalid'], [{ amount: '305' }, 'amount_unexpected'], [{ decimals: 6 }, 'decimals_mismatch'],
  ] as [Record<string, unknown>, string][])('%j is not shown: %s', async (payment, reason) => {
    await refused(orderBody(pay(payment)), reason);
  });

  it('the amount to send is exactly the confirmed total, to the last of 7 decimals', async () => {
    // One unit more, one less, the most another chain may add (10% plus 10), and a usual fee.
    for (const amount of ['30.5000001', '30.4999999', '43.55', '30.55']) await refused(orderBody(pay({ amount })), 'amount_unexpected');
    for (const amount of ['30.5', '30.50', '30.5000000']) {
      const order = orderBody(pay({ amount }));
      const made = await call('gift_create_order', CREATE, api((m) => ({ status: m === 'POST' ? 201 : 200, json: order })).fn);
      for (const out of [await status(order), made]) expect(out.payload.next_action).toEqual({ ...SHOWN, payment: { ...SHOWN.payment, amount } });
    }
    // A total that is not the confirmed one, with an amount equal to it.
    await refused(orderBody({ total: usdc('43.55'), ...pay({ amount: '43.55' }) }), 'not_as_confirmed');
  });

  it('an address on the block list is not shown, even if it is the one on record', async () => {
    expect((await status(orderBody())).payload.next_action.type).toBe('pay');
    hub.blocked = [sha256Hex(HUB)];
    await refused(orderBody(), 'blocked_destination');
  });

  it('an XLM order is not shown', async () => {
    const xlm = orderBody(pay({ tokenSymbol: 'XLM', tokenAddress: 'native', amount: '120.5' }));
    for (const args of [STATUS, { ...STATUS, tokenSymbol: 'XLM' }]) {
      const out = await status(xlm, args);
      expect(out.payload.next_action).toMatchObject({ type: 'do_not_pay', reason: 'token_not_recognised' });
      expect(out.raw).not.toMatch(INSTRUCTION);
    }
  });

  it('needs what the user confirmed: another product, total, chain or no values show nothing', async () => {
    for (const other of [{ product_id: 'steam-usa' }, { total: '30.51' }, { chainId: '8453' }, { tokenSymbol: 'USDT' }]) {
      const out = await status(orderBody(), { ...STATUS, ...other });
      expect(out.payload.next_action, JSON.stringify(other)).toEqual({ type: 'do_not_pay', reason: 'not_as_confirmed' });
      expect(out.raw).not.toMatch(INSTRUCTION);
    }
    const out = await status(orderBody(), { order_id: ORDER_ID });
    expect(out.payload.next_action).toMatchObject({ type: 'do_not_pay', reason: 'confirmation_missing' });
    expect(out.raw).not.toMatch(INSTRUCTION);
  });

  it('two orders of the same amount each show only their own memo', async () => {
    const memos: Record<string, string> = { [ORDER_ID]: '00123456', [ORDER_2]: '87654321' };
    const { fn } = api((_m, path) => {
      const id = path.split('/').at(-1)!;
      return { status: 200, json: orderBody({ order_id: id, ...pay({ memo: memos[id] }) }) };
    });
    for (const [id, other] of [[ORDER_ID, ORDER_2], [ORDER_2, ORDER_ID]] as const) {
      const out = await call('gift_order_status', { ...STATUS, order_id: id }, fn);
      expect(out.payload.next_action.payment.memo).toBe(memos[id]);
      expect(out.summary).toContain(`text memo ${memos[id]} `);
      expect(out.raw).not.toContain(memos[other]);
    }
    // The order of another id is refused as a whole.
    const wrong = await status(orderBody({ order_id: ORDER_2 }));
    expect(wrong.payload.error.code).toBe('ORDER_MISMATCH');
    expect(wrong.raw).not.toMatch(INSTRUCTION);
  });
});

describe('a new order on Stellar is shown from the order on record', () => {
  const create = (read: Reply, made: unknown = orderBody()) => {
    const a = api((m) => (m === 'POST' ? { status: 201, json: made } : read));
    return call('gift_create_order', CREATE, a.fn).then((out) => ({ ...out, calls: a.calls.map((c) => c.method) }));
  };

  it('the memo is the one of the read, not of the create answer', async () => {
    const out = await create({ status: 200, json: orderBody() }, orderBody(pay({ memo: '99999999' })));
    expect(out.payload.next_action.payment).toMatchObject({ memo: MEMO, amount: '30.5' });
    expect(out.raw).not.toContain('99999999');
    expect(out.calls).toEqual(['POST', 'GET']);
  });

  it('another amount in the read than in the create answer is not shown', async () => {
    for (const amount of ['30.5000001', '30.4999999', '30.56', '43.55']) {
      const out = await create({ status: 200, json: orderBody(pay({ amount })) });
      expect(out.payload.next_action, amount).toEqual({ type: 'do_not_pay', reason: 'amount_unexpected' });
      expect(out.raw).not.toMatch(INSTRUCTION);
      expect(out.calls).toEqual(['POST', 'GET']);
    }
  });

  it('a failed or foreign read: the order without an instruction, and where to read it', async () => {
    const replies: Reply[] = ['throw', { status: 503, json: {} }, { status: 429, json: { error: 'RATE_LIMITED' } }, { status: 404, json: { error: 'NOT_FOUND' } }, { status: 200, json: null }, { status: 200, json: {} },
      { status: 200, json: orderBody({ order_id: ORDER_2 }) }, { status: 200, json: orderBody({ quote_id: ORDER_2 }) }];
    for (const reply of replies) {
      const out = await create(reply);
      expect(out.payload, JSON.stringify(reply)).toEqual(orderBody({ next_action: { type: 'read_order_status' } }));
      expect(out.summary).toMatch(/call gift_order_status with this order_id/);
      expect(out.raw).not.toMatch(INSTRUCTION);
      expect(out.calls).toEqual(['POST', 'GET']);
    }
    expect((await create({ status: 200, json: orderBody({ quote_id: QUOTE_ID }) })).payload.next_action.type).toBe('pay');
  });

  it('a payment seen by the time of the read: nothing to pay', async () => {
    const out = await create({ status: 200, json: orderBody({ payment_detected: true, next_action: WAIT }) });
    expect(out.summary).toMatch(/Do NOT pay again/);
    expect(out.raw).not.toMatch(INSTRUCTION);
  });

  it('a create answer that still waits is not read again', async () => {
    const out = await create('throw', orderBody({ next_action: WAIT }));
    expect(out.payload.next_action).toEqual(WAIT);
    expect(out.calls).toEqual(['POST']);
  });
});

describe('no second payment on Stellar', () => {
  it.each([
    ['payment detected', { payment_detected: true }, 'payment_detected'],
    ['payment detected, value not known', { payment_detected: 'yes' }, 'payment_detected'],
    ['paid', { payment_status: 'received', paid: usdc('30.55') }, 'payment_received'],
    ['under review', { payment_status: 'review_required', fulfillment_status: 'review_required' }, 'under_review'],
    ['expired', { payment_status: 'expired' }, 'expired'],
    ['pay_by passed', pay({}, '2026-12-08T10:05:00.000Z'), 'expired'],
    ['pay_by in two minutes', pay({}, '2026-12-08T10:07:00.000Z'), 'window_closing'],
    ['unknown state', { payment_status: 'something_new' }, 'not_awaiting_payment'],
    ['no state', { payment_status: undefined }, 'not_awaiting_payment'],
    ['supplier state unknown', { supplier_settlement: { status: 'unknown' } }, 'not_awaiting_payment'],
  ] as [string, Record<string, unknown>, string][])('%s: do not pay, although the answer has an instruction', async (_name, extra, reason) => {
    await refused(orderBody(extra), reason);
  });

  it('a Router do_not_pay or any other action never shows an instruction that comes with it', async () => {
    for (const type of ['do_not_pay', 'wait', 'none', 'contact_support', 'requote', 'something_new']) {
      const out = await status(orderBody({ next_action: { ...pay().next_action, type } }));
      expect(out.raw, type).not.toMatch(INSTRUCTION);
      expect(out.summary).not.toMatch(/Next: pay/);
    }
  });

  it('a credential that does not own the order gets nothing', async () => {
    for (const [reply, code] of [[{ status: 404, json: { error: 'NOT_FOUND', ...orderBody() } }, 'NOT_FOUND'], [{ status: 401, json: { error: 'UNAUTHENTICATED', ...orderBody() } }, 'UNAUTHENTICATED']] as const) {
      const out = await call('gift_order_status', STATUS, api(reply).fn);
      expect(out.payload.error.code).toBe(code);
      expect(out.raw).not.toMatch(INSTRUCTION);
    }
  });

  it('one order through a lost answer, repeats with the same key and a payment in between', async () => {
    // A backend with state: one order per key; only a read of the order looks for a payment.
    const orders = new Map<string, Record<string, unknown>>();
    let paid = false, lose = true;
    const keys: string[] = [];
    const fn = (async (url: string, init?: RequestInit) => {
      const answer = (code: number, json: unknown) => new Response(JSON.stringify(json), { status: code });
      if (init?.method === 'POST') {
        const key = (init.headers as Record<string, string>)['idempotency-key']!;
        keys.push(key);
        if (orders.has(key)) return answer(200, orders.get(key));
        orders.set(key, orderBody());
        if (lose) { lose = false; throw new TypeError('timeout'); }
        return answer(201, orders.get(key));
      }
      expect(new URL(url).pathname).toBe(`/v1/orders/${ORDER_ID}`);
      if (paid) orders.set(KEY, orderBody({ payment_status: 'received', paid: usdc('30.5'), fulfillment_status: 'processing', next_action: WAIT }));
      return answer(200, orders.get(KEY));
    }) as unknown as typeof fetch;

    expect((await call('gift_create_order', CREATE, fn)).payload.error.code).toBe('OUTCOME_UNKNOWN');
    const again = await call('gift_create_order', CREATE, fn);
    expect(again.payload).toMatchObject({ order_id: ORDER_ID, payment_status: 'not_refreshed', next_action: { type: 'read_order_status' } });
    expect(again.raw).not.toMatch(INSTRUCTION);
    expect((await call('gift_order_status', STATUS, fn)).payload.next_action.payment.memo).toBe(MEMO);
    paid = true;
    // Paid, but the stored order does not know it yet: the repeat still shows nothing to pay.
    const late = await call('gift_create_order', CREATE, fn);
    expect(late.payload.next_action).toEqual({ type: 'read_order_status' });
    expect(late.raw).not.toMatch(INSTRUCTION);
    for (const [name, args] of [['gift_order_status', STATUS], ['gift_create_order', CREATE]] as const) {
      const out = await call(name, args, fn);
      expect(out.payload).toMatchObject({ order_id: ORDER_ID, payment_status: 'received', next_action: WAIT });
      expect(out.raw).not.toMatch(INSTRUCTION);
    }
    expect(orders.size).toBe(1);
    expect(new Set(keys)).toEqual(new Set([KEY]));
  });
});

describe('wording with the flag on', () => {
  /** What the texts of other chains say about fees. On Stellar the amount to send is the total. */
  const GENERIC = /added on the paying side|not in total|estimated amount to send|only what the order settles|total is not the amount to send|network and bridge fee/;
  const FEES = { network_fee: usdc('0.05') };

  it('no text about fees on top of the total in a quote or an order', async () => {
    const quotes = [{}, { status: 'indicative', reason: 'purchase_paused', quote_id: null }].map((x) => ({ ...quoteBody(), ...FEES, source_estimate: usdc('30.55'), ...x }));
    const texts = await Promise.all(quotes.map(async (json) => (await call('gift_quote', QUOTE, api({ status: 200, json }).fn)).summary));
    for (const extra of [{}, pay({ amount: '30.55' }), { next_action: WAIT }, { payment_detected: true, next_action: WAIT }, { payment_status: 'expired', next_action: { type: 'requote' } }]) {
      const json = orderBody({ ...FEES, ...extra });
      texts.push((await status(json)).summary);
      for (const code of [200, 201]) texts.push((await call('gift_create_order', CREATE, api((m) => ({ status: m === 'POST' ? code : 200, json })).fn)).summary);
    }
    texts.push((await call('gift_list_orders', {}, api({ status: 200, json: { orders: [orderBody(FEES)] } }).fn)).summary);
    for (const text of texts) expect(text).not.toMatch(GENERIC);
    expect((await status(orderBody())).summary).toContain('30.5 USDC is the full amount to send (exactly the total above, no fee is added to it)');
    expect((await status(orderBody(pay({ amount: '30.55' })))).summary).toMatch(/do NOT pay\. The amount to send does not fit the total.*Do NOT send anything; contact Rozo support/);
  });

  it('other chains keep their texts about fees', async () => {
    const base = { chainId: '8453', tokenSymbol: 'USDC' };
    const quoted = await call('gift_quote', { ...QUOTE, ...base }, api({ status: 200, json: { ...quoteBody(base), ...FEES, source_estimate: usdc('30.55') } }).fn);
    for (const part of ['(added on the paying side, not in total)', 'estimated amount to send 30.55 USDC', 'total is not the amount to send']) expect(quoted.summary).toContain(part);
    const { memo: _m, stellarWallet: _w, ...rest } = PAYMENT;
    const order = orderBody({ ...FEES, next_action: { type: 'pay', pay_by: PAY_BY, payment: { ...rest, ...base, tokenAddress: BRIDGE_CHAINS.base.usdc, receiverAddress: `0x${'cd'.repeat(20)}`, amount: '30.55' } } });
    // The chain of the order decides, not the one the caller names.
    for (const args of [{ ...STATUS, ...base }, STATUS]) expect((await status(order, args)).summary).toContain('(added on the paying side, not in total)');
    expect((await status(order, { ...STATUS, ...base })).summary).toContain('total above is only what the order settles');
  });

  it('an order without a payment instruction does not name its chain: the network fee is an amount only, whatever chain the caller names', async () => {
    const base = { chainId: '8453', tokenSymbol: 'USDC' };
    const NEUTRAL = /network_fee 0\.05 USDC\)/;
    for (const extra of [{ next_action: WAIT }, { payment_detected: true, next_action: WAIT }, { payment_status: 'expired', next_action: { type: 'requote' } }]) {
      const json = orderBody({ ...FEES, ...extra });
      const texts = [(await call('gift_list_orders', {}, api({ status: 200, json: { orders: [json] } }).fn)).summary];
      for (const named of [SOURCE, base]) {
        texts.push((await status(json, { ...STATUS, ...named })).summary);
        for (const code of [200, 201]) texts.push((await call('gift_create_order', { ...CREATE, ...named }, api((m) => ({ status: m === 'POST' ? code : 200, json })).fn)).summary);
      }
      for (const text of texts) {
        expect(text).toMatch(NEUTRAL);
        expect(text).not.toMatch(GENERIC);
        expect(text).not.toMatch(/exactly the total|no fee is added/);
      }
    }
  });

  it('an indicative quote that leaves out its source keeps the Stellar texts, from what was asked', async () => {
    const json = { ...quoteBody({ stellarWallet: true }), ...FEES, source_estimate: usdc('30.55'), status: 'indicative', reason: 'purchase_paused', quote_id: null };
    const { summary, payload } = await call('gift_quote', QUOTE, api({ status: 200, json }).fn);
    expect(payload.status).toBe('indicative');
    expect(summary).toContain('Indicative only');
    expect(summary).not.toMatch(GENERIC);
    expect(summary).not.toContain('network_fee');
  });

  it('instructions and the quote and create descriptions have the terms; only those tools change, and no schema', async () => {
    const env: Env = { ...ON, EXPOSE_BRIDGE_TOOLS: 'true', BRIDGE_MAX_ORDER_USD: '10000' };
    const { EXPOSE_GIFT_STELLAR: _s, ...off } = env;
    const init = async (e: Env) => (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } }, undefined, e)).result.instructions as string;
    const list = async (e: Env): Promise<any[]> => (await rpc('tools/list', {}, undefined, e)).result.tools;
    const [on, was, text] = [await list(env), await list(off), await init(env)];
    expect(on.filter((t, i) => JSON.stringify(t) !== JSON.stringify(was[i])).map((t) => t.name)).toEqual(['gift_quote', 'gift_create_order']);
    expect(on.map((t) => ({ ...t, description: '' }))).toEqual(was.map((t) => ({ ...t, description: '' })));
    for (const x of [text, ...['gift_quote', 'gift_create_order'].map((n) => on.find((t) => t.name === n).description)]) {
      for (const part of ['the text memo of the payment instruction is required', 'may need manual handling', 'starts with G', 'not from a contract wallet (C...) or an exchange', 'Pay only once', 'no automatic refund']) expect(x).toContain(part);
    }
    for (const x of [text, on.find((t) => t.name === 'gift_quote').description]) expect(x).toContain('USDC, USDT or SOL on Solana; USDC on Stellar');
    expect(text).toContain('XLM, TON, TRON, Lightning');
    expect(text).toContain('can pay with it directly, or first bridge it to their own Base wallet');
    const { EXPOSE_BRIDGE_TOOLS: _b, ...noBridge } = env;
    expect(await init(noBridge)).not.toMatch(/bridge/i);
  });
});
