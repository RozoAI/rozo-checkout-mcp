import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleMcp, type Env } from '../src/index';
import { isStellarAccount } from '../src/address';
import { BRIDGE_CHAINS } from '../src/bridge';
import { sha256Hex } from '../src/sha256';

/* EXPOSE_GIFT_STELLAR off: every tool, the server instructions and every answer about Stellar are the ones of 0.10.0.
 * The snapshots were recorded on 2939e86, before the flag existed. All ids and addresses are made up. */

const NOW = Date.parse('2026-12-08T10:05:00.000Z');
beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
afterEach(() => void vi.useRealTimers());

/** The [vars] of wrangler.toml (committed-config.test.ts checks that they are these). */
const PUBLIC: Env = { EXPOSE_BRIDGE_TOOLS: 'true', BRIDGE_MAX_ORDER_USD: '10000', EXPOSE_GIFT_TOOLS: 'true', EXPOSE_GIFT_ORDER_TOOLS: 'true' };
const { EXPOSE_GIFT_ORDER_TOOLS: _orders, ...CATALOG_ONLY } = PUBLIC;
const OFF = [undefined, '', '0', 'false', 'yes', 'on', '2'];

const TOKEN = 'gb_live_' + 'T'.repeat(43); // synthetic
const ID = '6aca3fb4-a42b-44f8-8e81-87b457b73035';
/** A valid G address of 32 equal bytes. */
const HUB = (() => {
  const bytes = [6 << 3, ...Array<number>(32).fill(7)];
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  const bits = [...bytes, crc & 0xff, crc >> 8].map((b) => b.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{5}/g)!.map((x) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(x, 2)]).join('');
})();
const usdc = (amount: string) => ({ amount, currency: 'USDC' });
const PAYMENT = { rozoPaymentId: ID, chainId: '1500', tokenSymbol: 'USDC', tokenAddress: BRIDGE_CHAINS.stellar.usdc, amount: '30.5', receiverAddress: HUB, memo: '00123456', stellarWallet: true };
const ORDER = {
  order_id: ID, product_id: 'netflix-usa', brand: 'Netflix', country: 'US', package_id: 'netflix-usa<&>30', face: { amount: '30', currency: 'USD' }, total: usdc('30.5'), service_fee: { ...usdc('0'), bps: 0 },
  payment_status: 'awaiting_funds', payout: { status: 'none' }, supplier_settlement: { status: 'none' }, fulfillment_status: 'pending', next_action: { type: 'pay', payment: PAYMENT, pay_by: '2026-12-08T10:50:00.000Z' },
  created_at: '2026-12-08T10:01:00.000Z', updated_at: '2026-12-08T10:01:00.000Z',
};
const QUOTE = {
  quote_id: ID, status: 'payable', product_id: 'netflix-usa', package_id: 'netflix-usa<&>30', face: { amount: '30', currency: 'USD' }, supplier: usdc('30.5'), service_fee: { ...usdc('0'), bps: 0 }, total: usdc('30.5'),
  source: { chainId: '1500', tokenSymbol: 'USDC', stellarWallet: true }, expires_at: '2026-12-08T10:20:00.000Z',
};
const DETAIL = {
  product_id: 'netflix-usa', brand: 'Netflix', category: 'gift_card', country: 'US', face_currency: 'USD', inventory_status: 'available', observed_at: null, purchase_status: 'buyable',
  packages: [{ package_id: 'netflix-usa<&>30', face_amount: '30' }],
  purchase_schema: {
    type: 'object',
    properties: {
      product_id: { const: 'netflix-usa' }, package_id: { type: 'string', enum: ['netflix-usa<&>30'] },
      source: { type: 'object', properties: { chainId: { type: 'string', enum: ['8453', '1500'] } }, 'x-allowed-pairs': [{ chainId: '8453', tokenSymbol: 'USDC' }, { chainId: '1500', tokenSymbol: 'USDC' }, { chainId: '1500', tokenSymbol: 'XLM' }] },
    },
  },
};

async function rpc(env: Env, method: string, params: unknown, reply: { status: number; json: unknown } = { status: 500, json: {} }) {
  const calls: string[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method} ${url} ${init?.body ?? ''}`);
    return new Response(JSON.stringify(reply.json), { status: reply.status });
  }) as unknown as typeof fetch;
  const res = await handleMcp(new Request('https://mcp.rozo.ai/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-rozo-gift-buyer-token': TOKEN },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), fn, env);
  return { result: ((await res.json()) as any).result, calls };
}
const digest = (v: unknown) => sha256Hex(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 16);

/** Every call whose answer could mention Stellar. */
const CONFIRMED = { product_id: 'netflix-usa', total: '30.5', chainId: '1500', tokenSymbol: 'USDC' };
const PACKAGE = { product_id: 'netflix-usa', package_id: 'netflix-usa<&>30' };
const CALLS: [string, string, unknown, { status: number; json: unknown }][] = [
  ['quote USDC', 'gift_quote', { ...PACKAGE, chainId: '1500', tokenSymbol: 'USDC' }, { status: 200, json: QUOTE }],
  ['quote XLM', 'gift_quote', { ...PACKAGE, chainId: 1500, tokenSymbol: 'XLM' }, { status: 200, json: QUOTE }],
  ['quote on Base answered for Stellar', 'gift_quote', { ...PACKAGE, chainId: '8453', tokenSymbol: 'USDC' }, { status: 200, json: QUOTE }],
  ['quote on Base answered with the mode', 'gift_quote', { ...PACKAGE, chainId: '8453', tokenSymbol: 'USDC' }, { status: 200, json: { ...QUOTE, source: { chainId: '8453', tokenSymbol: 'USDC', stellarWallet: true } } }],
  ['quote refused with sources', 'gift_quote', { ...PACKAGE, chainId: '8453', tokenSymbol: 'USDC' }, { status: 422, json: { error: 'UNSUPPORTED_SOURCE', allowed: { 1500: ['USDC'], 8453: ['USDC'] } } }],
  ['create', 'gift_create_order', { quote_id: ID, ...CONFIRMED, idempotency_key: ID }, { status: 201, json: ORDER }],
  ['create on Base answered for Stellar', 'gift_create_order', { quote_id: ID, ...CONFIRMED, chainId: '8453', idempotency_key: ID }, { status: 201, json: ORDER }],
  ['status', 'gift_order_status', { order_id: ID, ...CONFIRMED }, { status: 200, json: ORDER }],
  ['status without confirmation', 'gift_order_status', { order_id: ID }, { status: 200, json: ORDER }],
  ['list', 'gift_list_orders', {}, { status: 200, json: { orders: [ORDER] } }],
  ['detail', 'gift_product_detail', { product_id: 'netflix-usa' }, { status: 200, json: DETAIL }],
];
async function surface(env: Env) {
  const init = await rpc(env, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  const tools: any[] = (await rpc(env, 'tools/list', {})).result.tools;
  const answers: Record<string, string> = {};
  for (const [label, name, args, reply] of CALLS) answers[label] = digest(await rpc(env, 'tools/call', { name, arguments: args }, reply));
  return { instructions: digest(init.result.instructions), toolsList: digest(tools), tools: Object.fromEntries(tools.map((t) => [t.name, digest(t)])), answers };
}

describe('EXPOSE_GIFT_STELLAR off', () => {
  it('tools, schemas, descriptions, instructions and answers are the recorded ones', async () => {
    const s = await surface(PUBLIC);
    expect(Object.keys(s.tools)).toHaveLength(24);
    expect(s).toMatchInlineSnapshot(`
      {
        "answers": {
          "create": "7a86fe5099fa54e5",
          "create on Base answered for Stellar": "c44f0968b030ea22",
          "detail": "b9b48133ce86085a",
          "list": "08396392c809c6fe",
          "quote USDC": "7a86fe5099fa54e5",
          "quote XLM": "7a86fe5099fa54e5",
          "quote on Base answered for Stellar": "6c73037a5403df3c",
          "quote on Base answered with the mode": "7940215d0e9004b0",
          "quote refused with sources": "0f94987a33749eda",
          "status": "34a80088fd5f0c33",
          "status without confirmation": "34a80088fd5f0c33",
        },
        "instructions": "1f1055e493c96dcf",
        "tools": {
          "bridge_create_order": "b975412185ceca68",
          "bridge_quote": "456ee26e24c9ed5f",
          "bridge_status": "e2a64c098ca7bddb",
          "bridge_supported": "60cb18965e7e1e74",
          "create_deposit_order": "c970283350f8cdc5",
          "find_crypto_merchant": "ed3ed13b8a827191",
          "funding_capabilities": "a2d6f8210b3c18e3",
          "gift_catalog_search": "8a2cd8a822c87ae7",
          "gift_create_order": "62e29c3a15af5b8f",
          "gift_list_orders": "3eeee26424510211",
          "gift_order_status": "80acca02a1e177b6",
          "gift_product_detail": "f265a10a4e6d922f",
          "gift_quote": "f6f3b92497f158dc",
          "list_crypto_merchants": "d7e6e5ba257c9d65",
          "payment_options": "7b513988432e7b07",
          "payment_status": "b8aefa1b4a70fca0",
          "quote_invoice": "b06d1e7b65aa7cd3",
          "stellar_wallet_create_order": "3b11e124f3ad87d1",
          "stellar_wallet_get_signing_request": "23ecb16d87a9195c",
          "stellar_wallet_order_status": "c03ce88bd1dfe4d0",
          "stellar_wallet_quote": "15903fbc5611ad3c",
          "stellar_wallet_submit_signed": "51bcba0e08cda58b",
          "supported_coins": "416597ea99d40d97",
          "upi_create_checkout": "8720f06f6be915c3",
        },
        "toolsList": "ddcff74dd0551b09",
      }
    `);
  });

  it('only "1" and "true" turn it on', async () => {
    const want = await surface(PUBLIC);
    for (const v of OFF) expect(await surface({ ...PUBLIC, EXPOSE_GIFT_STELLAR: v } as Env), String(v)).toEqual(want);
  });

  it('has no effect without the order tools', async () => {
    expect(await surface({ ...CATALOG_ONLY, EXPOSE_GIFT_STELLAR: 'true' } as Env)).toEqual(await surface(CATALOG_ONLY));
  });

  it('Stellar is refused in words before any request, and an order on Stellar shows no instruction', async () => {
    expect(isStellarAccount(HUB)).toBe(true);
    for (const label of ['quote USDC', 'quote XLM', 'create']) {
      const [, name, args, reply] = CALLS.find((c) => c[0] === label)!;
      const { result, calls } = await rpc(PUBLIC, 'tools/call', { name, arguments: args }, reply);
      expect(result.structuredContent.error).toEqual({ code: 'BAD_VALUE', message: 'Paying gift cards on Stellar is not available through this connector yet; choose another supported coin or buy on the Rozo website. Nothing was sent.' });
      expect(calls).toEqual([]);
    }
    for (const label of ['create on Base answered for Stellar', 'status', 'status without confirmation', 'list']) {
      const [, name, args, reply] = CALLS.find((c) => c[0] === label)!;
      expect(JSON.stringify((await rpc(PUBLIC, 'tools/call', { name, arguments: args }, reply)).result), label).not.toMatch(/00123456|receiverAddress|pay exactly/);
    }
  });
});
