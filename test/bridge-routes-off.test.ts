import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleMcp, type Env } from '../src/index';
import { INTENTS_BASE } from '../src/api';
import { BRIDGE_APP_ID, BRIDGE_CHAINS, HORIZON_BASE, fromMicros, toMicros } from '../src/bridge';
import { sha256Hex } from '../src/sha256';

/* BRIDGE_ROUTES not set: the bridge tools, the server instructions and every answer are the ones of 0.11.0.
 * The snapshots were recorded on 7ef22e7, before the variable existed: this file runs unchanged on that source.
 * All ids and addresses are made up. */

const NOW = Date.parse('2026-12-25T10:05:00.000Z');
let ids = 0;
beforeEach(() => {
  ids = 0;
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.spyOn(crypto, 'randomUUID').mockImplementation(() => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The [vars] of wrangler.toml (committed-config.test.ts checks that they are these). */
const PUBLIC: Env = { EXPOSE_BRIDGE_TOOLS: 'true', BRIDGE_MAX_ORDER_USD: '10000', EXPOSE_GIFT_TOOLS: 'true', EXPOSE_GIFT_ORDER_TOOLS: 'true', EXPOSE_GIFT_STELLAR: 'true' };

const ORDER_ID = '11111111-2222-4333-8444-555555555555';
const EVM = '0x' + 'ab'.repeat(20);
const EVM_DEPOSIT = '0x' + 'cd'.repeat(20);
const SOL = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi'; // 32 equal bytes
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
const RECIPIENT = { evm: EVM, solana: SOL, stellar: G };
type Key = keyof typeof BRIDGE_CHAINS;
const KEYS = Object.keys(BRIDGE_CHAINS) as Key[];

/** Intents and Horizon doubles with a 0.05 fee. A created order is found again; `twist` changes it. */
function backend(twist: (o: any) => void = () => {}, trustline: Record<string, unknown> = {}) {
  const calls: string[] = [];
  let made: any = null;
  const priced = (b: any) => ({
    id: null, status: 'dryrun', appId: b.appId, orderId: b.orderId, type: b.type,
    source: { ...b.source, amount: fromMicros(toMicros(b.destination.amount)! + 50_000n), fee: '0.05' },
    destination: b.destination, quote: { etaSeconds: { min: 30, max: 90 } },
  });
  const fn = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url} ${init?.body ?? ''}`);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const reply = (status: number, json: unknown) => new Response(JSON.stringify(json), { status });
    if (url.startsWith(HORIZON_BASE)) {
      return reply(200, { account_id: G, balances: [{ asset_code: 'USDC', asset_issuer: BRIDGE_CHAINS.stellar.usdc, is_authorized: true, limit: '900000.0000000', balance: '0.0000000', buying_liabilities: '0.0000000', ...trustline }] });
    }
    if (url === `${INTENTS_BASE}/payments/supported`) {
      return reply(200, { data: Object.values(BRIDGE_CHAINS).flatMap((c) => ['USDC', 'USDT'].map((tokenSymbol) => ({ chainId: c.id, tokenSymbol, providers: ['x'], destinationProviders: ['x'] }))) });
    }
    if (url.endsWith('/payments?dryrun=true')) return reply(200, priced(body));
    if (url === `${INTENTS_BASE}/payments` && method === 'POST') {
      const p = priced(body);
      const deposit = body.source.chainId === 1500 ? { receiverAddress: stellar(9), receiverMemo: '12345678' } : { receiverAddress: EVM_DEPOSIT, receiverMemo: null };
      made = { ...p, id: ORDER_ID, status: 'payment_unpaid', expiresAt: '2026-12-25T11:05:00.000Z', source: { ...p.source, ...deposit } };
      twist(made);
      return reply(201, made);
    }
    if (method === 'GET' && made) return reply(200, made);
    return reply(404, { error: { code: 'paymentNotFound' } });
  }) as unknown as typeof fetch;
  return { fn, calls, set: (o: any) => { made = o; } };
}

async function rpc(env: Env, method: string, params: unknown, fn: typeof fetch) {
  const res = await handleMcp(new Request('https://mcp.rozo.ai/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), fn, env);
  return ((await res.json()) as any).result;
}
const digest = (v: unknown) => sha256Hex(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 16);

const TO_STELLAR = { sourceChain: 'base', sourceToken: 'USDC', destinationChain: 'stellar', destinationAddress: G, amount: '5' };
const TO_BASE = { sourceChain: 'stellar', sourceToken: 'USDC', destinationChain: 'base', destinationAddress: EVM, amount: '5' };
const PLANS = { 'to stellar': TO_STELLAR, 'to base': TO_BASE };

async function surface(env: Env) {
  const answers: Record<string, unknown> = {};
  /** Every answer of a flow, with the requests it made upstream. */
  const flow = async (label: string, b: ReturnType<typeof backend>, steps: (tool: (name: string, args: unknown, over?: Env) => Promise<any>) => Promise<void>) => {
    const seen: unknown[] = [];
    await steps(async (name, args, over = {}) => {
      const result = await rpc({ ...env, ...over }, 'tools/call', { name, arguments: args }, b.fn);
      seen.push(result);
      return JSON.parse(result.content[0].text);
    });
    answers[label] = digest([seen, b.calls]);
  };

  await flow('supported', backend(), async (tool) => {
    await tool('bridge_supported', {});
    await tool('bridge_supported', {}, { BRIDGE_MAX_ORDER_USD: '' });
  });
  for (const [label, plan] of Object.entries(PLANS)) {
    await flow(`${label}: quote, create, replay, status, expiry`, backend(), async (tool) => {
      vi.setSystemTime(NOW);
      const q = await tool('bridge_quote', plan);
      const args = { ...plan, sendAmount: q.send.amount, quoteId: q.quoteId };
      await tool('bridge_status', { quoteId: q.quoteId });
      await tool('bridge_create_order', { ...args, amount: '6' });
      expect((await tool('bridge_create_order', args)).deposit.amount).toBe('5.05');
      await tool('bridge_create_order', args);
      await tool('bridge_status', { quoteId: q.quoteId });
      await tool('bridge_status', { rozoPaymentId: ORDER_ID });
      await tool('bridge_status', { rozoPaymentId: ORDER_ID }, { BRIDGE_MAX_ORDER_USD: '5' });
      vi.setSystemTime(NOW + 2 * 3_600_000);
      await tool('bridge_create_order', args);
      vi.setSystemTime(NOW);
    });
    await flow(`${label}: refused input and limits`, backend(), async (tool) => {
      for (const over of [{ amount: '0' }, { amount: '1.0000001' }, { amount: '10000' }, { amount: '10001' }, { destinationAddress: 'x' }, { destinationToken: 'USDT' }, { sourceToken: 'USDT' }]) {
        for (const name of ['bridge_quote', 'bridge_create_order']) await tool(name, { ...plan, sendAmount: '5.05', quoteId: 'x', ...over });
      }
    });
    await flow(`${label}: order that differs`, backend((o) => (o.source.tokenAddress = EVM)), async (tool) => {
      const q = await tool('bridge_quote', plan);
      await tool('bridge_create_order', { ...plan, sendAmount: q.send.amount, quoteId: q.quoteId });
      await tool('bridge_status', { rozoPaymentId: ORDER_ID });
    });
  }
  await flow('no trustline', backend(undefined, { is_authorized: false }), async (tool) => void (await tool('bridge_quote', TO_STELLAR)));
  // Every pair and token the tools can be asked for, but the two open ones.
  await flow('every other pair', backend(), async (tool) => {
    for (const sourceChain of KEYS) for (const destinationChain of KEYS) for (const sourceToken of ['USDC', 'USDT']) {
      const pair = `${sourceChain} ${sourceToken} ${destinationChain}`;
      if (pair === 'base USDC stellar' || pair === 'stellar USDC base') continue;
      for (const name of ['bridge_quote', 'bridge_create_order']) {
        const out = await tool(name, { sourceChain, sourceToken, destinationChain, destinationAddress: RECIPIENT[BRIDGE_CHAINS[destinationChain].family], amount: '5', sendAmount: '5.05', quoteId: 'x' });
        expect([pair, out.error.code]).toEqual([pair, expect.stringMatching(/^UNSUPPORTED_(ROUTE|SOURCE)$/)]);
      }
    }
  });
  const old = backend();
  await flow('unpaid order of another pair', old, async (tool) => {
    for (const [from, to] of [['polygon', 'stellar'], ['stellar', 'bnb']] as [Key, Key][]) {
      old.set({
        id: ORDER_ID, appId: BRIDGE_APP_ID, orderId: `mcp_b_${'a'.repeat(40)}`, type: 'exactOut', status: 'payment_unpaid', expiresAt: '2026-12-25T11:05:00.000Z',
        source: { chainId: BRIDGE_CHAINS[from].id, tokenSymbol: 'USDC', tokenAddress: BRIDGE_CHAINS[from].usdc, amount: '5', fee: '0', receiverAddress: 'x' },
        destination: { chainId: BRIDGE_CHAINS[to].id, tokenSymbol: 'USDC', tokenAddress: BRIDGE_CHAINS[to].usdc, amount: '5', receiverAddress: RECIPIENT[BRIDGE_CHAINS[to].family] },
      });
      expect((await tool('bridge_status', { rozoPaymentId: ORDER_ID })).guidance).toMatch(/^This order cannot be paid through this server/);
    }
  });

  const fn = backend().fn;
  const init = await rpc(env, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } }, fn);
  const tools: any[] = (await rpc(env, 'tools/list', {}, fn)).tools;
  return {
    instructions: digest(init.instructions),
    toolsList: digest(tools),
    bridgeTools: Object.fromEntries(tools.filter((t) => t.name.startsWith('bridge_')).map((t) => [t.name, digest(t)])),
    answers,
  };
}

describe('BRIDGE_ROUTES not set', () => {
  it('tools, schemas, descriptions, instructions and answers are the recorded ones', async () => {
    expect(await surface(PUBLIC)).toMatchInlineSnapshot(`
      {
        "answers": {
          "every other pair": "8a7b050a818b296e",
          "no trustline": "27190192d981c819",
          "supported": "30fa71e72608ad1d",
          "to base: order that differs": "dbebbf380d4d8c8a",
          "to base: quote, create, replay, status, expiry": "8e7bcca4e2b61a45",
          "to base: refused input and limits": "7973199716b3457a",
          "to stellar: order that differs": "0da6b84383e03bba",
          "to stellar: quote, create, replay, status, expiry": "be348f019063327f",
          "to stellar: refused input and limits": "9a6150f8f634fed1",
          "unpaid order of another pair": "f8d882bcad30fb31",
        },
        "bridgeTools": {
          "bridge_create_order": "b975412185ceca68",
          "bridge_quote": "456ee26e24c9ed5f",
          "bridge_status": "e2a64c098ca7bddb",
          "bridge_supported": "60cb18965e7e1e74",
        },
        "instructions": "dee2b2a8bb622ae5",
        "toolsList": "bad18bf5b5559273",
      }
    `);
  });

  it('blank, or exactly the two routes in any order, repeated or with unknown names: the same', async () => {
    const want = await surface(PUBLIC);
    for (const v of ['', ' ', 'base-stellar,stellar-base', ' stellar-base, BASE-STELLAR,base-stellar,', 'stellar-base,base-stellar,etherum-stellar']) {
      ids = 0;
      expect(await surface({ ...PUBLIC, BRIDGE_ROUTES: v } as Env), v).toEqual(want);
    }
  });
});
