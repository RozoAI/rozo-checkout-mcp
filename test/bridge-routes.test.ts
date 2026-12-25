import { describe, expect, it } from 'vitest';
import { handleMcp, type Env } from '../src/index';
import { INTENTS_BASE } from '../src/api';
import { isOnCurve, toChecksumAddress } from '../src/address';
import { BRIDGE_CHAINS, HORIZON_BASE, fromMicros, toMicros, type BridgeChain } from '../src/bridge';
import { BRIDGE_ROUTES, MORE_BRIDGE_ROUTES, openRoutes, routeName, type BridgeRoute } from '../src/bridge-routes';

/* The routes that BRIDGE_ROUTES can open. Every check of the two default routes is repeated here for each of the others.
 * What the server does without the variable is in bridge-routes-off.test.ts. */

const ALL = [...BRIDGE_ROUTES, ...MORE_BRIDGE_ROUTES];
const NAMES = ALL.map(routeName);
const DEFAULT = ['base-stellar', 'stellar-base'];
const on = (routes?: unknown, cap = '10000') => ({ EXPOSE_BRIDGE_TOOLS: '1', BRIDGE_MAX_ORDER_USD: cap, ...(routes === undefined ? {} : { BRIDGE_ROUTES: routes }) }) as Env;
const EVERY = on(NAMES.join(','));

/** USDC and chain id of each chain, written out again so that a wrong edit of one table is noticed. */
const USDC: Record<string, [string, string]> = {
  base: ['8453', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'],
  ethereum: ['1', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'],
  arbitrum: ['42161', '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'],
  polygon: ['137', '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359'],
  solana: ['900', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'],
  bnb: ['56', '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d'],
  stellar: ['1500', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'],
};

// ---- Addresses built from repeated bytes ----

const ORDER_ID = '11111111-2222-4333-8444-555555555555';
const EVM = '0x' + 'ab'.repeat(20);
const EVM_DEPOSIT = '0x' + 'cd'.repeat(20);
const filled = (b: number) => new Uint8Array(32).fill(b);
function base58(bytes: Uint8Array): string {
  let n = bytes.reduce((acc, b) => acc * 256n + BigInt(b), 0n);
  let out = '';
  for (; n > 0n; n /= 58n) out = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[Number(n % 58n)] + out;
  return out;
}
const range = Array.from({ length: 100 }, (_, i) => i + 10);
const [SOL, SOL_DEPOSIT] = range.filter((b) => isOnCurve(filled(b))).map((b) => base58(filled(b))) as [string, string];
const SOL_OFF_CURVE = base58(filled(range.find((b) => !isOnCurve(filled(b)))!));
function stellar(fill: number): string {
  const body = [6 << 3, ...filled(fill)];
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

const family = (k: BridgeChain) => BRIDGE_CHAINS[k].family;
const RECIPIENT = { evm: EVM, solana: SOL, stellar: G };
const DEPOSIT = { evm: EVM_DEPOSIT, solana: SOL_DEPOSIT, stellar: G_DEPOSIT };
const planOf = (r: { from: BridgeChain; to: BridgeChain }, over: Record<string, unknown> = {}) => ({ sourceChain: r.from, sourceToken: 'USDC', destinationChain: r.to, destinationAddress: RECIPIENT[family(r.to)], amount: '5', ...over });
const ref = (k: BridgeChain, usdc: string) => (k === 'stellar' ? `USDC:${usdc}` : usdc);

// ---- Intents and Horizon doubles, as in bridge-limits.test.ts ----

type Twist = (o: any) => void;
function backend({ quote = () => {}, order = () => {}, trustline = {} }: { quote?: Twist; order?: Twist; trustline?: Record<string, unknown> } = {}) {
  const calls: { method: string; url: string; body: any }[] = [];
  let made: any = null;
  const priced = (b: any) => ({
    id: null, status: 'dryrun', appId: b.appId, orderId: b.orderId, type: b.type,
    source: { ...b.source, amount: fromMicros(toMicros(b.destination.amount)! + 50_000n), fee: '0.05' }, destination: { ...b.destination, receiverMemo: null },
  });
  const fn = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, url, body });
    const reply = (status: number, json: unknown) => new Response(JSON.stringify(json), { status });
    if (url.startsWith(HORIZON_BASE)) {
      return reply(200, { account_id: G, balances: [{ asset_code: 'USDC', asset_issuer: BRIDGE_CHAINS.stellar.usdc, is_authorized: true, limit: '900000.0000000', balance: '0.0000000', buying_liabilities: '0.0000000', ...trustline }] });
    }
    if (url === `${INTENTS_BASE}/payments/supported`) {
      return reply(200, { data: Object.values(BRIDGE_CHAINS).flatMap((c) => ['USDC', 'USDT'].map((tokenSymbol) => ({ chainId: c.id, tokenSymbol, providers: ['x'], destinationProviders: ['x'] }))) });
    }
    if (url.endsWith('/payments?dryrun=true')) { const q = priced(body); quote(q); return reply(200, q); }
    if (url === `${INTENTS_BASE}/payments` && method === 'POST') {
      const p = priced(body);
      const from = (Object.keys(BRIDGE_CHAINS) as BridgeChain[]).find((k) => BRIDGE_CHAINS[k].id === String(body.source.chainId))!;
      made = { ...p, id: ORDER_ID, status: 'payment_unpaid', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), source: { ...p.source, receiverAddress: DEPOSIT[family(from)], receiverMemo: from === 'stellar' ? '12345678' : null } };
      order(made);
      return reply(201, made);
    }
    return made ? reply(200, made) : reply(404, { error: { code: 'paymentNotFound' } });
  }) as unknown as typeof fetch;
  return { fn, calls, creates: () => calls.filter((c) => c.method === 'POST' && c.url === `${INTENTS_BASE}/payments`) };
}

async function rpc(method: string, params: unknown, fn: typeof fetch, env: Env) {
  const res = await handleMcp(new Request('https://mcp.rozo.ai/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), fn, env);
  return ((await res.json()) as any).result;
}
async function call(name: string, args: unknown, fn: typeof fetch, env: Env = EVERY) {
  const result = await rpc('tools/call', { name, arguments: args }, fn, env);
  const text = result.content[0].text as string;
  return { isError: Boolean(result.isError), text, p: JSON.parse(text) as any };
}
async function confirmed(fn: typeof fetch, plan: Record<string, unknown>) {
  const q = await call('bridge_quote', plan, fn);
  expect(q.isError, q.text).toBe(false);
  return { ...plan, sendAmount: q.p.send.amount as string, quoteId: q.p.quoteId as string };
}
function expectNoInstruction(out: { isError: boolean; text: string; p: any }) {
  expect(out.isError).toBe(true);
  expect(out.p.deposit).toBeUndefined();
  for (const hidden of [...Object.values(DEPOSIT), '12345678', 'invoice.rozo.ai']) expect(out.text).not.toContain(hidden);
}

describe('the value of BRIDGE_ROUTES', () => {
  const names = (v: unknown) => openRoutes(v).map(routeName);

  it('not set, or blank: the two default routes', () => {
    for (const v of [undefined, null, '', ' ', '\n']) expect(openRoutes(v)).toBe(BRIDGE_ROUTES);
    expect(BRIDGE_ROUTES.map(routeName)).toEqual(DEFAULT);
  });

  it('is the whole list: exactly the routes it names, once each, in the order of the table', () => {
    expect(names('base-stellar,stellar-base')).toEqual(DEFAULT);
    expect(names('stellar-base , BASE-stellar')).toEqual(DEFAULT);
    expect(names('stellar-bnb,base-stellar,stellar-bnb,stellar-bnb')).toEqual(['base-stellar', 'stellar-bnb']);
    expect(names('ethereum-stellar')).toEqual(['ethereum-stellar']);
    for (const n of NAMES) expect(names(n)).toEqual([n]);
  });

  it('an unknown name opens nothing, and does not bring back a default route that was left out', () => {
    expect(names('stellar-base,etherum-stellar')).toEqual(['stellar-base']);
    for (const v of ['x', ',', 'all', '*', 'true', 'base', 'base-solana', 'solana-base', 'stellar-stellar', 'hyperevm-stellar', 'stellar-hyperevm', 'base-stellar-usdt', 'base-stellar stellar-base', 'constructor', 1, true, ['base-stellar'], {}]) expect([v, names(v)]).toEqual([v, []]);
  });

  it('no known name: every route is refused without a request, and the texts say none', async () => {
    const b = backend();
    for (const r of ALL) expect((await call('bridge_quote', planOf(r), b.fn, on('nope'))).p.error.message).toContain('Available routes: none.');
    expect(b.calls).toEqual([]);
    expect((await call('bridge_supported', {}, b.fn, on('nope'))).p.routes).toEqual([]);
  });
});

describe('the table of routes', () => {
  it('is USDC between Stellar and six chains, both ways, with the known contracts', () => {
    expect(NAMES).toEqual([
      'base-stellar', 'stellar-base', 'ethereum-stellar', 'stellar-ethereum', 'arbitrum-stellar', 'stellar-arbitrum',
      'polygon-stellar', 'stellar-polygon', 'solana-stellar', 'stellar-solana', 'bnb-stellar', 'stellar-bnb',
    ]);
    const same = (a: string, b: string) => (b.startsWith('0x') ? toChecksumAddress(a) === b : a === b);
    for (const r of ALL) {
      expect([r.from, r.to].filter((k) => k === 'stellar')).toHaveLength(1);
      for (const [k, token] of [[r.from, r.fromToken], [r.to, r.toToken]] as const) {
        const [id, usdc] = USDC[k]!;
        expect([k, same(token, usdc), token === BRIDGE_CHAINS[k].usdc, BRIDGE_CHAINS[k].id]).toEqual([k, true, true, id]);
      }
    }
  });

  it('with all of them open, USDT and every pair without Stellar are still refused without a request', async () => {
    const chains = Object.keys(BRIDGE_CHAINS) as BridgeChain[];
    let refused = 0;
    for (const from of chains) for (const to of chains) for (const sourceToken of ['USDC', 'USDT']) {
      if (sourceToken === 'USDC' && NAMES.includes(`${from}-${to}`)) continue;
      refused++;
      for (const tool of ['bridge_quote', 'bridge_create_order']) {
        const b = backend();
        const out = await call(tool, { ...planOf({ from, to }, { sourceToken }), sendAmount: '5.05', quoteId: 'x' }, b.fn);
        expect([from, to, sourceToken, out.p.error?.code]).toEqual([from, to, sourceToken, expect.stringMatching(/^UNSUPPORTED_(ROUTE|SOURCE)$/)]);
        expectNoInstruction(out);
        expect(b.calls).toEqual([]);
      }
    }
    expect(refused).toBe(8 * 8 * 2 - 12);
  });
});

describe('the wrapped SOL mint is a token contract, not a wallet', () => {
  const MINT = 'So11111111111111111111111111111111111111112'; // public
  const [toSolana, fromSolana] = ['stellar-solana', 'solana-stellar'].map((n) => ALL.find((r) => routeName(r) === n)!) as [BridgeRoute, BridgeRoute];

  it('as the recipient on Solana it is refused without a request', async () => {
    const plan = planOf(toSolana, { destinationAddress: MINT, sendAmount: '5.05', quoteId: 'x' });
    for (const tool of ['bridge_quote', 'bridge_create_order']) {
      const b = backend();
      const out = await call(tool, plan, b.fn);
      expect(out.p.error).toMatchObject({ code: 'BAD_DESTINATION_ADDRESS', message: expect.stringContaining('a token contract, not a wallet') });
      expect(b.calls).toEqual([]);
      // While the route is closed the answer is the one for a closed route.
      expect((await call(tool, plan, b.fn, on())).p.error.code).toBe('UNSUPPORTED_ROUTE');
      expect(b.calls).toEqual([]);
    }
  });

  it('as the deposit address on Solana no instruction is shown, also on a replay', async () => {
    const b = backend({ order: (o) => (o.source.receiverAddress = MINT) });
    const args = await confirmed(b.fn, planOf(fromSolana));
    for (let i = 0; i < 2; i++) {
      const out = await call('bridge_create_order', args, b.fn);
      expect(out.p.error.code).toBe('BAD_DEPOSIT_ADDRESS');
      expectNoInstruction(out);
      expect(out.text).not.toContain(MINT);
    }
    expect(b.creates()).toHaveLength(1);
  });
});

describe('texts follow the open routes', () => {
  it('bridge_supported, the tool descriptions and the server instructions name exactly the open routes', async () => {
    const label = (r: BridgeRoute) => `${BRIDGE_CHAINS[r.from].label} USDC to ${BRIDGE_CHAINS[r.to].label} USDC`;
    for (const names of [['base-stellar', 'stellar-base', 'stellar-solana'], ['bnb-stellar'], NAMES]) {
      const env = on(names.join(','));
      const open = ALL.filter((r) => names.includes(routeName(r)));
      const { p } = await call('bridge_supported', {}, backend().fn, env);
      expect(p.routes).toEqual(open.map((r) => ({ sourceChain: r.from, sourceToken: 'USDC', destinationChain: r.to, destinationToken: 'USDC' })));
      const tools: any[] = (await rpc('tools/list', {}, backend().fn, env)).tools;
      const { instructions } = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } }, backend().fn, env);
      const list = open.map(label).join('; ');
      const texts = [tools.find((t) => t.name === 'bridge_quote').description, tools.find((t) => t.name === 'bridge_supported').description, instructions.split('Bridge (beta)')[1]];
      expect(texts[0]).toContain(`Routes: ${list}. Any other route is refused.`);
      expect(texts[1]).toContain(`Routes of this server: ${list}. `);
      expect(texts[2]).toContain(`Routes: ${list}; nothing else.`);
      for (const r of ALL.filter((x) => !open.includes(x))) for (const text of texts) expect(text).not.toContain(label(r));
    }
  });

  it('the input schemas do not depend on it', async () => {
    const schemas = async (env: Env) => (await rpc('tools/list', {}, backend().fn, env)).tools.map((t: any) => [t.name, t.inputSchema]);
    expect(await schemas(EVERY)).toEqual(await schemas(on()));
  });

  it('the gift card terms offer the bridge to Base only while that route is open', async () => {
    const gift = { EXPOSE_GIFT_TOOLS: '1', EXPOSE_GIFT_ORDER_TOOLS: '1', EXPOSE_GIFT_STELLAR: '1' };
    const text = async (env: Env) => (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } }, backend().fn, { ...env, ...gift })).instructions as string;
    expect(await text(EVERY)).toContain('first bridge it to their own Base wallet');
    expect(await text(on('base-stellar,stellar-solana'))).not.toContain('first bridge it to their own Base wallet');
  });
});

describe.each(ALL.map((r) => [routeName(r), r] as const))('%s', (name, r) => {
  const plan = planOf(r);
  const [from, to] = [BRIDGE_CHAINS[r.from], BRIDGE_CHAINS[r.to]];

  it('is refused while the list does not name it, also for an order made before', async () => {
    const others = NAMES.filter((n) => n !== name).join(',');
    const closed = [on(others), ...(DEFAULT.includes(name) ? [] : [on()])];
    for (const env of closed) {
      const b = backend();
      const args = await confirmed(b.fn, plan);
      const before = b.calls.length;
      for (const tool of ['bridge_quote', 'bridge_create_order']) {
        const out = await call(tool, args, b.fn, env);
        expect(out.p.error.code).toBe('UNSUPPORTED_ROUTE');
        expect(out.p.error.message).toContain(`USDC on ${from.label} to USDC on ${to.label} is not available.`);
        expectNoInstruction(out);
      }
      expect(b.calls).toHaveLength(before);
      expect((await call('bridge_create_order', args, b.fn)).isError).toBe(false);
      for (const by of [{ rozoPaymentId: ORDER_ID }, { quoteId: args.quoteId }]) {
        const { p } = await call('bridge_status', by, b.fn, env);
        expect(p.guidance).toMatch(/^This order cannot be paid through this server; do not pay it\./);
      }
    }
  });

  it('quotes, orders, replays and reports, with only this route open', async () => {
    const env = on(name);
    const b = backend();
    const q = await call('bridge_quote', plan, b.fn, env);
    expect(q.p).toMatchObject({ send: { chainId: USDC[r.from]![0], token: 'USDC', amount: '5.05' }, fee: { amount: '0.05' }, recipient: { chainId: USDC[r.to]![0], token: 'USDC', address: plan.destinationAddress, amount: '5' } });
    const args = { ...plan, sendAmount: '5.05', quoteId: q.p.quoteId };
    const out = await call('bridge_create_order', args, b.fn, env);
    expect(out.isError).toBe(false);
    const { orderId, ...body } = b.creates()[0]!.body;
    expect(orderId).toMatch(/^mcp_b_/);
    expect(body).toEqual({
      appId: 'rozoAgent', type: 'exactOut', display: { title: 'Payment', currency: 'USD' },
      source: { chainId: Number(from.id), tokenSymbol: 'USDC', tokenAddress: ref(r.from, r.fromToken) },
      destination: { chainId: Number(to.id), receiverAddress: plan.destinationAddress, tokenSymbol: 'USDC', tokenAddress: ref(r.to, r.toToken), amount: '5' },
    });
    expect(out.p.deposit).toMatchObject({ chain: from.label, chainId: from.id, token: 'USDC', tokenAddress: r.fromToken, address: DEPOSIT[from.family], amount: '5.05', memo: r.from === 'stellar' ? '12345678' : null });
    expect(out.p.recipient).toMatchObject({ chain: to.label, address: plan.destinationAddress, amount: '5' });
    expect(out.p.instructions.join(' ').includes('The memo is required')).toBe(r.from === 'stellar');
    // Only BNB Chain differs from what a payer expects.
    expect(out.p.instructions.filter((i: string) => /decimals/.test(i))).toEqual(r.from === 'bnb' ? ['USDC on BNB Chain has 18 decimals: a transfer built by hand must use 18.'] : []);
    expect((await call('bridge_create_order', args, b.fn, env)).p).toMatchObject({ replayed: true, deposit: out.p.deposit });
    expect(b.creates()).toHaveLength(1);
    expect((await call('bridge_status', { quoteId: args.quoteId }, b.fn, env)).p).toMatchObject({ state: 'awaiting_payment', guidance: expect.stringContaining('call bridge_create_order with the same quoteId') });
    // A Stellar recipient is read at the quote, the create and the replay; no other one is.
    expect(b.calls.filter((c) => c.url.startsWith(HORIZON_BASE))).toHaveLength(r.to === 'stellar' ? 3 : 0);
  });

  it('a recipient address in a wrong format is refused without a request', async () => {
    const sum = toChecksumAddress(EVM);
    const i = [...sum].findIndex((ch, n) => n > 1 && /[a-f]/.test(ch));
    const bad = {
      evm: [EVM.slice(0, -1), EVM + '0', EVM.slice(2), sum.slice(0, i) + sum[i]!.toUpperCase() + sum.slice(i + 1), '0x' + '0'.repeat(40), r.toToken, SOL, G],
      solana: [SOL.slice(0, 30), SOL + '1', SOL_OFF_CURVE, '1'.repeat(32), r.toToken, EVM, G],
      stellar: [G.slice(0, 55), G.slice(0, 30) + (G[30] === 'A' ? 'B' : 'A') + G.slice(31), 'C' + G.slice(1), 'M' + G.slice(1), r.toToken, EVM, SOL],
    }[to.family];
    for (const destinationAddress of bad) for (const tool of ['bridge_quote', 'bridge_create_order']) {
      const b = backend();
      const out = await call(tool, { ...plan, destinationAddress, sendAmount: '5.05', quoteId: 'x' }, b.fn);
      expect([destinationAddress, out.p.error?.code]).toEqual([destinationAddress, 'BAD_DESTINATION_ADDRESS']);
      expect(b.calls).toEqual([]);
    }
  });

  /** The same change in a quote and in an order: neither is shown, and the order is not payable by status either. */
  async function refusedBoth(change: Twist, what: unknown) {
    expect([what, (await call('bridge_quote', plan, backend({ quote: change }).fn)).p.error?.code]).toEqual([what, 'QUOTE_MISMATCH']);
    const b = backend({ order: change });
    const args = await confirmed(b.fn, plan);
    const out = await call('bridge_create_order', args, b.fn);
    expect([what, out.p.error?.code]).toEqual([what, 'ORDER_MISMATCH']);
    expectNoInstruction(out);
    expect((await call('bridge_status', { quoteId: args.quoteId }, b.fn)).p.guidance).toMatch(/^This order cannot be paid through this server/);
  }

  it('another token contract, issuer, symbol or chain on either side is refused', async () => {
    for (const [side, k] of [['source', r.from], ['destination', r.to]] as const) {
      const others = {
        // USDC of another chain, a bridged USDC.e, and USDT where there is one.
        evm: ['0x2791bca1f2de4661ed88a30c99a7a9449aa84174', '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', EVM, 'usdt' in BRIDGE_CHAINS[k] ? (BRIDGE_CHAINS[k] as { usdt: string }).usdt : EVM, k === 'base' ? USDC.bnb![1] : USDC.base![1]],
        solana: [BRIDGE_CHAINS.solana.usdt, SOL],
        stellar: [G, `USDC:${G}`, `EURC:${BRIDGE_CHAINS.stellar.usdc}`],
      }[family(k)];
      for (const token of [...others, '']) await refusedBoth((o) => (o[side].tokenAddress = token), [side, token]);
      await refusedBoth((o) => (o[side].tokenSymbol = 'USDT'), [side, 'USDT']);
      for (const id of Object.values(BRIDGE_CHAINS).map((c) => c.id).filter((x) => x !== BRIDGE_CHAINS[k].id)) await refusedBoth((o) => (o[side].chainId = id), [side, id]);
    }
  });

  it('an amount in base units, or finer than 6 decimals, is refused', async () => {
    const decimals = r.from === 'bnb' ? 18 : r.from === 'stellar' ? 7 : 6;
    const units = (micros: bigint, d: number) => (micros * 10n ** BigInt(d)) / 1_000_000n;
    for (const d of new Set([decimals, 6, 18])) {
      await refusedBoth((o) => (o.source.amount = String(units(5_050_000n, d))), ['base units', d]);
      await refusedBoth((o) => Object.assign(o.source, { amount: String(units(5_050_000n, d)), fee: String(units(50_000n, d)) }), ['base units with fee', d]);
    }
    // 5.05 written with 6 decimals and read with 18.
    await refusedBoth((o) => (o.source.amount = '0.00000000000505'), 'scaled down');
    await refusedBoth((o) => (o.source.amount = '5.050000000000000001'), 'one unit of 18 decimals more');
    await refusedBoth((o) => (o.source.amount = '5.0500001'), 'one unit of 7 decimals more');
    await refusedBoth((o) => (o.source.amount = 5.05), 'a number');
    await refusedBoth((o) => (o.destination.amount = '5.000000000000000001'), 'received');
    // The same amount with 18 decimals written out is the same amount, shown in the short form.
    const padded: Twist = (o) => Object.assign(o.source, { amount: '5.050000000000000000', fee: '0.050000000000000000' });
    const b = backend({ quote: padded, order: padded });
    expect((await call('bridge_create_order', await confirmed(b.fn, plan), b.fn)).p.deposit.amount).toBe('5.05');
  });

  it('a deposit instruction that cannot be used on the paying chain is not shown', async () => {
    const otherFamily = { evm: SOL_DEPOSIT, solana: G_DEPOSIT, stellar: EVM_DEPOSIT }[from.family];
    const cases: [Record<string, unknown>, string][] = [
      [{ receiverAddress: '' }, 'DEPOSIT_INCOMPLETE'],
      [{ receiverAddress: otherFamily }, 'DEPOSIT_INCOMPLETE'],
      [{ receiverAddress: DEPOSIT[from.family].slice(0, -1) }, 'DEPOSIT_INCOMPLETE'],
      [{ receiverAddress: r.fromToken }, 'BAD_DEPOSIT_ADDRESS'],
      [{ receiverAddressContract: 'C' }, 'ORDER_MISMATCH'],
      // Stellar needs its memo, an EVM transfer cannot carry one; Solana may have one.
      ...(from.family === 'stellar' ? [[{ receiverMemo: null }, 'DEPOSIT_INCOMPLETE'], [{ receiverMemo: 'a'.repeat(29) }, 'DEPOSIT_INCOMPLETE']] as [Record<string, unknown>, string][]
        : from.family === 'evm' ? [[{ receiverMemo: '1' }, 'DEPOSIT_INCOMPLETE']] as [Record<string, unknown>, string][] : []),
    ];
    for (const [change, code] of cases) {
      const b = backend({ order: (o) => Object.assign(o.source, change) });
      const out = await call('bridge_create_order', await confirmed(b.fn, plan), b.fn);
      expect([change, out.p.error?.code]).toEqual([change, code]);
      expectNoInstruction(out);
    }
    if (from.family === 'solana') {
      const b = backend({ order: (o) => (o.source.receiverMemo = '87654321') });
      const { p } = await call('bridge_create_order', await confirmed(b.fn, plan), b.fn);
      expect(p.deposit).toMatchObject({ address: SOL_DEPOSIT, memo: '87654321' });
      expect(p.instructions.join(' ')).toContain('The memo is required');
    }
  });

  it('another recipient, a recipient memo or a changed price is refused', async () => {
    await refusedBoth((o) => (o.destination.receiverAddress = DEPOSIT[to.family]), 'recipient');
    await refusedBoth((o) => (o.destination.receiverMemo = '1'), 'recipient memo');
    await refusedBoth((o) => (o.source.fee = '0.04'), 'fee that does not add up');
    const b = backend({ order: (o) => Object.assign(o.source, { amount: '5.06', fee: '0.06' }) });
    const out = await call('bridge_create_order', await confirmed(b.fn, plan), b.fn);
    expect(out.p.error.code).toBe('PRICE_CHANGED');
    expectNoInstruction(out);
  });

  it('the limit counts the amount to send, fee included', async () => {
    const b = backend();
    expect((await call('bridge_quote', { ...plan, amount: '9999.95' }, b.fn)).p.send.amount).toBe('10000');
    for (const amount of ['9999.950001', '10000']) {
      const out = await call('bridge_quote', { ...plan, amount }, b.fn);
      expect(out.p).toMatchObject({ error: { code: 'ABOVE_ORDER_LIMIT' }, maxAmount: '10000' });
    }
    const none = backend();
    expect((await call('bridge_quote', { ...plan, amount: '10000.000001' }, none.fn)).p.error.code).toBe('BAD_AMOUNT');
    expect((await call('bridge_quote', plan, none.fn, on(name, '4.99'))).p.error.code).toBe('ABOVE_ORDER_LIMIT');
    expect(none.calls).toEqual([]);
    const args = await confirmed(b.fn, plan);
    const out = await call('bridge_create_order', args, b.fn, on(name, '5.04'));
    expect(out.p.error.code).toBe('ABOVE_ORDER_LIMIT');
    expectNoInstruction(out);
    expect(b.creates()).toHaveLength(0);
  });

  it.runIf(r.to === 'stellar')('needs an authorized USDC trustline with room', async () => {
    for (const [trustline, code] of [[{ is_authorized: false }, 'NO_USDC_TRUSTLINE'], [{ asset_issuer: G }, 'NO_USDC_TRUSTLINE'], [{ limit: '4.9999999' }, 'TRUSTLINE_LIMIT'], [{ limit: 'x' }, 'TRUSTLINE_UNKNOWN']] as const) {
      const b = backend({ trustline });
      expect((await call('bridge_quote', plan, b.fn)).p.error.code).toBe(code);
      expect(b.calls).toHaveLength(1);
    }
  });
});
