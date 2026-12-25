import { describe, expect, it } from 'vitest';
import { handleMcp, type Env } from '../src/index';
import { sha256Hex } from '../src/sha256';

/* The surface with every optional flag off, which is what a rollback of the bridge and the gift cards leaves (the public configuration is in
 * committed-config.test.ts). The snapshot was recorded on 86be4d6, before the bridge order cap and
 * route table existed. A deliberate change of a public tool updates it (npx vitest run -u); a change of a hidden tool
 * must not. */

const BRIDGE_ORDER = {
  id: '11111111-2222-4333-8444-555555555555', appId: 'rozoAgent', orderId: `mcp_b_${'a'.repeat(40)}`, type: 'exactOut',
  status: 'payment_unpaid', expiresAt: '2099-01-01T00:00:00.000Z',
  source: { chainId: '900', tokenSymbol: 'USDT', amount: '20000.05', fee: '0.05' },
  destination: { chainId: '137', tokenSymbol: 'USDC', amount: '20000', receiverAddress: '0x' + 'ab'.repeat(20) },
};

async function rpc(env: Env, method: string, params: unknown) {
  const calls: string[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    const found = url.includes(BRIDGE_ORDER.id);
    return new Response(JSON.stringify(found ? BRIDGE_ORDER : { error: { code: 'down' } }), { status: found ? 200 : 503 });
  }) as unknown as typeof fetch;
  const res = await handleMcp(
    new Request('https://mcp.rozo.ai/mcp?src=test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    fetchFn,
    env,
  );
  return { result: ((await res.json()) as any).result, calls };
}

const digest = (v: unknown) => sha256Hex(JSON.stringify(v)).slice(0, 16);

/** What a client sees without calling a tool, and the answer and upstream calls of some tools. */
async function surface(env: Env) {
  const init = await rpc(env, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  const list = await rpc(env, 'tools/list', {});
  const answers: Record<string, string> = {};
  for (const [name, args] of [
    ['supported_coins', {}],
    ['list_crypto_merchants', {}],
    ['funding_capabilities', {}],
    ['payment_status', { rozoPaymentId: BRIDGE_ORDER.id }],
    ['bridge_quote', {}],
    ['bridge_create_order', {}],
  ] as const) {
    answers[name] = digest(await rpc(env, 'tools/call', { name, arguments: args }));
  }
  return { initialize: digest(init), toolsList: digest(list), tools: Object.fromEntries((list.result.tools as any[]).map((t) => [t.name, digest(t)])), answers };
}

describe('public surface with EXPOSE_BRIDGE_TOOLS off', () => {
  it('is the recorded one', async () => {
    const s = await surface({});
    expect(Object.keys(s.tools)).toHaveLength(14);
    expect(s).toMatchInlineSnapshot(`
      {
        "answers": {
          "bridge_create_order": "55f982c1257540c5",
          "bridge_quote": "e8f4112e95de4f2e",
          "funding_capabilities": "cec73ea0ced4968f",
          "list_crypto_merchants": "de23fc6850c785a8",
          "payment_status": "76c4ddccc6cd1790",
          "supported_coins": "1e2a2f2b9d9fd114",
        },
        "initialize": "e05153e4fe16c266",
        "tools": {
          "create_deposit_order": "c970283350f8cdc5",
          "find_crypto_merchant": "ed3ed13b8a827191",
          "funding_capabilities": "a2d6f8210b3c18e3",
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
        "toolsList": "caed18ba63ea1b0b",
      }
    `);
  });

  it('does not depend on BRIDGE_MAX_ORDER_USD', async () => {
    const want = await surface({});
    for (const cap of ['1000', '', 'abc', '-1', '99999999']) {
      for (const flag of [{}, { EXPOSE_BRIDGE_TOOLS: '' }, { EXPOSE_BRIDGE_TOOLS: '0' }]) {
        expect(await surface({ ...flag, BRIDGE_MAX_ORDER_USD: cap } as Env)).toEqual(want);
      }
    }
  });
});
