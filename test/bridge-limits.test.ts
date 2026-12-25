import { describe, expect, it } from 'vitest';
import { handleMcp, type Env } from '../src/index';
import { INTENTS_BASE } from '../src/api';
import { BRIDGE_APP_ID, BRIDGE_CHAINS, HORIZON_BASE, bridgeOrderId, fromMicros, parseOrderCap, toMicros, type BridgeChain } from '../src/bridge';
import { BRIDGE_ROUTES } from '../src/bridge-routes';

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

/** Intents and Horizon doubles with a 0.05 fee. A created order is found again. */
function backend() {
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
      return reply(201, made);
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

// Everything that is not a plain decimal string above 0 and at most 10000.
const BAD_CAPS: unknown[] = [undefined, '', ' ', 'abc', 'NaN', 'Infinity', '-Infinity', '1e3', '0x10', '1,000', '$100', '+5', '-5', '0', '0.000000', '10000.000001', '10001', '999999999999999', '1.0000001', '.5', '5.', 1000, NaN, true, null];

describe('BRIDGE_MAX_ORDER_USD', () => {
  it('is read exactly, in micro units', () => {
    for (const v of BAD_CAPS) expect([v, parseOrderCap(v)]).toEqual([v, null]);
    expect(parseOrderCap('1000')).toBe(1_000_000_000n);
    expect(parseOrderCap(' 5.05\n')).toBe(5_050_000n);
    expect(parseOrderCap('10000')).toBe(10_000_000_000n);
    expect(parseOrderCap('0.000001')).toBe(1n);
  });

  it('missing or invalid: no quote and no order, without any network call', async () => {
    for (const cap of BAD_CAPS) {
      const b = backend();
      const args = await confirmed(b.fn, TO_STELLAR);
      const before = b.calls.length;
      for (const [tool, input] of [['bridge_supported', {}], ['bridge_quote', TO_STELLAR], ['bridge_create_order', args]] as const) {
        const out = await call(tool, input, b.fn, on(cap));
        expect([cap, tool, out.p.error?.code]).toEqual([cap, tool, 'BRIDGE_NOT_CONFIGURED']);
        expect(out.p.error.message).toMatch(/BRIDGE_MAX_ORDER_USD.*created nothing/);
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
      expect(out.p.error.message).toMatch(/already has an order, do not pay it now; check bridge_status/);
      expectNoPayment(out);
      const status = await call('bridge_status', { quoteId: args.quoteId }, b.fn, on(cap));
      expect(status.p).toMatchObject({ rozoPaymentId: ORDER_ID, state: 'awaiting_payment' });
    }
    expect(b.creates()).toHaveLength(1);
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
