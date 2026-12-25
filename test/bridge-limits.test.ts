import { describe, expect, it } from 'vitest';
import { handleMcp, type Env } from '../src/index';
import { INTENTS_BASE } from '../src/api';
import { BRIDGE_APP_ID, BRIDGE_CHAINS, HORIZON_BASE, bridgeOrderId, fromMicros, parseOrderCap, toMicros, type BridgeChain } from '../src/bridge';
import { BRIDGE_ROUTES, type BridgeRoute } from '../src/bridge-routes';

/* The order limit (BRIDGE_MAX_ORDER_USD) and the real route table (bridge-routes.ts). Everything else about the bridge
 * tools is in bridge.test.ts. */

const ORDER_ID = '11111111-2222-4333-8444-555555555555';
const FEE = 50_000n; // 0.05
const EVM = '0x' + 'ab'.repeat(20);
const EVM_DEPOSIT = '0x' + 'cd'.repeat(20);
const SOL = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';

/** A valid G account built from one repeated byte. */
function stellar(fill: number): string {
  const body = [6 << 3, ...new Uint8Array(32).fill(fill)];
  let crc = 0;
  for (const b of body) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  const bits = [...body, crc & 0xff, crc >> 8].map((b) => b.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{5}/g)!.map((x) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(x, 2)]).join('');
}
const G = stellar(7);
const G_DEPOSIT = stellar(9);

const TO_STELLAR = { sourceChain: 'base', sourceToken: 'USDC', destinationChain: 'stellar', destinationAddress: G, amount: '5' };
const TO_BASE = { sourceChain: 'stellar', sourceToken: 'USDC', destinationChain: 'base', destinationAddress: EVM, amount: '5' };
const planOf = (r: { to: string }) => (r.to === 'stellar' ? TO_STELLAR : TO_BASE);
const PLANS = BRIDGE_ROUTES.map(planOf);
const on = (cap?: unknown) => ({ EXPOSE_BRIDGE_TOOLS: '1', ...(cap === undefined ? {} : { BRIDGE_MAX_ORDER_USD: cap }) }) as Env;

/** Intents and Horizon doubles with a 0.05 fee. A created order is found again. `twist` changes it; `answer` is that of the create. */
function backend(twist: (o: any) => void = () => {}, answer: 201 | 200 | 'lost' = 201) {
  const calls: string[] = [];
  let made: any = null;
  const priced = (b: any) => ({
    id: null, status: 'dryrun', appId: b.appId, orderId: b.orderId, type: b.type,
    source: { ...b.source, amount: fromMicros(toMicros(b.destination.amount)! + FEE), fee: fromMicros(FEE) },
    destination: b.destination,
  });
  const fn = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const reply = (status: number, json: unknown) => new Response(JSON.stringify(json), { status });
    if (url.startsWith(HORIZON_BASE)) {
      return reply(200, { account_id: G, balances: [{ asset_code: 'USDC', asset_issuer: BRIDGE_CHAINS.stellar.usdc, is_authorized: true, limit: '900000.0000000', balance: '0.0000000', buying_liabilities: '0.0000000' }] });
    }
    if (url === `${INTENTS_BASE}/payments/supported`) {
      return reply(200, { data: Object.values(BRIDGE_CHAINS).flatMap((c) => ['USDC', 'USDT'].map((tokenSymbol) => ({ chainId: c.id, tokenSymbol, providers: ['x'], destinationProviders: ['x'] }))) });
    }
    if (url.endsWith('/payments?dryrun=true')) return reply(200, priced(body));
    if (url === `${INTENTS_BASE}/payments` && method === 'POST') {
      const p = priced(body);
      const deposit = body.source.chainId === 1500 ? { receiverAddress: G_DEPOSIT, receiverMemo: '12345678' } : { receiverAddress: EVM_DEPOSIT, receiverMemo: null };
      made = { ...p, id: ORDER_ID, status: 'payment_unpaid', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), source: { ...p.source, ...deposit } };
      twist(made);
      if (answer === 'lost') throw new TypeError('network down');
      return reply(answer, made);
    }
    if (method === 'GET' && made) return reply(200, made);
    return reply(404, { error: { code: 'paymentNotFound' } });
  }) as unknown as typeof fetch;
  const set = (o: any) => { made = o; };
  return { fn, calls, set, creates: () => calls.filter((c) => c === `POST ${INTENTS_BASE}/payments`) };
}

async function call(name: string, args: unknown, fn: typeof fetch, env: Env) {
  const res = await handleMcp(
    new Request('https://mcp.rozo.ai/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
    fn,
    env,
  );
  const result = ((await res.json()) as any).result;
  const text = result.content[0].text as string;
  return { isError: Boolean(result.isError), text, p: JSON.parse(text) as any };
}

/** The arguments of a create that the user confirmed under a limit of 10000. */
async function confirmed(fn: typeof fetch, plan: Record<string, unknown>) {
  const q = await call('bridge_quote', plan, fn, on('10000'));
  expect(q.isError).toBe(false);
  return { ...plan, sendAmount: q.p.send.amount as string, quoteId: q.p.quoteId as string };
}

function expectNoPayment(out: { isError: boolean; text: string }) {
  expect(out.isError).toBe(true);
  for (const secret of [EVM_DEPOSIT, G_DEPOSIT, 'invoice.rozo.ai', '"quoteId"']) expect(out.text).not.toContain(secret);
}

// Everything that is not a plain decimal string from 0.01 to 10000.
const BAD_CAPS: unknown[] = [undefined, '', ' ', 'abc', 'NaN', 'Infinity', '-Infinity', '1e3', '0x10', '1,000', '$100', '+5', '-5', '0', '0.000000', '0.000001', '0.009999', '10000.000001', '10001', '999999999999999', '1.0000001', '.5', '5.', 1000, NaN, true, null];

describe('BRIDGE_MAX_ORDER_USD', () => {
  it('is read exactly, in micro units', () => {
    for (const v of BAD_CAPS) expect([v, parseOrderCap(v)]).toEqual([v, null]);
    expect(parseOrderCap('1000')).toBe(1_000_000_000n);
    expect(parseOrderCap(' 5.05\n')).toBe(5_050_000n);
    expect(parseOrderCap('10000')).toBe(10_000_000_000n);
    expect(parseOrderCap('0.01')).toBe(10_000n);
  });

  it('missing or invalid: no quote and no order, without any network call', async () => {
    for (const cap of BAD_CAPS) {
      const b = backend();
      const args = await confirmed(b.fn, TO_STELLAR);
      const before = b.calls.length;
      for (const [tool, input] of [['bridge_supported', {}], ['bridge_quote', TO_STELLAR], ['bridge_create_order', args]] as const) {
        const out = await call(tool, input, b.fn, on(cap));
        expect([cap, tool, out.p.error?.code]).toEqual([cap, tool, 'BRIDGE_NOT_CONFIGURED']);
        expect(out.p.error.message).toMatch(/not configured.*BRIDGE_MAX_ORDER_USD.*new quote is needed once the server is configured.*created nothing/);
        expectNoPayment(out);
      }
      expect(b.calls).toHaveLength(before);
    }
  });

  it('bounds the amount received before any network call, in both tools', async () => {
    for (const plan of PLANS) {
      const b = backend();
      const args = await confirmed(b.fn, plan);
      const before = b.calls.length;
      for (const [tool, input] of [['bridge_quote', plan], ['bridge_create_order', args]] as const) {
        const out = await call(tool, input, b.fn, on('4.999999'));
        expect(out.p).toMatchObject({ error: { code: 'ABOVE_ORDER_LIMIT' }, maxAmount: '4.999999' });
        expect(out.p.error.message).toMatch(/recipient gets is above the limit of 4\.999999 USD per order, fee included/);
        expectNoPayment(out);
      }
      expect(b.calls).toHaveLength(before);
    }
  });

  it('bounds the amount to send with its fee: one micro unit over is refused, equal passes', async () => {
    for (const plan of PLANS) {
      // 5 received, 5.05 sent.
      for (const [cap, passes] of [['5', false], ['5.049999', false], ['5.05', true], ['5.050001', true]] as const) {
        const b = backend();
        const quote = await call('bridge_quote', plan, b.fn, on(cap));
        expect([cap, !quote.isError]).toEqual([cap, passes]);
        const args = await confirmed(b.fn, plan);
        const before = b.calls.length;
        const out = await call('bridge_create_order', args, b.fn, on(cap));
        expect([cap, !out.isError]).toEqual([cap, passes]);
        expect(b.creates()).toHaveLength(passes ? 1 : 0);
        if (passes) {
          expect(out.p.deposit.amount).toBe('5.05');
          continue;
        }
        for (const refused of [quote, out]) {
          expect(refused.p.error.code).toBe('ABOVE_ORDER_LIMIT');
          expect(refused.p.error.message).toMatch(/amount to send \(5\.05 USDC\) is above the limit/);
          expectNoPayment(refused);
        }
        expect(b.calls).toHaveLength(before);
      }
    }
  });

  it('a limit lowered after the order was made: no instructions again, and bridge_status still answers', async () => {
    const b = backend();
    const args = await confirmed(b.fn, TO_STELLAR);
    expect((await call('bridge_create_order', args, b.fn, on('10000'))).isError).toBe(false);
    for (const cap of ['5', undefined]) {
      const out = await call('bridge_create_order', args, b.fn, on(cap));
      expect(out.p.error.message).toMatch(/cannot be paid through this server.*do not pay it/);
      expect(out.p.error.message).toMatch(/paid, do not pay again/);
      expect(out.text).not.toContain('bridge_status');
      expectNoPayment(out);
      const status = await call('bridge_status', { quoteId: args.quoteId }, b.fn, on(cap));
      expect(status.p).toMatchObject({ rozoPaymentId: ORDER_ID, state: 'awaiting_payment' });
      expect(status.p.guidance).toMatch(/^This order cannot be paid through this server; do not pay it\. If it was already paid, do not pay again and contact/);
      expect(status.p.guidance).toMatch(cap ? /If it was not paid, request a new quote/ : /not configured.*a new quote is needed once the server is configured/);
      expect(status.text).not.toContain('bridge_create_order');
      expect(status.text).not.toContain(EVM_DEPOSIT);
      expect(status.text).not.toContain(G_DEPOSIT);
    }
    const allowed = await call('bridge_status', { quoteId: args.quoteId }, b.fn, on('5.05'));
    expect(allowed.p.guidance).toMatch(/call bridge_create_order with the same quoteId/);
    expect(b.creates()).toHaveLength(1);
  });

  it('BAD_AMOUNT names the configured limit', async () => {
    for (const tool of ['bridge_quote', 'bridge_create_order']) {
      for (const amount of ['0.009', 'x', '10001']) {
        const out = await call(tool, { ...TO_STELLAR, amount, sendAmount: '1', quoteId: 'x' }, backend().fn, on('250.5'));
        expect(out.p.error.code).toBe('BAD_AMOUNT');
        expect(out.p.error.message).toMatch(/from 0\.01 to 250\.5 USDC.*fee included, must not be above 250\.5/);
        expect(out.text).not.toContain('10000');
      }
    }
  });

  it('an order over the limit, or on another chain or token, found after a 200 or a lost answer: no instructions, no second create', async () => {
    const twists: [(o: any) => void, string][] = [
      [(o) => Object.assign(o.source, { amount: '5.06', fee: '0.06' }), 'PRICE_CHANGED'],
      [(o) => (o.source.chainId = '1'), 'ORDER_MISMATCH'],
      [(o) => (o.source.tokenSymbol = 'USDT'), 'ORDER_MISMATCH'],
      [(o) => (o.destination = { ...o.destination, chainId: '137' }), 'ORDER_MISMATCH'],
    ];
    for (const plan of PLANS) {
      for (const answer of [201, 200, 'lost'] as const) {
        for (const [twist, code] of twists) {
          const b = backend(twist, answer);
          const args = await confirmed(b.fn, plan);
          const out = await call('bridge_create_order', args, b.fn, on('5.05'));
          expect([answer, out.p.error?.code]).toEqual([answer, code]);
          expect(out.p.deposit).toBeUndefined();
          for (const hidden of [EVM_DEPOSIT, G_DEPOSIT, 'invoice.rozo.ai']) expect(out.text).not.toContain(hidden);
          expect(b.creates()).toHaveLength(1);
        }
      }
    }
  });
});

describe('advice for an order that must not be paid', () => {
  const DEAD = 'This order cannot be paid through this server; do not pay it. If it was already paid, do not pay again and contact hi@rozo.ai with the rozoPaymentId. If it was not paid, request a new quote within the routes and limits of bridge_supported.';
  const hidden = (text: string) => {
    for (const s of [EVM_DEPOSIT, G_DEPOSIT, '12345678', 'invoice.rozo.ai']) expect(text).not.toContain(s);
  };

  it('another chain or token: bridge_create_order and bridge_status give the same instruction', async () => {
    for (const twist of [(o: any) => (o.source.chainId = '1'), (o: any) => (o.source.tokenSymbol = 'USDT'), (o: any) => (o.destination = { ...o.destination, chainId: '137' })]) {
      const b = backend(twist);
      const args = await confirmed(b.fn, TO_STELLAR);
      const out = await call('bridge_create_order', args, b.fn, on('1000'));
      expect(out.p).toMatchObject({ error: { code: 'ORDER_MISMATCH', message: `The order does not match what the user confirmed. ${DEAD}` }, rozoPaymentId: ORDER_ID });
      const status = await call('bridge_status', { rozoPaymentId: ORDER_ID }, b.fn, on('1000'));
      expect(status.p.guidance).toBe(DEAD);
      for (const { text } of [out, status]) hidden(text);
    }
  });

  const NOT_COMPARED = 'Do not pay on the basis of this answer: with only the rozoPaymentId it cannot be checked';

  it('an order that is not the quoted one: bridge_status by quoteId says do not pay it, by id that it cannot tell', async () => {
    const twists: Record<string, (o: any) => void> = {
      recipient: (o) => (o.destination = { ...o.destination, receiverAddress: o.destination.receiverAddress === G ? stellar(8) : EVM_DEPOSIT }),
      price: (o) => Object.assign(o.source, { amount: '5.06', fee: '0.06' }),
      amount: (o) => { o.source.amount = '6.05'; o.destination = { ...o.destination, amount: '6' }; },
    };
    for (const plan of PLANS) for (const [what, twist] of Object.entries(twists)) for (const answer of [201, 200, 'lost'] as const) {
      const b = backend(twist, answer);
      const args = await confirmed(b.fn, plan);
      const out = await call('bridge_create_order', args, b.fn, on('1000'));
      expect([what, out.p.error.code]).toEqual([what, what === 'price' ? 'PRICE_CHANGED' : 'ORDER_MISMATCH']);
      const byQuote = await call('bridge_status', { quoteId: args.quoteId }, b.fn, on('1000'));
      expect([what, byQuote.p.guidance]).toEqual([what, DEAD]);
      const byId = await call('bridge_status', { rozoPaymentId: ORDER_ID }, b.fn, on('1000'));
      expect(byId.p.guidance.startsWith(NOT_COMPARED)).toBe(true);
      expect(byId.p.guidance).toContain(`If bridge_create_order answered PRICE_CHANGED or ORDER_MISMATCH for this order, it ${DEAD.replace('This order ', '')}`);
      for (const { text } of [out, byQuote]) if (what !== 'recipient') hidden(text);
    }
  });

  it('an order that no quote can match is not payable by id either', async () => {
    const twists: ((o: any) => void)[] = [
      (o) => (o.type = 'exactIn'),
      (o) => delete o.appId,
      (o) => (o.source.receiverAddressContract = 'C'),
      (o) => (o.source.fee = '0.01'),
      (o) => (o.destination = { ...o.destination, receiverMemo: '1' }),
      (o) => (o.destination = { ...o.destination, receiverAddress: 'x' }),
      (o) => (o.destination = { ...o.destination, receiverAddress: null }),
    ];
    for (const twist of twists) {
      const b = backend(twist);
      const args = await confirmed(b.fn, TO_STELLAR);
      expect((await call('bridge_create_order', args, b.fn, on('1000'))).p.error.code).toBe('ORDER_MISMATCH');
      for (const by of [{ quoteId: args.quoteId }, { rozoPaymentId: ORDER_ID }]) {
        expect((await call('bridge_status', by, b.fn, on('1000'))).p.guidance).toBe(DEAD);
      }
    }
  });

  it('the quoted order: bridge_status by quoteId sends to bridge_create_order, also for an address in another case', async () => {
    for (const plan of PLANS) {
      const b = backend((o) => (o.destination = { ...o.destination, receiverAddress: o.destination.receiverAddress === G ? G : EVM.toUpperCase().replace('0X', '0x') }));
      const args = await confirmed(b.fn, plan);
      expect((await call('bridge_create_order', args, b.fn, on('1000'))).isError).toBe(false);
      const { p } = await call('bridge_status', { quoteId: args.quoteId }, b.fn, on('1000'));
      expect(p.guidance).toMatch(/^No payment seen yet\. If it was already sent, .*do not send it twice\. If nothing was sent, call bridge_create_order with the same quoteId and values .*pay only if it returns one\.$/);
    }
  });

  it('an order under another app: the same code and advice in both tools, in every state', async () => {
    for (const change of [{}, { status: 'payment_payin_completed' }, { status: 'payment_expired' }, { status: 'payment_payout_completed' }]) {
      const b = backend((o) => Object.assign(o, change, { appId: 'merchant_x' }));
      const args = await confirmed(b.fn, TO_STELLAR);
      const out = await call('bridge_create_order', args, b.fn, on('1000'));
      expect(out.p.error.code).toBe('ORDER_MISMATCH');
      if (!('status' in change)) expect(out.p.error.message).toBe(`The order does not match what the user confirmed. ${DEAD}`);
      for (const by of [{ quoteId: args.quoteId }, { rozoPaymentId: ORDER_ID }]) {
        const status = await call('bridge_status', by, b.fn, on('1000'));
        expect(status.isError).toBe(true);
        expect(status.p.error).toEqual(out.p.error);
        expect(status.p.rozoPaymentId).toBe(ORDER_ID);
        hidden(status.text);
      }
      hidden(out.text);
    }
  });

  it('a mismatched order that may hold money: the advice of its state, never a new quote', async () => {
    for (const change of [{ status: 'payment_payin_completed' }, { earlierPayment: { detected: true } }, { status: 'payment_bounced' }]) {
      const b = backend((o) => { o.source.chainId = '1'; Object.assign(o, change); });
      const args = await confirmed(b.fn, TO_STELLAR);
      const out = await call('bridge_create_order', args, b.fn, on('1000'));
      const status = await call('bridge_status', { rozoPaymentId: ORDER_ID }, b.fn, on('1000'));
      expect(out.p.error).toEqual({ code: 'ORDER_MISMATCH', message: `The order does not match what the user confirmed. Do NOT pay it. ${status.p.guidance}` });
      expect(out.p.error.message).toMatch(/do not pay again/i);
      expect(out.text).not.toContain('new quote');
      hidden(out.text);
    }
  });

  it('only the price changed: do not pay, and do not pay again', async () => {
    const b = backend((o) => Object.assign(o.source, { amount: '5.06', fee: '0.06' }));
    const out = await call('bridge_create_order', await confirmed(b.fn, TO_STELLAR), b.fn, on('1000'));
    expect(out.p.error.code).toBe('PRICE_CHANGED');
    expect(out.p.error.message).toMatch(/Do NOT pay this order\. If it was already paid, do not pay again; check bridge_status with this quoteId\. If it was not paid, .*quote again/);
    expect(out.text).not.toContain(ORDER_ID);
    hidden(out.text);
  });
});

describe('route table', () => {
  it('is these two routes, with the contracts of BRIDGE_CHAINS', () => {
    const { base, stellar: xlm } = BRIDGE_CHAINS;
    expect(BRIDGE_ROUTES).toEqual([
      { from: 'base', fromToken: base.usdc, to: 'stellar', toToken: xlm.usdc },
      { from: 'stellar', fromToken: xlm.usdc, to: 'base', toToken: base.usdc },
    ]);
  });

  it('every listed route can be quoted and ordered', async () => {
    for (const r of BRIDGE_ROUTES) {
      const b = backend();
      const args = await confirmed(b.fn, planOf(r));
      const out = await call('bridge_create_order', args, b.fn, on('1000'));
      expect(out.p).toMatchObject({ rozoPaymentId: ORDER_ID, deposit: { tokenAddress: r.fromToken, amount: '5.05' } });
    }
  });

  it('a route removed after the quote, or after the order: refused, and bridge_status gives the same dead end', async () => {
    const table = BRIDGE_ROUTES as BridgeRoute[];
    const saved = [...table];
    for (const ordered of [false, true]) {
      const b = backend();
      const args = await confirmed(b.fn, TO_STELLAR);
      if (ordered) expect((await call('bridge_create_order', args, b.fn, on('1000'))).isError).toBe(false);
      const before = b.calls.length;
      table.splice(0, 1);
      try {
        const out = await call('bridge_create_order', args, b.fn, on('1000'));
        expect(out.p.error.code).toBe('UNSUPPORTED_ROUTE');
        expect(out.text).not.toContain('bridge_status');
        expectNoPayment(out);
        expect(b.calls).toHaveLength(before);
        if (!ordered) continue;
        const status = await call('bridge_status', { rozoPaymentId: ORDER_ID }, b.fn, on('1000'));
        expect(status.p.guidance).toMatch(/cannot be paid through this server; do not pay it\..*If it was not paid, request a new quote/);
        expect(status.text).not.toContain('bridge_create_order');
      } finally {
        table.splice(0, table.length, ...saved);
      }
    }
  });

  it('every other pair is refused in both tools, without any network call', async () => {
    const recipient = { evm: EVM, solana: SOL, stellar: G };
    const chains = Object.keys(BRIDGE_CHAINS) as BridgeChain[];
    let refused = 0;
    for (const sourceChain of chains) {
      for (const destinationChain of chains) {
        for (const sourceToken of ['USDC', 'USDT'] as const) {
          const c = BRIDGE_CHAINS[sourceChain];
          const contract = sourceToken === 'USDC' ? c.usdc : 'usdt' in c ? c.usdt : null;
          if (contract === null || BRIDGE_ROUTES.some((r) => r.from === sourceChain && r.fromToken === contract && r.to === destinationChain)) continue;
          refused++;
          const plan = { sourceChain, sourceToken, destinationChain, destinationAddress: recipient[BRIDGE_CHAINS[destinationChain].family], amount: '5' };
          for (const tool of ['bridge_quote', 'bridge_create_order']) {
            const b = backend();
            const out = await call(tool, { ...plan, sendAmount: '5.05', quoteId: 'x' }, b.fn, on('1000'));
            expect([sourceChain, sourceToken, destinationChain, out.p.error?.code]).toEqual([sourceChain, sourceToken, destinationChain, 'UNSUPPORTED_ROUTE']);
            expect(out.p.error.message).toContain('Available routes: Base USDC to Stellar USDC');
            expectNoPayment(out);
            expect(b.calls).toHaveLength(0);
          }
        }
      }
    }
    // 8 chains with USDC and 5 with USDT as well, to 8 chains, less the listed ones.
    expect(refused).toBe(13 * 8 - BRIDGE_ROUTES.length);
  });

  it('bridge_supported and the tool text name only listed routes and the configured limit', async () => {
    const { p } = await call('bridge_supported', {}, backend().fn, on('1000'));
    expect(p.routes).toEqual(BRIDGE_ROUTES.map((r) => ({ sourceChain: r.from, sourceToken: 'USDC', destinationChain: r.to, destinationToken: 'USDC' })));
    expect(p.sources.map((s: any) => [s.chain, s.tokens])).toEqual(BRIDGE_ROUTES.map((r) => [r.from, ['USDC']]));
    expect(p.destinations.map((d: any) => d.chain).sort()).toEqual(BRIDGE_ROUTES.map((r) => r.to).sort());
    expect(p.limits).toMatchObject({ minAmount: '0.01', maxAmount: '1000', maxSendAmount: '1000', maxSendIncludesFee: true });

    const res = await handleMcp(
      new Request('https://mcp.rozo.ai/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
      backend().fn,
      on('1000'),
    );
    const quote = ((await res.json()) as any).result.tools.find((t: any) => t.name === 'bridge_quote').description as string;
    const labels = BRIDGE_ROUTES.map((r) => `${BRIDGE_CHAINS[r.from].label} USDC to ${BRIDGE_CHAINS[r.to].label} USDC`).join('; ');
    expect(quote).toContain(`Routes: ${labels}. Any other route is refused.`);
    for (const k of ['solana', 'ethereum', 'arbitrum', 'bnb', 'polygon', 'hyperevm'] as const) expect(quote).not.toContain(BRIDGE_CHAINS[k].label);
  });

  it('bridge_status reads an existing order of an unlisted route, whatever the limit', async () => {
    for (const cap of ['1', undefined]) {
      const b = backend();
      const quoteId = `bq1_mb000000_${'a'.repeat(32)}_${'b'.repeat(32)}`;
      b.set({
        id: ORDER_ID, appId: BRIDGE_APP_ID, orderId: await bridgeOrderId(quoteId), type: 'exactOut', status: 'payment_payout_completed',
        source: { chainId: '900', tokenSymbol: 'USDT', amount: '500.05' }, destination: { chainId: '137', tokenSymbol: 'USDC', amount: '500' },
      });
      for (const by of [{ rozoPaymentId: ORDER_ID }, { quoteId }]) {
        expect((await call('bridge_status', by, b.fn, on(cap))).p).toMatchObject({ rozoPaymentId: ORDER_ID, state: 'completed', payout: { amount: '500' } });
      }
    }
  });
});
