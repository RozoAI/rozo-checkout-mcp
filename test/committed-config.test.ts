import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-ignore: @types/node is not installed (Workers types only); vitest runs these tests in Node.
import { readFileSync } from 'node:fs';
import worker, { type Env } from '../src/index';
import { INTENTS_BASE } from '../src/api';
import { GIFT_ORIGIN } from '../src/gift';
import { fromMicros, toMicros } from '../src/bridge';

/* What the public server does with the [vars] committed in wrangler.toml. The other tests set their own flags. */

const read = (path: string): string => readFileSync(path, 'utf8');

/** Every line of [vars]. A line that is not `NAME = "value"` fails the test instead of being skipped. */
function committedVars(): Record<string, string> {
  const section = read('wrangler.toml').split(/^\[vars\]$/m)[1]!.split(/^\[/m)[0]!;
  const lines = section.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  return Object.fromEntries(lines.map((l) => {
    const m = /^(\w+) = "([^"]*)"(?: #.*)?$/.exec(l);
    if (!m) throw new Error(`unreadable [vars] line: ${l}`);
    return [m[1]!, m[2]!];
  }));
}
const COMMITTED: Env = committedVars();

/** SHA-256 of the inputSchema (as in GET /version) of the 14 tools that were public in 0.7.0, recorded on b6bf998. */
const SCHEMAS_0_7_0: Record<string, string> = {
  supported_coins: '7a014b717a77aac971ea0ab5c0ff47bb13e6cae7ef9442d9dedb15ce36381b15',
  quote_invoice: '55146a293a5382669e65ada6d3761ce5e29b485975f6e1016890a0af4a6689b1',
  create_deposit_order: 'bd45f9024a55aa34d5a6e7b5f45ef990c62e81635e0ce07ad4c2bf9ae644b314',
  payment_status: '1784f28ae95546d84d1c8f4c35a2429409535c8d39d4662b2961a55827def678',
  payment_options: 'c7c8a219d6385b76ff85d4a9311f7a98158432c440b929dd8a25d32daa240eee',
  list_crypto_merchants: '1fde6e065ba568637c338b396550ecd277328ab83ab7661d870beff118e24c00',
  find_crypto_merchant: 'ba36a4a6f5a027e214ba827d945e39b48e3630603dedeb6af8bed8ec9d5aa125',
  upi_create_checkout: 'e2f28658c6f848c9bcdfe70d5ee00098bf3aaf0e8ad49031e50012023c072cf6',
  funding_capabilities: '7a014b717a77aac971ea0ab5c0ff47bb13e6cae7ef9442d9dedb15ce36381b15',
  stellar_wallet_quote: '3d34d4a6863ad943928d7f7fd82cbdb34a24084957c8c73f2dcdf5bb226c79a8',
  stellar_wallet_create_order: '4396e79fcc7f4de334060792c2a226668a54185c1b2070a3f57baf1feb4f9299',
  stellar_wallet_order_status: 'e92cf2f9d230f14bc2fa76213937fc3e8a86dec315c62c3cdeb0e9cffbc18e11',
  stellar_wallet_get_signing_request: '3befc6483901a28bbec48fa9fe30a2bdb15239730de040a073d09960da62dec3',
  stellar_wallet_submit_signed: 'ce0e030ec7f763797afd6ab775e8433af956b3e2debb006f6f732668e1f9ae33',
};
const BRIDGE_TOOLS = ['bridge_supported', 'bridge_quote', 'bridge_create_order', 'bridge_status'];
/** The same digests of the bridge tools, public since 0.8.0, recorded on d21b8d9. */
const SCHEMAS_0_8_0: Record<string, string> = {
  bridge_supported: '7a014b717a77aac971ea0ab5c0ff47bb13e6cae7ef9442d9dedb15ce36381b15',
  bridge_quote: '5f4ea30063b229a43d7526365fbdc6514d5e40acbd1693a72aba25f1f1012222',
  bridge_create_order: '12d3736e972be688b404dadb0e163efb9c4c05c99c647ddfd4173246b6c9747e',
  bridge_status: '85123cf94758a64180f9f433f4782a1a59f746e7d62789313838aaed6cd7cc8a',
};
const CATALOG_TOOLS = ['gift_catalog_search', 'gift_product_detail'];
const ORDER_TOOLS = ['gift_quote', 'gift_create_order', 'gift_order_status', 'gift_list_orders'];

const TOKEN = `gb_live_${'a'.repeat(43)}`;
/** What a user needs to connect. */
const SETUP = ['https://rozo.ai/connect-agent', 'X-Rozo-Gift-Buyer-Token', 'must support custom request headers', 'into the chat'];

/** Through the public route, so that nothing between the route and the tools is skipped. */
async function rpc(env: Env, method: string, params: unknown, headers: Record<string, string> = {}) {
  const res = await worker.fetch(
    new Request('https://mcp.rozo.ai/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    env,
  );
  return ((await res.json()) as any).result;
}
const listed = async (env: Env): Promise<any[]> => (await rpc(env, 'tools/list', {})).tools;
const instructionsOf = async (env: Env): Promise<string> =>
  (await rpc(env, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })).instructions;
const version = async (env: Env) => (await (await worker.fetch(new Request('https://mcp.rozo.ai/version'), env)).json()) as any;

afterEach(() => vi.unstubAllGlobals());

describe('the committed configuration', () => {
  it('sets the bridge flag with its limit and the gift catalog flag, and nothing else', () => {
    expect(COMMITTED).toEqual({ EXPOSE_BRIDGE_TOOLS: 'true', BRIDGE_MAX_ORDER_USD: '10000', EXPOSE_GIFT_TOOLS: 'true' });
  });

  it('shows the 18 tools of 0.8.0 with unchanged input schemas, plus the two gift catalog tools', async () => {
    const schemas = { ...SCHEMAS_0_7_0, ...SCHEMAS_0_8_0 };
    const before = Object.keys(schemas);
    expect(before).toHaveLength(18);
    const names = (await listed(COMMITTED)).map((t) => t.name);
    expect(names).toHaveLength(before.length + CATALOG_TOOLS.length); // 18 + 2
    expect([...names].sort()).toEqual([...before, ...CATALOG_TOOLS].sort());

    const v = await version(COMMITTED);
    expect(v.tools.map((t: any) => t.name)).toEqual(names);
    expect(v.flags).toEqual({ bridge: true, gift_catalog: true, gift_orders: false, x402: false, agent_checkout: false });
    const old = v.tools.filter((t: any) => !CATALOG_TOOLS.includes(t.name));
    expect(Object.fromEntries(old.map((t: any) => [t.name, t.inputSchemaSha256]))).toEqual(schemas);
  });

  it('turning the gift catalog, or the bridge, on changes no other tool in any field', async () => {
    const { EXPOSE_GIFT_TOOLS: _on, ...before } = COMMITTED;
    const without = (tools: any[], names: string[]) => tools.filter((t) => !names.includes(t.name));
    expect(without(await listed(COMMITTED), CATALOG_TOOLS)).toEqual(await listed(before));
    expect(without(await listed(before), BRIDGE_TOOLS)).toEqual(await listed({}));
  });

  it('the gift order tools stay unregistered: a call finds no tool and nothing is sent', async () => {
    const calls = vi.fn();
    vi.stubGlobal('fetch', calls);
    for (const name of ORDER_TOOLS) {
      const out = await rpc(COMMITTED, 'tools/call', { name, arguments: {} }, { 'x-rozo-gift-buyer-token': TOKEN });
      expect([name, out.isError, out.content[0].text]).toEqual([name, true, expect.stringMatching(/not found/)]);
    }
    expect(calls).not.toHaveBeenCalled();
  });

  it('gift catalog: without a token the answer is how to set one up; a token goes only to the Router', async () => {
    const seen: [string, string | null][] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization');
      seen.push([`${init?.method} ${url}`, auth]);
      return auth ? new Response(JSON.stringify({ items: [], total: 0, next_cursor: null })) : new Response(JSON.stringify({ error: 'UNAUTHENTICATED' }), { status: 401 });
    });
    for (const [name, args] of [['gift_catalog_search', { query: 'netflix' }], ['gift_product_detail', { product_id: 'netflix-usa' }]] as const) {
      const out = await rpc(COMMITTED, 'tools/call', { name, arguments: args });
      expect(out.structuredContent.error.code).toBe('GIFT_CREDENTIAL_REQUIRED');
      for (const part of SETUP) expect(out.content[0].text).toContain(part);
    }
    const ok = await rpc(COMMITTED, 'tools/call', { name: 'gift_catalog_search', arguments: { query: 'netflix' } }, { 'X-Rozo-Gift-Buyer-Token': TOKEN });
    expect(ok.isError).toBeUndefined();
    expect(JSON.stringify(ok)).not.toContain(TOKEN);
    const search = `GET ${GIFT_ORIGIN}/v1/catalog?query=netflix`;
    expect(seen).toEqual([[search, null], [`GET ${GIFT_ORIGIN}/v1/catalog/netflix-usa`, null], [search, `Bearer ${TOKEN}`]]);
  });

  it('without the variables (rollback) the bridge and the catalog are gone: 14 tools, flags false, a call finds no tool', async () => {
    const v = await version({});
    expect(v.tools).toHaveLength(14);
    expect([v.flags.bridge, v.flags.gift_catalog]).toEqual([false, false]);
    for (const name of [...BRIDGE_TOOLS, ...CATALOG_TOOLS]) {
      const out = await rpc({}, 'tools/call', { name, arguments: {} });
      expect([name, out.isError, out.content[0].text]).toEqual([name, true, expect.stringMatching(/not found/)]);
    }
  });

  it('bridge_quote: 10000 to send, fee included, is accepted; one micro more is refused', async () => {
    const FEE = 1_000_000n;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      expect(url).toBe(`${INTENTS_BASE}/payments?dryrun=true`);
      const b = JSON.parse(String(init!.body));
      const source = { ...b.source, amount: fromMicros(toMicros(b.destination.amount)! + FEE), fee: fromMicros(FEE) };
      return new Response(JSON.stringify({ id: null, status: 'dryrun', appId: b.appId, type: b.type, destination: b.destination, source }));
    });
    const quote = async (amount: string) => {
      const args = { sourceChain: 'stellar', sourceToken: 'USDC', destinationChain: 'base', destinationAddress: '0x' + 'ab'.repeat(20), amount };
      return JSON.parse((await rpc(COMMITTED, 'tools/call', { name: 'bridge_quote', arguments: args })).content[0].text);
    };
    expect((await quote('9999')).send.amount).toBe('10000');
    for (const amount of ['9999.000001', '10000']) expect([amount, (await quote(amount)).error?.code]).toEqual([amount, 'ABOVE_ORDER_LIMIT']);
    expect((await quote('10000.01')).error.code).toBe('BAD_AMOUNT');
  });
});

describe('public wording', () => {
  it('the terms of the bridge are in the instructions and in the tool descriptions', async () => {
    const instructions = await instructionsOf(COMMITTED);
    const tools = await listed(COMMITTED);
    const of = (name: string): string => tools.find((t) => t.name === name).description;
    for (const text of [instructions, of('bridge_supported'), of('bridge_quote')]) expect(text).toContain('Base USDC to Stellar USDC; Stellar USDC to Base USDC');
    for (const text of [instructions, of('bridge_supported'), of('bridge_quote'), of('bridge_create_order')]) {
      expect(text).toContain('10000 USDC per order, counted on the amount the user pays, fee included');
    }
    for (const text of [instructions, of('bridge_quote'), of('bridge_create_order')]) expect(text).toContain('character by character');
    for (const text of [instructions, of('bridge_create_order'), of('bridge_status')]) expect(text).toContain('refunds are handled manually by support (hi@rozo.ai)');
    // The number is the configured one, not a second copy.
    expect(await instructionsOf({ ...COMMITTED, BRIDGE_MAX_ORDER_USD: '25' })).toContain('Limit: 25 USDC per order');
  });

  it('gift cards: how to connect is in the instructions, README.md and llms.txt; buying is not offered', async () => {
    const instructions = await instructionsOf(COMMITTED);
    for (const part of SETUP) expect(instructions).toContain(part);
    expect(instructions).toContain('Buying is not available through this connector');
    expect(instructions).not.toMatch(new RegExp(ORDER_TOOLS.join('|')));
    for (const file of ['README.md', 'public/llms.txt']) {
      for (const part of [...SETUP.slice(0, 2), 'uying is not available through this server yet']) expect([file, read(file).includes(part)]).toEqual([file, true]);
    }
  });

  it('server.json has the released version and a description the registry accepts (100 characters)', () => {
    const s = JSON.parse(read('server.json'));
    expect(s.version).toBe(JSON.parse(read('package.json')).version);
    expect(s.description.length).toBeLessThanOrEqual(100);
  });
});
