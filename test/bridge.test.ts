import { describe, expect, it, vi } from 'vitest';
import { handleMcp, type Env } from '../src/index';
import { INTENTS_BASE } from '../src/api';
import { ADDRESSES, HASHED, blacklistMatcher, isBlacklisted } from '../src/blacklist';
import { readAmount } from '../src/order-state';
import { sha256Hex } from '../src/sha256';
import { canonicalAddress, isOnCurve, isStellarAccount, solanaBytes, toChecksumAddress } from '../src/address';
import { BRIDGE_APP_ID, BRIDGE_CHAINS, HORIZON_BASE, bridgeState, depositMemo, fromMicros, toMicros } from '../src/bridge';
import { BRIDGE_ROUTES, type BridgeRoute } from '../src/bridge-routes';
import { CLIENT_IP_HEADER, DIRECT_INTENTS_BASE, PROXY_AUTH_HEADER } from '../src/client-ip';
import { ACCEPTED_DEPOSIT_TOKENS } from '../src/funding';

// These tests cover every chain and token the code knows, so the route table is replaced by all pairs. The real table and
// the order limit are tested in bridge-limits.test.ts.
vi.mock('../src/bridge-routes', () => ({ BRIDGE_ROUTES: [] }));
for (const [from, a] of Object.entries(BRIDGE_CHAINS)) {
  for (const [to, b] of Object.entries(BRIDGE_CHAINS)) {
    for (const fromToken of [a.usdc, ...('usdt' in a ? [a.usdt] : [])]) (BRIDGE_ROUTES as BridgeRoute[]).push({ from, fromToken, to, toToken: b.usdc } as BridgeRoute);
  }
}

const ON: Env = { EXPOSE_BRIDGE_TOOLS: 'true', BRIDGE_MAX_ORDER_USD: '10000' };
const BRIDGE_TOOLS = ['bridge_create_order', 'bridge_quote', 'bridge_status', 'bridge_supported'];
const ORDER_ID = '11111111-2222-4333-8444-555555555555';

// ---- Fake addresses: valid in format, built from repeated bytes ----

const EVM = '0x' + 'ab'.repeat(20);
const EVM_DEPOSIT = '0x' + 'cd'.repeat(20);

function base58(bytes: Uint8Array): string {
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = bytes.reduce((acc, b) => acc * 256n + BigInt(b), 0n);
  let out = '';
  for (; n > 0n; n /= 58n) out = A[Number(n % 58n)] + out;
  return out;
}
const filled = (b: number) => new Uint8Array(32).fill(b);
const range = Array.from({ length: 100 }, (_, i) => i + 10);
const SOL = base58(filled(range.find((b) => isOnCurve(filled(b)))!));
const SOL_OFF_CURVE = base58(filled(range.find((b) => !isOnCurve(filled(b)))!));

function stellar(fill: number, version = 6 << 3): string {
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const body = [version, ...filled(fill)];
  let crc = 0;
  for (const b of body) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  const bits = [...body, crc & 0xff, crc >> 8].map((b) => b.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{5}/g)!.map((x) => B32[parseInt(x, 2)]).join('');
}
const G = stellar(7);
const G_DEPOSIT = stellar(9);

// Plaintext entries of the blacklist, one per family.
const BAD_EVM = ADDRESSES.find((a) => a.startsWith('0x'))!;
const BAD_SOL = ADDRESSES.find((a) => a.length === 44)!;

/** Horizon's answer for G with one USDC trustline. */
const account = (over: Record<string, unknown> = {}): Reply => ({
  status: 200,
  json: { account_id: G, balances: [{ asset_code: 'USDC', asset_issuer: BRIDGE_CHAINS.stellar.usdc, is_authorized: true, limit: '1000.0000000', balance: '10.0000000', buying_liabilities: '0.0000000', ...over }] },
});

// ---- Harness: real JSON-RPC through handleMcp with an injected fetch ----

type Call = { url: string; method: string; body: any; headers: Record<string, string> };
type Reply = { status: number; json?: unknown } | 'throw';
const NOT_FOUND: Reply = { status: 404, json: { error: { code: 'paymentNotFound', message: 'Payment not found' } } };

/** An order or quote exactly as asked, priced with a 0.05 fee. */
function priced(b: any, over: Record<string, unknown> = {}) {
  return {
    id: null, status: 'dryrun', appId: b.appId, orderId: b.orderId, type: b.type,
    source: { chainId: String(b.source.chainId), tokenSymbol: b.source.tokenSymbol, tokenAddress: b.source.tokenAddress, amount: fromMicros(toMicros(b.destination.amount)! + 50_000n), fee: '0.0500' },
    destination: { chainId: String(b.destination.chainId), receiverAddress: b.destination.receiverAddress, receiverMemo: null, tokenSymbol: 'USDC', tokenAddress: b.destination.tokenAddress, amount: b.destination.amount },
    quote: { etaSeconds: { min: 30, max: 90 } },
    ...over,
  };
}
function order(b: any, over: Record<string, any> = {}) {
  const o = priced(b, { id: ORDER_ID, status: 'payment_unpaid', expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  const chain = String(b.source.chainId);
  const deposit = { receiverAddress: chain === '1500' ? G_DEPOSIT : chain === '900' ? SOL_OFF_CURVE : EVM_DEPOSIT, receiverMemo: chain === '1500' ? '12345678' : null };
  return { ...o, ...over, source: { ...o.source, ...deposit, ...(over.source ?? {}) } };
}

interface Backend {
  quote?: (c: Call) => Reply;
  create?: (c: Call) => Reply;
  byOrder?: (c: Call) => Reply;
  byId?: (c: Call) => Reply;
  horizon?: (c: Call) => Reply;
}

/** Intents and Horizon doubles. Without overrides a created order is found again by its orderId. */
function backend(h: Backend = {}) {
  const calls: Call[] = [];
  let created: any = null;
  const reply = (c: Call): Reply => {
    const path = c.url.replace(DIRECT_INTENTS_BASE, INTENTS_BASE).replace(INTENTS_BASE, '');
    if (c.url.startsWith(HORIZON_BASE)) {
      return h.horizon?.(c) ?? account();
    }
    if (path === '/payments?dryrun=true') return h.quote?.(c) ?? { status: 200, json: priced(c.body) };
    if (path === '/payments' && c.method === 'POST') {
      if (h.create) return h.create(c);
      created = order(c.body);
      return { status: 201, json: created };
    }
    if (path.startsWith(`/payments/order/${BRIDGE_APP_ID}/`)) return h.byOrder?.(c) ?? (created ? { status: 200, json: created } : NOT_FOUND);
    if (path.startsWith('/payments/') && h.byId) return h.byId(c);
    throw new Error(`unexpected call ${c.method} ${c.url}`);
  };
  const fn = async (url: string, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const c: Call = { url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null, headers };
    calls.push(c);
    const r = reply(c);
    if (r === 'throw') throw new TypeError('network down');
    return new Response(JSON.stringify(r.json ?? null), { status: r.status });
  };
  const creates = () => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/payments'));
  return { fn: fn as unknown as typeof fetch, calls, creates };
}

async function rpc(method: string, params: unknown, fn: typeof fetch, env: Env = ON, headers: Record<string, string> = {}) {
  const res = await handleMcp(
    new Request('https://mcp.rozo.ai/mcp?src=test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    fn,
    env,
  );
  return ((await res.json()) as any).result;
}

async function call(name: string, args: unknown, fn: typeof fetch, headers?: Record<string, string>, env?: Env) {
  const result = await rpc('tools/call', { name, arguments: args }, fn, env, headers);
  const text = result.content[0].text as string;
  return { isError: Boolean(result.isError), text, p: JSON.parse(text) as any };
}

const PLAN = { destinationChain: 'base', destinationAddress: EVM, amount: '5', sourceChain: 'solana', sourceToken: 'USDT' };

/** Quotes, then gives the arguments of the confirmed create. */
async function confirmed(fn: typeof fetch, plan: Record<string, unknown> = PLAN) {
  const q = await call('bridge_quote', plan, fn);
  expect(q.isError).toBe(false);
  return { ...plan, sendAmount: q.p.send.amount, quoteId: q.p.quoteId } as Record<string, unknown> & { quoteId: string };
}

describe('address checks', () => {
  it('EIP-55: accepts the published token contracts, refuses a wrong case', () => {
    const published = ACCEPTED_DEPOSIT_TOKENS.filter((t) => t.chain !== 'Base').flatMap((t) => [t.USDC, t.USDT]);
    for (const a of [...published, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913']) {
      expect(toChecksumAddress(a.toLowerCase())).toBe(a);
      expect(canonicalAddress('evm', a)).toBe(a);
    }
    const sum = toChecksumAddress(EVM);
    const i = [...sum].findIndex((ch, n) => n > 1 && /[a-f]/.test(ch));
    expect(canonicalAddress('evm', sum.slice(0, i) + sum[i]!.toUpperCase() + sum.slice(i + 1))).toBeNull();
    expect(canonicalAddress('evm', EVM)).toBe(EVM);
    expect(canonicalAddress('evm', EVM.slice(0, -1))).toBeNull();
  });

  it('Solana: 32 bytes on the curve only', async () => {
    const pair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
    expect(isOnCurve(new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer))).toBe(true);
    expect(canonicalAddress('solana', SOL)).toBe(SOL);
    expect(solanaBytes(SOL_OFF_CURVE)).toHaveLength(32);
    expect(canonicalAddress('solana', SOL_OFF_CURVE)).toBeNull();
    expect(canonicalAddress('solana', SOL.slice(0, 30))).toBeNull();
  });

  it('Stellar: G account with a valid checksum only', () => {
    expect(isStellarAccount(G)).toBe(true);
    expect(isStellarAccount(BRIDGE_CHAINS.stellar.usdc)).toBe(true);
    expect(isStellarAccount(G.slice(0, 30) + (G[30] === 'A' ? 'B' : 'A') + G.slice(31))).toBe(false);
    expect(isStellarAccount('C' + G.slice(1))).toBe(false);
    // Valid checksum, wrong version byte: 0x31 to 0x37 also start with G; then C, M, S, T, X, P.
    for (let v = 0x31; v <= 0x37; v++) {
      expect(stellar(7, v)).toMatch(/^G/);
      expect(isStellarAccount(stellar(7, v))).toBe(false);
    }
    for (const v of [2, 12, 18, 19, 23, 15]) expect(isStellarAccount(stellar(7, v << 3))).toBe(false);
  });
});

describe('blacklist', () => {
  const upper = (a: string) => '0x' + a.slice(2).toUpperCase();

  it('has 113 unique entries: 22 in plaintext and 91 as hashes', () => {
    expect(ADDRESSES).toHaveLength(22);
    expect(HASHED).toHaveLength(91);
    for (const h of HASHED) expect(h).toMatch(/^[0-9a-f]{64}$/);
    const plain = ADDRESSES.map((a) => sha256Hex(a.startsWith('0x') ? a.toLowerCase() : a));
    expect(new Set([...plain, ...HASHED]).size).toBe(113);
  });

  it('plaintext entries match, and case is ignored for EVM only', () => {
    for (const a of ADDRESSES) {
      expect(isBlacklisted(a)).toBe(true);
      expect(isBlacklisted(` ${a} `)).toBe(true);
      const evm = a.startsWith('0x');
      expect(isBlacklisted(evm ? upper(a) : a.toLowerCase())).toBe(evm);
    }
  });

  it('hashed entries match the same way (synthetic addresses)', () => {
    const match = blacklistMatcher([], [EVM, SOL, G].map(sha256Hex));
    for (const a of [EVM, upper(EVM), toChecksumAddress(EVM), ` ${EVM} `, SOL, G, `${G}\n`]) expect(match(a)).toBe(true);
    for (const a of [EVM_DEPOSIT, SOL_OFF_CURVE, G_DEPOSIT, SOL.toLowerCase(), G.toLowerCase(), '', ' ', null, undefined, 1, sha256Hex(EVM)]) expect(match(a)).toBe(false);
    for (const a of [EVM, SOL, G]) expect(isBlacklisted(a)).toBe(false);
    // An uppercase 0X prefix is the same EVM address, in the plaintext list and in the hashed one.
    expect(match('0X' + EVM.slice(2).toUpperCase())).toBe(true);
    expect(blacklistMatcher([EVM], [])('0X' + EVM.slice(2))).toBe(true);
    const both = blacklistMatcher([EVM], [sha256Hex(SOL)]);
    expect([EVM, SOL, G].map(both)).toEqual([true, true, false]);
  });

  it('sha256Hex: published vectors, and equal to crypto.subtle at every padding length', async () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
    const texts = [...Array.from({ length: 200 }, (_, n) => Array.from({ length: n }, (_, i) => String.fromCharCode(33 + ((i * 7 + n) % 90))).join('')), '\u00e9\u20ac'.repeat(40)];
    for (const t of texts) {
      const want = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
      expect(sha256Hex(t)).toBe([...want].map((b) => b.toString(16).padStart(2, '0')).join(''));
    }
  });
});

/** payment_status adds this clause to every answer after which nothing may be sent; bridge_status has its own words. */
const CLAUSE = ' If you already sent funds for this order, do NOT pay again; contact hi@rozo.ai with the rozoPaymentId';

describe('EXPOSE_BRIDGE_TOOLS', () => {
  const names = async (env: Env) => ((await rpc('tools/list', {}, backend().fn, env)).tools as any[]).filter((t) => t.name.startsWith('bridge_')).map((t) => t.name).sort();
  const init = async (env: Env) =>
    (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } }, backend().fn, env)).instructions as string;

  it('unset or off: no tool and no word about it', async () => {
    for (const env of [{}, { EXPOSE_BRIDGE_TOOLS: '' }, { EXPOSE_BRIDGE_TOOLS: '0' }, { EXPOSE_BRIDGE_TOOLS: 'off' }]) {
      expect(await names(env)).toEqual([]);
      expect(await init(env)).not.toMatch(/bridge_/);
    }
  });

  it('"1" or "true": four tools with annotations, and one sentence in the instructions', async () => {
    for (const v of ['1', 'true']) expect(await names({ EXPOSE_BRIDGE_TOOLS: v })).toEqual(BRIDGE_TOOLS);
    expect(await init(ON)).toMatch(/bridge_quote.*explicit confirmation.*bridge_create_order once/);
    const tools = (await rpc('tools/list', {}, backend().fn)).tools as any[];
    for (const n of BRIDGE_TOOLS) {
      const t = tools.find((x) => x.name === n);
      expect(t.annotations).toMatchObject({ readOnlyHint: n !== 'bridge_create_order', destructiveHint: false, idempotentHint: n !== 'bridge_quote', openWorldHint: true });
    }
    const create = tools.find((t) => t.name === 'bridge_create_order').description as string;
    for (const rule of [/explicit confirmation/, /only one order per user request/i, /own wallet/, /never holds keys or funds/, /first checking bridge_status/, /does not prove that the user confirmed/]) expect(create).toMatch(rule);
    for (const n of ['bridge_quote', 'bridge_create_order']) {
      expect(tools.find((t) => t.name === n).description).toMatch(/the user must double check the destination; a wrong address cannot be recovered/);
    }
  });
});

describe('bridge_supported', () => {
  const row = (chainId: string, tokenSymbol: string, providers: string[], destinationProviders: string[]) => ({ chainId, tokenSymbol, providers, destinationProviders });
  const live = (data: unknown): typeof fetch => (async () => new Response(JSON.stringify({ data }), { status: 200 })) as unknown as typeof fetch;

  it('lists only what is live and allowed; USDT is never a payout', async () => {
    const { p } = await call('bridge_supported', {}, live([
      row('8453', 'USDC', ['rozo'], ['rozo']), row('8453', 'EURC', ['rozo'], ['rozo']),
      row('1', 'USDC', ['rozo'], []), row('1', 'USDT', ['rozo'], ['rozo']), row('1', 'ETH', ['rozo'], []),
      row('5042', 'USDC', ['rozo'], ['rozo']), row('1500', 'USDC', [], ['rozo']),
    ]));
    expect(p.sources.map((s: any) => [s.chain, s.tokens])).toEqual([['base', ['USDC']], ['ethereum', ['USDC', 'USDT']]]);
    expect(p.destinations.map((d: any) => [d.chain, d.tokens])).toEqual([['base', ['USDC']], ['stellar', ['USDC']]]);
    expect(p.limits).toMatchObject({ minAmount: '0.01', maxAmount: '10000' });
  });

  it('an unreadable list is an error, not an empty one', async () => {
    expect((await call('bridge_supported', {}, live('x'))).p.error.code).toBe('BRIDGE_UNAVAILABLE');
  });
});

describe('bridge_quote', () => {
  it('asks for a dryrun only and returns what to send, the fee and the expiry', async () => {
    const b = backend();
    const { p, isError } = await call('bridge_quote', PLAN, b.fn);
    expect(isError).toBe(false);
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0]!.url).toBe(`${INTENTS_BASE}/payments?dryrun=true`);
    expect(b.calls[0]!.body).toEqual({
      appId: 'rozoAgent', type: 'exactOut', display: { title: 'Payment', currency: 'USD' },
      source: { chainId: 900, tokenSymbol: 'USDT', tokenAddress: BRIDGE_CHAINS.solana.usdt },
      destination: { chainId: 8453, receiverAddress: EVM, tokenSymbol: 'USDC', tokenAddress: BRIDGE_CHAINS.base.usdc, amount: '5' },
    });
    expect(p.send).toMatchObject({ chain: 'Solana', token: 'USDT', amount: '5.05' });
    expect(p.fee).toMatchObject({ token: 'USDT', amount: '0.05' });
    expect(p.recipient).toMatchObject({ chain: 'Base', token: 'USDC', address: EVM, amount: '5' });
    expect(Date.parse(p.expiresAt) - Date.now()).toBeGreaterThan(4 * 60_000);
    expect(p.next).toMatch(/explicit yes/);
  });

  it('refuses bad input before any network call', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ destinationAddress: BAD_EVM }, 'BLACKLIST_HIT'],
      [{ destinationAddress: BAD_EVM.toLowerCase() }, 'BLACKLIST_HIT'],
      [{ destinationAddress: EVM + '0' }, 'BAD_DESTINATION_ADDRESS'],
      [{ destinationAddress: SOL }, 'BAD_DESTINATION_ADDRESS'],
      [{ destinationChain: 'solana' }, 'BAD_DESTINATION_ADDRESS'],
      [{ destinationChain: 'solana', destinationAddress: SOL_OFF_CURVE }, 'BAD_DESTINATION_ADDRESS'],
      [{ destinationChain: 'stellar', destinationAddress: G.slice(0, 55) }, 'BAD_DESTINATION_ADDRESS'],
      [{ destinationAddress: '0x' + '0'.repeat(40) }, 'BAD_DESTINATION_ADDRESS'],
      [{ destinationAddress: BRIDGE_CHAINS.base.usdc }, 'BAD_DESTINATION_ADDRESS'],
      [{ destinationToken: 'USDT' }, 'UNSUPPORTED_PAYOUT_TOKEN'],
      [{ amount: '0.009999' }, 'BAD_AMOUNT'],
      [{ amount: '10000.000001' }, 'BAD_AMOUNT'],
      [{ amount: '1.0000001' }, 'BAD_AMOUNT'],
      [{ amount: '1,000' }, 'BAD_AMOUNT'],
      [{ amount: '-5' }, 'BAD_AMOUNT'],
      [{ sourceChain: 'base' }, 'UNSUPPORTED_SOURCE'],
    ];
    for (const tool of ['bridge_quote', 'bridge_create_order']) {
      for (const [over, code] of cases) {
        const b = backend();
        const out = await call(tool, { ...PLAN, ...over, sendAmount: '5.05', quoteId: 'x' }, b.fn);
        expect([over, out.isError, out.p.error.code]).toEqual([over, true, code]);
        expect(b.calls).toHaveLength(0);
      }
    }
  });

  it('accepts the exact bounds', async () => {
    // The limit includes the fee, so 10000 can only be received when there is none.
    const free = () => backend({ quote: (c) => { const q = priced(c.body); return { status: 200, json: { ...q, source: { ...q.source, amount: c.body.destination.amount, fee: '0' } } }; } });
    for (const amount of ['0.01', '10000', '10000.00']) expect((await call('bridge_quote', { ...PLAN, amount }, free().fn)).isError).toBe(false);
  });

  it('maps refusals to fixed texts and never echoes the upstream message', async () => {
    const leak = 'order of someone@example.com';
    const cases: [number, string | undefined, string][] = [
      [429, 'rate_limited', 'RATE_LIMITED'], [500, 'databaseError', 'BRIDGE_UNAVAILABLE'], [503, undefined, 'BRIDGE_UNAVAILABLE'], [302, undefined, 'BRIDGE_UNAVAILABLE'],
      [400, 'amountTooLow', 'AMOUNT_TOO_LOW'], [403, 'x', 'DESTINATION_REFUSED'], [400, 'invalidDestination', 'DESTINATION_REFUSED'], [400, 'other', 'REQUEST_REFUSED'],
    ];
    for (const [status, code, want] of cases) {
      const out = await call('bridge_quote', PLAN, backend({ quote: () => ({ status, json: { error: { code, message: leak }, data: { leak } } }) }).fn);
      expect(out.p.error.code).toBe(want);
      expect(out.text).not.toContain(leak);
    }
    expect((await call('bridge_quote', PLAN, backend({ quote: () => 'throw' }).fn)).p.error.code).toBe('BRIDGE_UNAVAILABLE');
  });

  it('refuses a quote that is not what was asked', async () => {
    const twist = (f: (q: any) => void) => backend({ quote: (c) => { const q = priced(c.body); f(q); return { status: 200, json: q }; } }).fn;
    for (const f of [
      (q: any) => (q.destination.receiverAddress = EVM_DEPOSIT), (q: any) => (q.destination.amount = '4'), (q: any) => (q.destination.chainId = '1'),
      (q: any) => (q.destination.tokenSymbol = 'USDT'), (q: any) => (q.source.fee = '0.01'), (q: any) => (q.source.tokenSymbol = 'USDC'),
      (q: any) => (q.id = ORDER_ID), (q: any) => (q.status = 'payment_unpaid'), (q: any) => (q.appId = 'other'),
    ]) expect((await call('bridge_quote', PLAN, twist(f))).p.error.code).toBe('QUOTE_MISMATCH');
  });

  it('Stellar recipient: needs a USDC trustline, and unknown is not a yes', async () => {
    const plan = { ...PLAN, destinationChain: 'stellar', destinationAddress: G };
    const good = backend();
    const { p } = await call('bridge_quote', plan, good.fn);
    expect(good.calls[0]!.url).toBe(`${HORIZON_BASE}/accounts/${G}`);
    expect(good.calls[1]!.body.destination.tokenAddress).toBe(`USDC:${BRIDGE_CHAINS.stellar.usdc}`);
    expect(p.next).toMatch(/No memo is sent/);
    const cases: [Reply, string][] = [
      [{ status: 404, json: {} }, 'NO_USDC_TRUSTLINE'],
      [account({ asset_issuer: G_DEPOSIT }), 'NO_USDC_TRUSTLINE'],
      [account({ is_authorized: false }), 'NO_USDC_TRUSTLINE'],
      [account({ is_authorized: undefined }), 'NO_USDC_TRUSTLINE'],
      [account({ limit: '14.9999999' }), 'TRUSTLINE_LIMIT'],
      [account({ limit: '15.0000000', buying_liabilities: '0.0000001' }), 'TRUSTLINE_LIMIT'],
      [account({ buying_liabilities: undefined }), 'TRUSTLINE_UNKNOWN'],
      [{ status: 503 }, 'TRUSTLINE_UNKNOWN'],
      ['throw', 'TRUSTLINE_UNKNOWN'],
    ];
    for (const [r, code] of cases) {
      const b = backend({ horizon: () => r });
      expect((await call('bridge_quote', plan, b.fn)).p.error.code).toBe(code);
      expect(b.calls).toHaveLength(1);
    }
  });

  it('Stellar recipient: exactly enough room is enough', async () => {
    const b = backend({ horizon: () => account({ limit: '16.0000000', buying_liabilities: '1.0000000' }) });
    expect((await call('bridge_quote', { ...PLAN, destinationChain: 'stellar', destinationAddress: G }, b.fn)).isError).toBe(false);
  });

  it('forwards the caller IP to payment-api, never to Horizon', async () => {
    const b = backend();
    const env = { ...ON, ROZO_PROXY_SECRET: 's'.repeat(48) };
    await call('bridge_quote', { ...PLAN, destinationChain: 'stellar', destinationAddress: G }, b.fn, { 'cf-connecting-ip': '203.0.113.7' }, env);
    const [horizon, quote] = b.calls;
    expect(horizon!.headers[PROXY_AUTH_HEADER]).toBeUndefined();
    expect(horizon!.headers[CLIENT_IP_HEADER]).toBeUndefined();
    expect(quote!.url).toBe(`${DIRECT_INTENTS_BASE}/payments?dryrun=true`);
    expect(quote!.headers[CLIENT_IP_HEADER]).toBe('203.0.113.7');
  });
});

describe('bridge_create_order', () => {
  it('creates one order with the quoted body and returns the deposit instruction', async () => {
    const b = backend();
    const args = await confirmed(b.fn);
    const { p, isError } = await call('bridge_create_order', args, b.fn);
    expect(isError).toBe(false);
    expect(b.creates()).toHaveLength(1);
    const { orderId, ...body } = b.creates()[0]!.body;
    expect(body).toEqual(b.calls[0]!.body);
    expect(body.appId).toBe('rozoAgent');
    expect(orderId).toMatch(/^mcp_b_[0-9a-f]{40}$/);
    expect(body.appId).toBe('rozoAgent');
    expect(b.creates()[0]!.headers['x-api-key']).toBeUndefined();
    expect(p).toMatchObject({
      rozoPaymentId: ORDER_ID, replayed: false, state: 'awaiting_payment',
      deposit: { chain: 'Solana', token: 'USDT', address: SOL_OFF_CURVE, amount: '5.05', memo: null },
      recipient: { chain: 'Base', token: 'USDC', address: EVM, amount: '5' },
      payPage: `https://invoice.rozo.ai/checkout?id=${ORDER_ID}`,
    });
  });

  it('refuses a deposit address that is a burn address or a token contract', async () => {
    const c = BRIDGE_CHAINS;
    const cases: [string, string, string[]][] = [
      ['base', 'USDC', ['0x' + '0'.repeat(40), '0x' + '0'.repeat(36) + 'dEaD', c.base.usdc, toChecksumAddress(c.base.usdc), c.bnb.usdt]],
      ['solana', 'USDC', ['1'.repeat(32), '1nc1nerator11111111111111111111111111111111', c.solana.usdc, c.solana.usdt]],
      ['stellar', 'USDC', ['G' + 'A'.repeat(52) + 'WHF', c.stellar.usdc]],
    ];
    for (const [sourceChain, sourceToken, addresses] of cases) {
      for (const receiverAddress of addresses) {
        const b = backend({ create: (x) => ({ status: 201, json: order(x.body, { source: { receiverAddress } }) }) });
        const out = await call('bridge_create_order', await confirmed(b.fn, { ...PLAN, destinationChain: 'polygon', sourceChain, sourceToken }), b.fn);
        expect([receiverAddress, out.p.error?.code]).toEqual([receiverAddress, 'BAD_DEPOSIT_ADDRESS']);
        expect(out.p.error.message).toMatch(/Do NOT send anything/);
        expect(out.p.deposit).toBeUndefined();
        expect(out.text).not.toContain('invoice.rozo.ai');
      }
    }
  });

  it('every replayed instruction starts with a warning not to send twice', async () => {
    const WARNING = 'If you already sent this payment, do NOT send again; check bridge_status.';
    for (const plan of [PLAN, { ...PLAN, destinationChain: 'stellar', destinationAddress: G }]) {
      const b = backend();
      const args = await confirmed(b.fn, plan);
      expect((await call('bridge_create_order', args, b.fn)).p.instructions).not.toContain(WARNING);
      expect((await call('bridge_create_order', args, b.fn)).p.instructions[0]).toBe(WARNING);
    }
    let made: any = null;
    const lost = backend({ create: (c) => { made = order(c.body); return 'throw'; }, byOrder: () => (made ? { status: 200, json: made } : NOT_FOUND) });
    expect((await call('bridge_create_order', await confirmed(lost.fn), lost.fn)).p.instructions[0]).toBe(WARNING);
    const old = backend({ create: (c) => ({ status: 200, json: (made = order(c.body)) }), byId: () => ({ status: 200, json: made }) });
    expect((await call('bridge_create_order', await confirmed(old.fn), old.fn)).p.instructions[0]).toBe(WARNING);
  });

  it('a repeated call returns the same order and creates no second one', async () => {
    const b = backend();
    const args = await confirmed(b.fn);
    await call('bridge_create_order', args, b.fn);
    const again = await call('bridge_create_order', args, b.fn);
    expect(again.p).toMatchObject({ rozoPaymentId: ORDER_ID, replayed: true, state: 'awaiting_payment' });
    expect(b.creates()).toHaveLength(1);
  });

  it('refuses values that are not the quoted ones, without any call', async () => {
    const b = backend();
    const args = await confirmed(b.fn);
    const before = b.calls.length;
    for (const over of [{ destinationAddress: EVM_DEPOSIT }, { destinationChain: 'polygon' }, { amount: '6' }, { sourceChain: 'ethereum' }, { sourceToken: 'USDC' }, { sendAmount: '5.04' }]) {
      const { error } = (await call('bridge_create_order', { ...args, ...over }, b.fn)).p;
      expect(error.code).toBe('QUOTE_CHANGED');
      expect(error.message).toMatch(/already sent, do not pay again/);
    }
    expect((await call('bridge_create_order', { ...args, quoteId: 'made-up' }, b.fn)).p.error.code).toBe('BAD_QUOTE_ID');
    expect(b.calls).toHaveLength(before);
  });

  it('creates nothing when the price moved, the quote expired, or the lookup failed', async () => {
    let fee = 0;
    const moved = backend({ quote: (c) => { const q = priced(c.body); if (fee++) { q.source.amount = '5.06'; q.source.fee = '0.06'; } return { status: 200, json: q }; } });
    const START_OVER = /Nothing was created.* If a payment for this request was already sent, do not pay again and contact hi@rozo\.ai\. If nothing was sent, quote again and ask the user to confirm the new quote\.$/;
    const changed = (await call('bridge_create_order', await confirmed(moved.fn), moved.fn)).p.error;
    expect(changed.code).toBe('PRICE_CHANGED');
    expect(changed.message).toMatch(START_OVER);
    expect(moved.creates()).toHaveLength(0);

    const late = backend();
    const args = await confirmed(late.fn);
    vi.useFakeTimers({ now: Date.now() + 5 * 60_000 + 1000, toFake: ['Date'] });
    try {
      const { error } = (await call('bridge_create_order', args, late.fn)).p;
      expect(error.code).toBe('QUOTE_EXPIRED');
      expect(error.message).toMatch(START_OVER);
    } finally {
      vi.useRealTimers();
    }
    expect(late.creates()).toHaveLength(0);

    const down = backend({ byOrder: () => ({ status: 500 }) });
    expect((await call('bridge_create_order', await confirmed(down.fn), down.fn)).p.error.code).toBe('BRIDGE_UNAVAILABLE');
    expect(down.creates()).toHaveLength(0);
  });

  it('the order outlives its quote: the same order is shown until its own expiry, and never a second one', async () => {
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ['Date'] });
    try {
      const b = backend();
      const args = await confirmed(b.fn);
      const first = await call('bridge_create_order', args, b.fn);
      expect(first.isError).toBe(false);
      expect(first.p.replayed).toBe(false);
      vi.setSystemTime(start + 6 * 60_000);
      const again = await call('bridge_create_order', args, b.fn);
      expect(again.isError).toBe(false);
      expect(again.p).toMatchObject({ rozoPaymentId: ORDER_ID, replayed: true, deposit: first.p.deposit });
      expect(again.p.instructions[0]).toBe('If you already sent this payment, do NOT send again; check bridge_status.');
      expect((await call('bridge_status', { quoteId: args.quoteId }, b.fn)).p).toMatchObject({ rozoPaymentId: ORDER_ID, state: 'awaiting_payment' });
      // The order of the double expires after an hour.
      vi.setSystemTime(start + 61 * 60_000);
      const over = await call('bridge_create_order', args, b.fn);
      expect(over.p).toMatchObject({ error: { code: 'ORDER_NOT_PAYABLE' }, state: 'expired' });
      expect(over.p.deposit).toBeUndefined();
      expect(over.text).not.toContain(SOL_OFF_CURVE);
      expect(b.creates()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a slow re-quote does not carry an expired quote through', async () => {
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ['Date'] });
    try {
      let n = 0;
      const b = backend({ quote: (c) => { if (n++) vi.setSystemTime(start + 5 * 60_000); return { status: 200, json: priced(c.body) }; } });
      const args = await confirmed(b.fn);
      vi.setSystemTime(start + 5 * 60_000 - 1000);
      expect((await call('bridge_create_order', args, b.fn)).p.error.code).toBe('QUOTE_EXPIRED');
      expect(n).toBe(2);
      expect(b.creates()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('price moved between the re-quote and the create: no instructions, also when asked again', async () => {
    let made: any = null;
    const b = backend({
      create: (c) => ({ status: 201, json: (made = order(c.body, { source: { amount: '5.06', fee: '0.06' } })) }),
      byOrder: () => (made ? { status: 200, json: made } : NOT_FOUND),
    });
    const args = await confirmed(b.fn);
    for (let i = 0; i < 2; i++) {
      const out = await call('bridge_create_order', args, b.fn);
      expect(out.p.error.code).toBe('PRICE_CHANGED');
      expect(out.p.error.message).toMatch(/price changed.*Do NOT pay this order.*already paid, do not pay again.*expires and costs nothing: quote again/);
      expect(out.p.deposit).toBeUndefined();
      expect(Object.keys(out.p).sort()).toEqual(['error', 'quoteId']);
      expect(out.text).not.toContain(ORDER_ID);
      expect(out.text).not.toContain(SOL_OFF_CURVE);
    }
    expect(b.creates()).toHaveLength(1);
  });

  it('Stellar recipient: the trustline is read again before the create, and before an existing order is shown', async () => {
    const plan = { ...PLAN, destinationChain: 'stellar', destinationAddress: G };
    const cases: [Reply, string][] = [['throw', 'TRUSTLINE_UNKNOWN'], [{ status: 404, json: {} }, 'NO_USDC_TRUSTLINE'], [account({ balance: '999.0000000' }), 'TRUSTLINE_LIMIT']];
    for (const [r, code] of cases) {
      let now: Reply = account();
      const b = backend({ horizon: () => now });
      const args = await confirmed(b.fn, plan);
      now = r;
      const refused = await call('bridge_create_order', args, b.fn);
      expect(refused.p.error.code).toBe(code);
      expect(refused.p.error.message).toMatch(/No order was created/);
      expect(b.creates()).toHaveLength(0);

      now = account();
      expect((await call('bridge_create_order', args, b.fn)).isError).toBe(false);
      now = r;
      const again = await call('bridge_create_order', args, b.fn);
      expect(again.p.error.code).toBe(code);
      expect(again.p.error.message).toMatch(/already has an unpaid order.*Do NOT pay it/);
      expect(again.text).not.toContain(SOL_OFF_CURVE);
      expect(b.creates()).toHaveLength(1);
    }
  });

  it('Stellar recipient: a payment that arrives during the trustline check stops the replay', async () => {
    const plan = { ...PLAN, destinationChain: 'stellar', destinationAddress: G };
    let made: any = null;
    let onHorizon = () => {};
    const b = backend({
      create: (c) => ({ status: 201, json: (made = order(c.body)) }),
      byOrder: () => (made === null ? NOT_FOUND : made === 'down' ? { status: 500 } : { status: 200, json: made }),
      horizon: () => { onHorizon(); return account(); },
    });
    const args = await confirmed(b.fn, plan);
    expect((await call('bridge_create_order', args, b.fn)).isError).toBe(false);
    const unpaid = made;
    const flips: [unknown, string][] = [
      [{ ...unpaid, earlierPayment: { detected: true, chainId: '900', chainName: 'Solana', confirming: true } }, 'ORDER_NOT_PAYABLE'],
      [{ ...unpaid, source: { ...unpaid.source, txHash: 'tx', amountReceived: '5.05' } }, 'ORDER_NOT_PAYABLE'],
      [{ ...unpaid, status: 'payment_payin_completed' }, 'ORDER_NOT_PAYABLE'],
      ['down', 'STATUS_UNAVAILABLE'],
    ];
    for (const [after, code] of flips) {
      made = unpaid;
      onHorizon = () => { made = after; };
      const out = await call('bridge_create_order', args, b.fn);
      expect(out.p.error.code).toBe(code);
      expect(out.p.deposit).toBeUndefined();
      expect(out.text).not.toContain(SOL_OFF_CURVE);
      expect(b.calls.at(-1)!.url).toContain('/payments/order/');
    }
    expect(b.creates()).toHaveLength(1);
  });

  it('funds seen on an unpaid-looking order: instructions are not shown again', async () => {
    let made: any = null;
    const b = backend({ create: (c) => ({ status: 201, json: (made = order(c.body)) }), byOrder: () => (made ? { status: 200, json: made } : NOT_FOUND) });
    const args = await confirmed(b.fn);
    expect((await call('bridge_create_order', args, b.fn)).isError).toBe(false);
    made = { ...made, earlierPayment: { detected: true, chainId: '56', chainName: 'BNB Chain' } };
    const out = await call('bridge_create_order', args, b.fn);
    expect(out.p).toMatchObject({ error: { code: 'ORDER_NOT_PAYABLE' }, state: 'processing' });
    expect(out.p.error.message).toMatch(/Funds were already seen.*Do NOT pay again/);
    expect(out.text).not.toContain(SOL_OFF_CURVE);
  });

  it('a lost answer is settled by one read, never by a second create', async () => {
    for (const lost of ['throw', { status: 502 }, { status: 409, json: { error: { code: 'orderIdConflict' } } }] as Reply[]) {
      const unknown = backend({ create: () => lost });
      const args = await confirmed(unknown.fn);
      const out = await call('bridge_create_order', args, unknown.fn);
      expect(out.p).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' }, quoteId: args.quoteId });
      expect(out.p.error.message).toMatch(/Do not pay.*bridge_status/);
      expect(unknown.creates()).toHaveLength(1);

      let body: any = null;
      const found = backend({ create: (c) => { body = c.body; return lost; }, byOrder: () => (body ? { status: 200, json: order(body) } : NOT_FOUND) });
      const ok = await call('bridge_create_order', await confirmed(found.fn), found.fn);
      expect(ok.p).toMatchObject({ rozoPaymentId: ORDER_ID, state: 'awaiting_payment' });
      expect(found.creates()).toHaveLength(1);
    }
  });

  it('a create answered with an existing order (200): only a fresh read by id decides', async () => {
    const paid = { status: 'payment_payin_completed' };
    const seen = { earlierPayment: { detected: true, chainId: '900', chainName: 'Solana' } };
    const cases: [(o: any) => Reply, string | null, string][] = [
      [(o) => ({ status: 200, json: o }), null, ''],
      [(o) => ({ status: 200, json: { ...o, ...paid } }), 'ORDER_NOT_PAYABLE', 'Do NOT pay again'],
      [(o) => ({ status: 200, json: { ...o, ...seen } }), 'ORDER_NOT_PAYABLE', 'Do NOT pay again'],
      [(o) => ({ status: 200, json: { ...o, orderId: 'other' } }), 'STATUS_UNAVAILABLE', 'Do not pay'],
      [() => 'throw', 'STATUS_UNAVAILABLE', 'Do not pay'],
      [() => ({ status: 500 }), 'STATUS_UNAVAILABLE', 'Do not pay'],
      [() => ({ status: 429 }), 'STATUS_UNAVAILABLE', 'Do not pay'],
      [() => NOT_FOUND, 'STATUS_UNAVAILABLE', 'Do not pay'],
    ];
    for (const [read, code, message] of cases) {
      let made: any = null;
      const b = backend({ create: (c) => ({ status: 200, json: (made = order(c.body)) }), byId: () => read(made) });
      const out = await call('bridge_create_order', await confirmed(b.fn), b.fn);
      expect(b.calls.at(-1)).toMatchObject({ method: 'GET', url: expect.stringMatching(new RegExp(`/payments/${ORDER_ID}$`)) });
      expect(b.creates()).toHaveLength(1);
      if (code === null) {
        expect(out.p).toMatchObject({ rozoPaymentId: ORDER_ID, replayed: true, state: 'awaiting_payment', deposit: { address: SOL_OFF_CURVE } });
        continue;
      }
      expect(out.p.error.code).toBe(code);
      expect(out.p.error.message).toContain(message);
      expect(out.p.deposit).toBeUndefined();
      expect(out.text).not.toContain(SOL_OFF_CURVE);
      expect(out.text).not.toContain('invoice.rozo.ai');
    }
  });

  it('a clear refusal is not an unknown outcome', async () => {
    const b = backend({ create: () => ({ status: 429, json: { error: { code: 'rate_limited' } } }) });
    expect((await call('bridge_create_order', await confirmed(b.fn), b.fn)).p.error.code).toBe('RATE_LIMITED');
  });

  it('gives no deposit address when the order differs, is incomplete, blacklisted, paid or closed', async () => {
    const cases: [Record<string, any>, string][] = [
      [{ destination: {} }, 'ORDER_MISMATCH'],
      [{ source: { amount: '6' } }, 'ORDER_MISMATCH'],
      [{ source: { receiverAddressContract: 'C' } }, 'ORDER_MISMATCH'],
      [{ source: { receiverAddress: '' } }, 'DEPOSIT_INCOMPLETE'],
      [{ expiresAt: undefined }, 'ORDER_NOT_PAYABLE'],
      [{ source: { receiverAddress: BAD_SOL } }, 'BLACKLIST_HIT'],
      [{ status: 'payment_payin_completed' }, 'ORDER_NOT_PAYABLE'],
      [{ source: { amountReceived: '5.05' } }, 'ORDER_NOT_PAYABLE'],
      [{ status: 'payment_expired' }, 'ORDER_NOT_PAYABLE'],
      [{ status: 'payment_bounced' }, 'ORDER_NOT_PAYABLE'],
    ];
    for (const [over, code] of cases) {
      const b = backend({ create: (c) => ({ status: 201, json: order(c.body, over) }) });
      const out = await call('bridge_create_order', await confirmed(b.fn), b.fn);
      expect([over, out.p.error?.code]).toEqual([over, code]);
      expect(out.p.deposit).toBeUndefined();
      expect(out.text).not.toContain(SOL_OFF_CURVE);
    }
  });

  it('Stellar source: the memo is part of the instruction, and required', async () => {
    const plan = { ...PLAN, sourceChain: 'stellar', sourceToken: 'USDC' };
    const b = backend();
    const { p } = await call('bridge_create_order', await confirmed(b.fn, plan), b.fn);
    expect(p.deposit).toMatchObject({ address: G_DEPOSIT, memo: '12345678', memoType: 'text' });
    expect(p.instructions.join(' ')).toMatch(/memo is required/);
    const none = backend({ create: (c) => ({ status: 201, json: order(c.body, { source: { receiverMemo: null } }) }) });
    expect((await call('bridge_create_order', await confirmed(none.fn, plan), none.fn)).p.error.code).toBe('DEPOSIT_INCOMPLETE');
  });

  it('Stellar source: the memo is checked raw and shown verbatim, or no instruction is shown', async () => {
    const plan = { ...PLAN, sourceChain: 'stellar', sourceToken: 'USDC' };
    const HEX = 'aB'.repeat(32);
    const cases: [unknown, unknown, string | null][] = [
      ['a'.repeat(28), undefined, 'text'],
      ['a'.repeat(28), 'text', 'text'],
      ['order 42', 'MEMO_TEXT', 'text'],
      ['\u00e9'.repeat(14), 'text', 'text'],
      ['0', 'id', 'id'],
      ['18446744073709551615', 'id', 'id'],
      [HEX, 'hash', 'hash'],
      [HEX, 'return', 'return'],
      ['a'.repeat(29), undefined, null],
      ['a'.repeat(200), undefined, null],
      ['\u00e9'.repeat(14) + 'a', 'text', null],
      [' 12345678', 'text', null],
      ['12345678\n', 'text', null],
      ['1234\u200b5678', 'text', null],
      ['1234\u00a05678', 'text', null],
      ['', 'text', null],
      [12345678, 'text', null],
      ['18446744073709551616', 'id', null],
      ['007', 'id', null],
      ['-1', 'id', null],
      ['1.0', 'id', null],
      [HEX, undefined, null],
      [HEX.slice(1), 'hash', null],
      ['0x' + HEX, 'hash', null],
      ['g' + HEX.slice(1), 'return', null],
      ['12345678', 'none', null],
      ['12345678', 'other', null],
    ];
    for (const [receiverMemo, receiverMemoType, type] of cases) {
      const b = backend({ create: (c) => ({ status: 201, json: order(c.body, { source: { receiverMemo, receiverMemoType } }) }) });
      const { p, text } = await call('bridge_create_order', await confirmed(b.fn, plan), b.fn);
      if (type) {
        expect(p.deposit).toMatchObject({ memo: receiverMemo, memoType: type });
        expect(p.instructions[0]).toContain(`deposit.memo as a memo of type ${type}`);
        continue;
      }
      expect([receiverMemo, p.error?.code]).toEqual([receiverMemo, 'DEPOSIT_INCOMPLETE']);
      expect(p.deposit).toBeUndefined();
      expect(text).not.toContain(G_DEPOSIT);
      expect(text).not.toContain('invoice.rozo.ai');
    }
  });

  it('other sources: no memo is fine, a long one is not cut, and EVM cannot carry one', () => {
    for (const family of ['evm', 'solana'] as const) expect(depositMemo(family, { receiverMemo: null })).toBeNull();
    expect(depositMemo('solana', { receiverMemo: 'm'.repeat(200) })).toEqual({ memo: 'm'.repeat(200), type: null });
    expect(depositMemo('evm', { receiverMemo: '1' })).toBe('unusable');
    // A memo type that is not a string is refused, not coerced into a valid one.
    expect(depositMemo('stellar', { receiverMemo: '1', receiverMemoType: ['id'] })).toBe('unusable');
    expect(depositMemo('stellar', { receiverMemo: '1', receiverMemoType: 7 })).toBe('unusable');
  });
});

describe('bridge_status', () => {
  const BODY = { appId: 'rozoAgent', orderId: 'mcp_b_' + 'a'.repeat(40), type: 'exactOut', source: { chainId: 900, tokenSymbol: 'USDT' }, destination: { chainId: 8453, receiverAddress: EVM, amount: '5' } };
  const read = (over: Record<string, unknown>) => call('bridge_status', { rozoPaymentId: ORDER_ID }, backend({ byId: () => ({ status: 200, json: order(BODY, over) }) }).fn);

  it('maps every state; money that arrived always says do not pay again', async () => {
    const paid = { source: { txHash: 'tx', amountReceived: '5.05' } };
    const short = { direction: 'underpay', expectedAmount: '5.05', receivedAmount: '3', remainingAmount: '2.05', excessAmount: '0', currency: 'USDT', canTopUp: false };
    const cases: [Record<string, unknown>, string, boolean][] = [
      [{}, 'awaiting_payment', true],
      [paid, 'processing', true],
      [{ status: 'payment_payin_completed' }, 'processing', true],
      [{ status: 'payment_bridging' }, 'processing', true],
      [{ status: 'payment_payout_started' }, 'processing', true],
      [{ status: 'payment_payout_review' }, 'needs_review', true],
      [{ amountMismatch: short }, 'needs_review', true],
      [{ status: 'payment_expired', amountMismatch: short }, 'needs_review', true],
      [{ status: 'payment_expired', paymentHold: { kind: 'late_payin' } }, 'needs_review', true],
      [{ status: 'payment_bounced' }, 'bounced', true],
      [{ status: 'payment_refunded' }, 'refunded', true],
      [{ status: 'payment_expired', ...paid }, 'processing', true],
      [{ earlierPayment: { detected: true, chainId: '56', chainName: 'BNB Chain' } }, 'processing', true],
      [{ status: 'payment_expired', earlierPayment: { detected: true, chainId: null, chainName: null, confirming: true } }, 'processing', true],
      [{ status: 'something_new' }, 'unknown', true],
      [{ status: 'payment_payout_completed' }, 'completed', false],
      [{ status: 'payment_expired' }, 'expired', true],
      [{ expiresAt: new Date(Date.now() - 1000).toISOString() }, 'expired', true],
    ];
    for (const [over, state, warn] of cases) {
      const { p } = await read(over);
      expect([over, p.state]).toEqual([over, state]);
      expect(/do not pay again/i.test(p.guidance)).toBe(warn);
    }
  });

  it('a bounced order uses the payment_status wording and shows the refund state', async () => {
    const { p } = await read({ status: 'payment_bounced', refundStatus: 'pending', errorMessage: 'internal text' });
    expect(p.guidance).toMatch(/could not be completed automatically\. Do NOT pay again and do not create a new order/);
    expect(p.refund).toEqual({ status: 'pending', txHash: null });
    expect(JSON.stringify(p)).not.toContain('internal text');
    expect(bridgeState({ status: 'payment_bounced' }, 0).guidance).toBe(p.guidance);
  });

  it('an underpaid order never asks for a top-up, also when the API allows one', async () => {
    for (const status of ['payment_unpaid', 'payment_expired']) {
      for (const canTopUp of [true, false]) {
        const { p } = await read({ status, amountMismatch: { direction: 'underpay', expectedAmount: '5.05', receivedAmount: '3', remainingAmount: '2.05', excessAmount: '0', currency: 'USDT', canTopUp } });
        expect(p.state).toBe('needs_review');
        expect(p.guidance).toMatch(/was short: 3 of 5\.05 USDT\. Do NOT send more.*Contact hi@rozo\.ai with the rozoPaymentId/);
        expect(p.guidance).not.toMatch(/sending|completes it|same address|missing/i);
        expect(JSON.stringify({ ...p, expiresAt: null })).not.toMatch(/canTopUp|2\.05/);
      }
    }
  });

  it('without a readable expiry the order is never shown as payable', async () => {
    for (const expiresAt of [undefined, null, '', 'soon']) {
      const { p } = await read({ expiresAt });
      expect(p.state).toBe('unknown');
      expect(p.guidance).toMatch(/expiry of this order could not be read, so do not pay it.*do NOT pay again.*Contact hi@rozo\.ai/);
      expect(p.guidance).not.toMatch(/bridge_create_order/);
      expect((await read({ expiresAt, status: 'payment_expired' })).p.state).toBe('expired');
      expect((await read({ expiresAt, status: 'payment_payin_completed' })).p.state).toBe('processing');
    }
  });

  // The API's answer for a started order: no pay-in recorded, and never an earlierPayment.
  const NO_PAYIN = { senderAddress: null, txHash: null, amountReceived: null, confirmedAt: null };
  const started = (over: Record<string, any> = {}) => ({ status: 'payment_started', refundStatus: 'none', ...over, source: { ...NO_PAYIN, ...(over.source ?? {}) } });
  const STARTED = 'A payment was started for this order. If you sent it, do NOT send again; check status again shortly. If you did not send anything, wait until this order expires before requesting a new quote.';

  it('payment_started without a recorded pay-in is neither payable nor received, in every tool', async () => {
    const hidden = (text: string) => {
      expect(text).not.toContain(SOL_OFF_CURVE);
      expect(text).not.toContain('invoice.rozo.ai');
      expect(text).not.toContain('5.05');
      expect(text).not.toMatch(/"amount": "|"memo"|deposit/);
    };
    const { p, text } = await read(started());
    expect(p).toMatchObject({ state: 'started_unconfirmed', guidance: STARTED, payin: { expected: null }, payout: { amount: null } });
    hidden(text.replace(/"expiresAt": "[^"]*"/, ''));
    for (const env of [ON, {}]) {
      const s = await call('payment_status', { rozoPaymentId: ORDER_ID }, backend({ byId: () => ({ status: 200, json: order(BODY, started()) }) }).fn, undefined, env);
      expect(s.p).toMatchObject({ state: 'started_unconfirmed', moneyDetected: false, guidance: `${STARTED}${CLAUSE}.`, payin: { expected: null } });
      hidden(s.text.replace(/"expiresAt": "[^"]*"/, ''));
    }
    let made: any = null;
    const b = backend({ create: (c) => ({ status: 201, json: (made = order(c.body)) }), byOrder: () => (made ? { status: 200, json: made } : NOT_FOUND) });
    const args = await confirmed(b.fn);
    expect((await call('bridge_create_order', args, b.fn)).isError).toBe(false);
    made = { ...made, status: 'payment_started', source: { ...made.source, ...NO_PAYIN } };
    const again = await call('bridge_create_order', args, b.fn);
    expect(again.p).toMatchObject({ error: { code: 'ORDER_NOT_PAYABLE' }, state: 'started_unconfirmed' });
    expect(again.p.error.message).toContain(STARTED);
    hidden(again.text);
    expect(b.creates()).toHaveLength(1);
  });

  it('a started order past its expiry is expired, with a way out for funds that were sent', async () => {
    const past = new Date(Date.now() - 1000).toISOString();
    for (const over of [started({ expiresAt: past }), started({ status: 'payment_expired', expiresAt: past })]) {
      const { p } = await read(over);
      expect(p.state).toBe('expired');
      expect(p.guidance).toMatch(/request a new quote\. If you did send funds, contact support with the order id \(rozoPaymentId\) at hi@rozo\.ai and do NOT pay again/);
    }
  });

  it('a received amount that is not a number needs review and is never "processing"', async () => {
    for (const amountReceived of ['abc', 'NaN', '', ' ', '-1', '5,05', '0x10', '1e3', {}]) {
      for (const status of ['payment_unpaid', 'payment_started', 'payment_expired', 'payment_payin_completed']) {
        const { p } = await read({ status, source: { ...NO_PAYIN, amountReceived, txHash: 'tx' } });
        expect([amountReceived, status, p.state]).toEqual([amountReceived, status, 'needs_review']);
        expect(p.guidance).toMatch(/could not be read\. Do not pay this order, do NOT pay again and do not create a new order\. Contact hi@rozo\.ai/);
      }
    }
    for (const amountReceived of ['5.05', '5.050000', 5.05]) expect((await read({ source: { ...NO_PAYIN, amountReceived } })).p.state).toBe('processing');
    for (const amountReceived of ['0', '0.000000', 0]) expect((await read({ source: { ...NO_PAYIN, amountReceived } })).p.state).toBe('awaiting_payment');
    const s = await call('payment_status', { rozoPaymentId: ORDER_ID }, backend({ byId: () => ({ status: 200, json: order(BODY, { source: { amountReceived: 'abc' } }) }) }).fn);
    expect(s.p).toMatchObject({ state: 'needs_review', moneyDetected: true });
  });

  it('payment_started counts as paid with a recorded pay-in', async () => {
    const status = 'payment_started';
    const past = new Date(Date.now() - 1000).toISOString();
    const cases: [Record<string, unknown>, string][] = [
      [{ status, expiresAt: past }, 'expired'],
      [{ status, expiresAt: undefined }, 'unknown'],
      [{ status, source: { txHash: 'tx' } }, 'processing'],
      [{ status, expiresAt: past, source: { amountReceived: '5.05' } }, 'processing'],
      [{ status, source: { confirmedAt: past } }, 'processing'],
      // Defensive only: the API does not send earlierPayment on a started order.
      [{ status, earlierPayment: { detected: true, chainId: '56', chainName: 'BNB Chain' } }, 'processing'],
    ];
    for (const [over, state] of cases) expect([over, (await read(over)).p.state]).toEqual([over, state]);
  });

  it('an awaited order read by id only: first that this answer is no reason to pay', async () => {
    const { p } = await read({});
    expect(p.guidance).toMatch(/^Do not pay on the basis of this answer: .*If bridge_create_order answered PRICE_CHANGED or ORDER_MISMATCH for this order, it cannot be paid through this server; do not pay it\./);
  });

  it('a refunded order asks to wait for the refund before a replacement', async () => {
    expect((await read({ status: 'payment_refunded', refundStatus: 'sent' })).p.guidance).toMatch(/do not create a replacement order until the refund has arrived/);
  });

  it('keeps the strict bridge rules when the appId or orderId is missing', async () => {
    const short = { direction: 'underpay', expectedAmount: '5.05', receivedAmount: '3', remainingAmount: '2.05', excessAmount: '0', currency: 'USDT', canTopUp: true };
    for (const over of [{ appId: undefined }, { appId: null }, { appId: '' }, { appId: 1 }, { orderId: undefined }, { orderId: null }, { orderId: '' }, { orderId: 1 }, { appId: undefined, orderId: 'scan_1' }]) {
      const { p, text } = await read({ ...over, amountMismatch: short });
      expect(p.state).toBe('needs_review');
      expect(p.guidance).toMatch(/was short: 3 of 5\.05 USDT\. Do NOT send more/);
      expect(text).not.toContain(EVM);
      expect(text).not.toContain(SOL_OFF_CURVE);
    }
  });

  it('gives one fixed answer, and nothing of the order, for an order that is positively another one', async () => {
    const short = { direction: 'underpay', expectedAmount: '5.05', receivedAmount: '3', remainingAmount: '2.05', excessAmount: '0', currency: 'USDT', canTopUp: true };
    const others = [{ appId: 'merchant_x', orderId: null }, { appId: 'merchant_x', orderId: 'scan_1' }, { orderId: 'scan_1' }, { orderId: 'x_mcp_b_1' }];
    const details = [{}, { amountMismatch: short }, { status: 'payment_started' }, { status: 'payment_expired' }, { status: 'payment_refunded', refundTxHash: 'refundhash' }, { status: 'payment_payout_completed', source: { txHash: 'payinhash', amountReceived: '5.05' } }];
    for (const other of others) for (const detail of details) {
      const out = await read({ ...detail, ...other });
      expect(out.isError).toBe(true);
      expect(out.p).toEqual({ error: { code: 'NOT_A_BRIDGE_ORDER', message: 'This is not a bridge order created here. Use payment_status.' } });
    }
  });

  it('by quoteId: finds the order of an unclear create, or says there is none', async () => {
    const b = backend();
    const args = await confirmed(b.fn);
    expect((await call('bridge_status', { quoteId: args.quoteId }, b.fn)).p.error.code).toBe('NO_ORDER');
    await call('bridge_create_order', args, b.fn);
    expect((await call('bridge_status', { quoteId: args.quoteId }, b.fn)).p).toMatchObject({ rozoPaymentId: ORDER_ID, state: 'awaiting_payment' });
  });

  it('by quoteId without an order: retry only while the quote is valid, then a new quote', async () => {
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ['Date'] });
    try {
      const b = backend();
      const { quoteId } = await confirmed(b.fn);
      const read = async () => (await call('bridge_status', { quoteId }, b.fn)).p.error;
      vi.setSystemTime(start + 5 * 60_000 - 1);
      expect(await read()).toMatchObject({ code: 'NO_ORDER', message: expect.stringMatching(/safe to call it again with the SAME quoteId/) });
      vi.setSystemTime(start + 5 * 60_000);
      const late = await read();
      expect(late.code).toBe('NO_ORDER');
      expect(late.message).toMatch(/has expired.*check once more\. If a payment for this request was already sent, do not pay again and contact hi@rozo\.ai/);
      expect(late.message).not.toMatch(/SAME quoteId|call it again/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bad input and failed reads', async () => {
    const code = async (args: unknown, r: Reply = NOT_FOUND) => (await call('bridge_status', args, backend({ byId: () => r }).fn)).p.error.code;
    expect(await code({})).toBe('INVALID_INPUT');
    expect(await code({ rozoPaymentId: ORDER_ID, quoteId: 'x' })).toBe('INVALID_INPUT');
    expect(await code({ rozoPaymentId: '../x' })).toBe('BAD_ROZO_PAYMENT_ID');
    expect(await code({ quoteId: 'x' })).toBe('BAD_QUOTE_ID');
    expect(await code({ rozoPaymentId: ORDER_ID })).toBe('ORDER_NOT_FOUND');
    expect(await code({ rozoPaymentId: ORDER_ID }, { status: 429 })).toBe('RATE_LIMITED');
    expect(await code({ rozoPaymentId: ORDER_ID }, { status: 500 })).toBe('STATUS_UNAVAILABLE');
    expect(await code({ rozoPaymentId: ORDER_ID }, 'throw')).toBe('STATUS_UNAVAILABLE');
  });
});

describe('payment_status on a bridge order', () => {
  const BODY = { appId: 'rozoAgent', orderId: 'mcp_b_' + 'a'.repeat(40), type: 'exactOut', source: { chainId: 900, tokenSymbol: 'USDT' }, destination: { chainId: 8453, receiverAddress: EVM, amount: '5' } };
  const short = { direction: 'underpay', expectedAmount: '5.05', receivedAmount: '3', remainingAmount: '2.05', excessAmount: '0', currency: 'USDT', canTopUp: true };
  const both = async (over: Record<string, unknown>, env: Env) => {
    // The backend double throws on any other call, so no invoice status is read.
    const b = backend({ byId: () => ({ status: 200, json: order(BODY, over) }) });
    const status = await call('payment_status', { rozoPaymentId: ORDER_ID }, b.fn, undefined, env);
    expect(b.calls).toHaveLength(1);
    return { status, bridge: await call('bridge_status', { rozoPaymentId: ORDER_ID }, b.fn) };
  };

  it('underpaid with canTopUp: never a top-up, with the flag on or off', async () => {
    for (const env of [ON, {}]) {
      for (const status of ['payment_unpaid', 'payment_started', 'payment_expired']) {
        const { status: out } = await both({ status, amountMismatch: short }, env);
        expect(out.p).toMatchObject({ status, state: 'needs_review', moneyDetected: true, coinbaseSettled: null });
        expect(out.p.guidance).toMatch(/was short: 3 of 5\.05 USDT\. Do NOT send more, do NOT pay again.*Contact hi@rozo\.ai with the rozoPaymentId/);
        expect(JSON.stringify({ ...out.p, expiresAt: null })).not.toMatch(/canTopUp|unsettledPayin|2\.05|completes it|same address/);
        expect(out.text).not.toContain(SOL_OFF_CURVE);
      }
    }
  });

  it('has the state and advice of bridge_status in every state', async () => {
    const paid = { source: { txHash: 'tx', amountReceived: '5.05' } };
    const cases: [Record<string, unknown>, boolean][] = [
      [{}, false],
      [{ expiresAt: undefined }, false],
      [{ expiresAt: new Date(Date.now() - 1000).toISOString() }, false],
      [{ status: 'payment_expired' }, false],
      [{ status: 'payment_started' }, false],
      [{ status: 'payment_started', ...paid }, true],
      [paid, true],
      [{ status: 'payment_payin_completed' }, true],
      [{ status: 'payment_payout_review' }, true],
      [{ status: 'payment_payout_completed' }, true],
      [{ status: 'payment_bounced' }, true],
      [{ status: 'payment_refunded' }, true],
      [{ status: 'payment_expired', paymentHold: { kind: 'late_payin' } }, true],
      [{ earlierPayment: { detected: true, chainId: '56', chainName: 'BNB Chain' }, amountMismatch: short }, true],
    ];
    for (const [over, money] of cases) {
      const { status, bridge } = await both(over, {});
      expect([over, status.p.state, status.p.moneyDetected]).toEqual([over, bridge.p.state, money]);
      // bridge_status adds what it cannot check and its own create tool while payment is awaited.
      const settling = ['completed', 'processing'].includes(bridge.p.state) ? ' if this does not resolve.' : '.';
      if (bridge.p.state === 'awaiting_payment') expect(bridge.p.guidance).toContain(status.p.guidance);
      else expect(status.p.guidance).toBe(bridge.p.guidance + CLAUSE + settling);
    }
  });

  it('names no bridge tool, because the tools may be hidden', async () => {
    const past = new Date(Date.now() - 1000).toISOString();
    for (const over of [{}, { status: 'payment_expired' }, { expiresAt: past }, { expiresAt: undefined }, { status: 'payment_started' }, { status: 'something_new' }]) {
      const { status } = await both(over, {});
      expect(status.text).not.toMatch(/bridge_/);
    }
    expect((await both({ status: 'payment_expired' }, {})).status.p.guidance).toMatch(/If nothing was sent, request a new quote\./);
  });

  const readShort = async (over: Record<string, unknown>) => {
    const b = backend({ byId: () => ({ status: 200, json: order(BODY, { amountMismatch: short, ...over }) }) });
    const router = (async (url: string, init?: RequestInit) =>
      url.includes('/invoice-status') ? new Response(JSON.stringify({ coinbase: { settled: false, status: 'ACTIVE' } }), { status: 200 }) : b.fn(url, init)) as unknown as typeof fetch;
    return (await call('payment_status', { rozoPaymentId: ORDER_ID }, router)).text;
  };
  const NO_TOP_UP = `The amount received was short: 3 of 5.05 USDT. Do NOT send more, do NOT pay again and do not create a new order. Contact hi@rozo.ai with the rozoPaymentId.${CLAUSE}.`;
  const TOP_UP = /exactly the missing amount|"canTopUp": true|completes it/;

  it('a checkout order keeps its top-up', async () => {
    for (const over of [{ appId: 'merchant_openrouter', orderId: 'pl_1' }, { appId: 'merchant_openrouter', orderId: undefined }, { appId: 'merchant_openrouter', orderId: 'x_mcp_b_1' }]) {
      const plain = await readShort(over);
      expect(JSON.parse(plain)).toMatchObject({ coinbaseSettled: false, coinbaseStatus: 'ACTIVE', unsettledPayin: { canTopUp: true } });
      expect(plain).toContain('sending exactly the missing amount');
      expect(plain).not.toContain('"state"');
    }
  });

  it('a settled invoice: nothing more to send, in the text and in canTopUp', async () => {
    const b = backend({ byId: () => ({ status: 200, json: order(BODY, { appId: 'merchant_openrouter', orderId: 'pl_1', amountMismatch: short }) }) });
    const router = (async (url: string, init?: RequestInit) =>
      url.includes('/invoice-status') ? new Response(JSON.stringify({ coinbase: { settled: true, status: 'COMPLETED' } }), { status: 200 }) : b.fn(url, init)) as unknown as typeof fetch;
    const { p } = await call('payment_status', { rozoPaymentId: ORDER_ID }, router);
    expect(p).toMatchObject({ coinbaseSettled: true, unsettledPayin: { kind: 'underpaid', canTopUp: false } });
    expect(p.guidance).toMatch(/Nothing more to send/);
  });

  it('one mark of a bridge order is enough: the bridge rules, never a top-up', async () => {
    const id = BODY.orderId;
    for (const over of [{ appId: undefined }, { appId: null }, { appId: '' }, { appId: 'merchant_x' }, { orderId: undefined }, { orderId: null }, { orderId: 1 }, { orderId: 'scan_1' }, { appId: undefined, orderId: id }]) {
      const text = await readShort(over);
      expect([over, JSON.parse(text)]).toEqual([over, expect.objectContaining({ state: 'needs_review', guidance: NO_TOP_UP })]);
      expect(text).not.toMatch(TOP_UP);
    }
  });

  it('not a checkout order: never a top-up', async () => {
    for (const orderId of [undefined, null, '', 1, 'order-1']) {
      for (const appId of [undefined, null, '', ' ', '\t\n', 1, ['rozoAgent'], 'merchant_x']) {
        const text = await readShort({ appId, orderId });
        expect([appId, orderId, JSON.parse(text)]).toEqual([appId, orderId, expect.objectContaining({ guidance: NO_TOP_UP, unsettledPayin: expect.objectContaining({ kind: 'underpaid', canTopUp: false }) })]);
        expect(text).not.toMatch(TOP_UP);
      }
    }
  });
});

describe('received amounts: one strict reader', () => {
  const FUTURE = () => new Date(Date.now() + 3_600_000).toISOString();
  const PAST = () => new Date(Date.now() - 1000).toISOString();
  const REVIEW = 'The amount received for this order could not be read. Do not pay this order, do NOT pay again and do not create a new order. Contact hi@rozo.ai with the rozoPaymentId.';
  const NONE: unknown[] = [undefined, null, 0, '0', '0.00'];
  const SOME: unknown[] = ['1.5', `0.${'0'.repeat(400)}1`, '9'.repeat(400)];
  const BAD: unknown[] = ['', ' ', [0], ['1'], {}, true, NaN, -1, '1e3', 'abc'];
  // JSON has no NaN: over HTTP it is null, so it is checked on the functions only.
  const sent = (v: unknown) => !Number.isNaN(v);
  // [name, order fields, state without money, state with money]
  const CONTEXTS: [string, () => Record<string, any>, string, string][] = [
    ['fresh', () => ({ status: 'payment_unpaid', expiresAt: FUTURE() }), 'awaiting_payment', 'processing'],
    ['started', () => ({ status: 'payment_started', expiresAt: FUTURE() }), 'started_unconfirmed', 'processing'],
    ['expired', () => ({ status: 'payment_expired', expiresAt: PAST() }), 'expired', 'processing'],
    ['earlierPayment', () => ({ status: 'payment_unpaid', expiresAt: FUTURE(), earlierPayment: { detected: true, chainId: '56', chainName: 'BNB Chain' } }), 'processing', 'processing'],
  ];
  const each = async (check: (v: unknown, c: (typeof CONTEXTS)[number], want: 'none' | 'some' | 'bad') => Promise<void>) => {
    for (const c of CONTEXTS) for (const [want, values] of [['none', NONE], ['some', SOME], ['bad', BAD]] as const) for (const v of values) await check(v, c, want);
  };
  const stateOf = (c: (typeof CONTEXTS)[number], want: 'none' | 'some' | 'bad') => (want === 'bad' ? 'needs_review' : want === 'some' ? c[3] : c[2]);
  const BODY = { appId: 'rozoAgent', orderId: 'mcp_b_' + 'a'.repeat(40), type: 'exactOut', source: { chainId: 900, tokenSymbol: 'USDT' }, destination: { chainId: 8453, receiverAddress: EVM, amount: '5' } };
  /** Any order by id, and an invoice that is not settled. */
  const serving = (o: any) => {
    const b = backend({ byId: () => ({ status: 200, json: o }) });
    return (async (url: string, init?: RequestInit) =>
      url.includes('/invoice-status') ? new Response(JSON.stringify({ coinbase: { settled: false, status: 'ACTIVE' } }), { status: 200 }) : b.fn(url, init)) as unknown as typeof fetch;
  };

  it('readAmount', () => {
    for (const v of [undefined, null]) expect(readAmount(v)).toBe('absent');
    for (const v of [0, '0', '0.00', '000']) expect(readAmount(v)).toBe('zero');
    for (const v of [...SOME, 1.5, Number.MIN_VALUE]) expect([v, readAmount(v)]).toEqual([v, 'positive']);
    for (const v of [...BAD, Infinity, '1\n', '.5', '1.', '+1', '0x1', '1,5', false]) expect([v, readAmount(v)]).toEqual([v, 'unreadable']);
  });

  it('bridge order: bridgeState, bridge_status and payment_status', async () => {
    await each(async (v, c, want) => {
      const [name, fields] = c;
      const state = stateOf(c, want);
      const direct = bridgeState({ ...fields(), source: { amountReceived: v } }, Date.now());
      expect([name, v, direct.state]).toEqual([name, v, state]);
      if (want === 'bad') expect(direct.guidance).toBe(REVIEW);
      if (!sent(v)) return;
      const fn = serving(order(BODY, { ...fields(), source: { amountReceived: v } }));
      const status = await call('bridge_status', { rozoPaymentId: ORDER_ID }, fn);
      const general = await call('payment_status', { rozoPaymentId: ORDER_ID }, fn, undefined, {});
      expect([name, v, status.p.state, general.p.state]).toEqual([name, v, state, state]);
      expect(general.p.moneyDetected).toBe(want !== 'none' || name === 'earlierPayment');
      if (want === 'bad') expect([status.p.guidance, general.p.guidance]).toEqual([REVIEW, `${REVIEW}${CLAUSE}.`]);
    });
  });

  it('bridge order: the replay of bridge_create_order shows instructions only when nothing arrived', async () => {
    let made: any = null;
    const b = backend({ create: (c) => ({ status: 201, json: (made = order(c.body)) }), byOrder: () => (made ? { status: 200, json: made } : NOT_FOUND) });
    const args = await confirmed(b.fn);
    await call('bridge_create_order', args, b.fn);
    const unpaid = made;
    await each(async (v, c, want) => {
      if (!sent(v)) return;
      made = { ...unpaid, ...c[1](), source: { ...unpaid.source, amountReceived: v } };
      const out = await call('bridge_create_order', args, b.fn);
      const state = stateOf(c, want);
      expect([c[0], v, out.p.state, out.isError]).toEqual([c[0], v, state, state !== 'awaiting_payment']);
      if (state === 'awaiting_payment') return expect(out.p.deposit.address).toBe(SOL_OFF_CURVE);
      expect(out.p.error.code).toBe('ORDER_NOT_PAYABLE');
      expect(out.text).not.toContain(SOL_OFF_CURVE);
      if (want === 'bad') expect(out.p.error.message).toContain(REVIEW);
      // An order that lost its origin gives no instruction either.
      for (const lost of [{ appId: undefined }, { orderId: null }]) {
        made = { ...made, ...lost };
        const unclear = await call('bridge_create_order', args, b.fn);
        expect(unclear.isError).toBe(true);
        expect(unclear.text).not.toContain(SOL_OFF_CURVE);
      }
    });
    expect(b.creates()).toHaveLength(1);
  });

  it('bridge_status applies the same rules when the order lost its appId or orderId', async () => {
    for (const lost of [{ appId: undefined }, { orderId: null }]) {
      await each(async (v, c, want) => {
        if (!sent(v)) return;
        const { p } = await call('bridge_status', { rozoPaymentId: ORDER_ID }, serving(order(BODY, { ...lost, ...c[1](), source: { amountReceived: v } })));
        expect([c[0], v, p.state]).toEqual([c[0], v, stateOf(c, want)]);
      });
    }
  });

  it('a hostile object is unreadable and never throws', async () => {
    const hostile = { toString: 1, valueOf: 1 };
    for (const over of [{ source: { amountReceived: hostile } }, { source: { btc: { receivedSat: hostile, payinState: 'underpaid' } } }, { amountMismatch: { direction: 'underpay', receivedAmount: hostile } }]) {
      const fn = serving(order(BODY, over));
      for (const [tool, guidance] of [['bridge_status', REVIEW], ['payment_status', `${REVIEW}${CLAUSE}.`]] as const) expect((await call(tool, { rozoPaymentId: ORDER_ID }, fn)).p).toMatchObject({ state: 'needs_review', guidance });
    }
    const closed = serving(order(BODY, { status: 'payment_refunded', source: { amountReceived: hostile, chainId: hostile } }));
    expect((await call('payment_status', { rozoPaymentId: ORDER_ID }, closed)).p).toMatchObject({ state: 'refunded', moneyDetected: true });
  });

  it('final states win', () => {
    for (const [status, state] of [['payment_payout_completed', 'completed'], ['payment_completed', 'completed'], ['payment_bounced', 'bounced'], ['payment_refunded', 'refunded']]) {
      for (const v of BAD) expect(bridgeState({ status, source: { amountReceived: v } }, 0).state).toBe(state);
    }
  });

  it('the other received amounts are read the same way', () => {
    const at = (over: Record<string, unknown>) => bridgeState({ status: 'payment_unpaid', expiresAt: FUTURE(), ...over }, Date.now());
    for (const v of [undefined, null, ...BAD]) {
      for (const direction of ['underpay', 'overpay', 'other']) expect(at({ amountMismatch: { direction, expectedAmount: '5.05', receivedAmount: v, canTopUp: true } })).toEqual({ state: 'needs_review', guidance: REVIEW });
    }
    for (const v of BAD) {
      expect(at({ source: { btc: { receivedSat: v } } }).guidance).toBe(REVIEW);
      expect(at({ source: { zec: { receivedZat: v } } }).guidance).toBe(REVIEW);
    }
    // Also without a payinState.
    for (const source of [{ btc: { receivedSat: '1' } }, { zec: { receivedZat: 1 } }]) expect(at({ source }).state).toBe('processing');
    // Neither is an expiry read loosely.
    expect(at({ expiresAt: [FUTURE()] }).state).toBe('unknown');
  });
});
