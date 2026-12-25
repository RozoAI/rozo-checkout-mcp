import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-ignore: @types/node is not installed (Workers types only); vitest runs these tests in Node.
import { createHash } from 'node:crypto';
// @ts-ignore: see above.
import { readFileSync } from 'node:fs';
import worker, { type Env } from '../src/index';
import { TOOL_CAPABILITIES } from '../src/server';
import { canonicalJson } from '../src/surface';
import { VERSION } from '../src/version';
import pkg from '../package.json';

const FLAGS = ['EXPOSE_BRIDGE_TOOLS', 'EXPOSE_GIFT_TOOLS', 'EXPOSE_GIFT_ORDER_TOOLS', 'EXPOSE_GIFT_STELLAR', 'EXPOSE_X402_TOOLS', 'EXPOSE_AGENT_CHECKOUT_TOOLS'] as const;
const CLASSES = ['read', 'quote', 'create_order', 'payment_instructions'];

/** Every combination of the flags. */
const COMBINATIONS: Env[] = Array.from({ length: 2 ** FLAGS.length }, (_, n) => Object.fromEntries(FLAGS.filter((_f, i) => n & (1 << i)).map((f) => [f, 'true'])));

const get = (env: Env, init?: RequestInit) => worker.fetch(new Request('https://mcp.rozo.ai/version', init), env);

/** tools/list of the public route itself, so that nothing between the route and the tools is skipped. */
async function listed(env: Env): Promise<any[]> {
  const res = await worker.fetch(
    new Request('https://mcp.rozo.ai/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
    env,
  );
  return ((await res.json()) as any).result.tools;
}

afterEach(() => vi.unstubAllGlobals());

describe('GET /version', () => {
  it('gives the version of package.json, which CHANGELOG.md describes', () => {
    expect(VERSION).toBe(pkg.version);
    expect(readFileSync('CHANGELOG.md', 'utf8')).toMatch(new RegExp(`^## \\[${pkg.version.replaceAll('.', '\\.')}\\] - `, 'm'));
  });

  it('with every flag off: 14 tools, every switch false, never cached', async () => {
    const res = await get({});
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toBe('application/json');
    const body = (await res.json()) as any;
    expect(Object.keys(body)).toEqual(['name', 'version', 'tools', 'flags']);
    expect(body).toMatchObject({ name: 'rozo-checkout-mcp', version: pkg.version });
    expect(body.tools).toHaveLength(14);
    expect(body.flags).toEqual({ bridge: false, gift_catalog: false, gift_orders: false, gift_stellar: false, x402: false, agent_checkout: false });
  });

  it('under every flag combination: exactly the tools of tools/list, each with a class and the digest of its schema', async () => {
    const seen = new Set<string>();
    for (const env of COMBINATIONS) {
      const [body, tools] = [(await (await get(env)).json()) as any, await listed(env)];
      expect(body.tools.map((t: any) => t.name)).toEqual(tools.map((t) => t.name));
      for (const [i, t] of tools.entries()) {
        seen.add(t.name);
        const row = body.tools[i];
        expect(Object.keys(row)).toEqual(['name', 'capabilities', 'inputSchemaSha256']);
        expect(TOOL_CAPABILITIES, `${t.name} needs a row in TOOL_CAPABILITIES (src/server.ts)`).toHaveProperty(t.name);
        expect(row.capabilities).toEqual(TOOL_CAPABILITIES[t.name]);
        expect(row.capabilities.length).toBeGreaterThan(0);
        for (const c of row.capabilities) expect(CLASSES).toContain(c);
        // The classes agree with the hint that clients see.
        if (row.capabilities.includes('read')) expect([t.name, t.annotations.readOnlyHint]).toEqual([t.name, true]);
        if (row.capabilities.includes('create_order')) expect([t.name, t.annotations.readOnlyHint]).toEqual([t.name, false]);
        expect(row.inputSchemaSha256).toBe(createHash('sha256').update(canonicalJson(t.inputSchema)).digest('hex'));
      }
      const on = (f: (typeof FLAGS)[number]) => env[f] === 'true';
      expect(body.flags).toEqual({
        bridge: on('EXPOSE_BRIDGE_TOOLS'),
        gift_catalog: on('EXPOSE_GIFT_TOOLS'),
        // Has no effect without the catalog.
        gift_orders: on('EXPOSE_GIFT_TOOLS') && on('EXPOSE_GIFT_ORDER_TOOLS'),
        // Has no effect without the order tools.
        gift_stellar: on('EXPOSE_GIFT_TOOLS') && on('EXPOSE_GIFT_ORDER_TOOLS') && on('EXPOSE_GIFT_STELLAR'),
        x402: on('EXPOSE_X402_TOOLS'),
        agent_checkout: on('EXPOSE_AGENT_CHECKOUT_TOOLS'),
      });
    }
    // No row for a tool that does not exist.
    expect(Object.keys(TOOL_CAPABILITIES).sort()).toEqual([...seen].sort());
  });

  it('gives no value of a variable, repeats nothing of the request and calls nothing', async () => {
    const called = vi.fn();
    vi.stubGlobal('fetch', called);
    const env = { ...COMBINATIONS.at(-1), BRIDGE_MAX_ORDER_USD: '4321.5', ROZO_PROXY_SECRET: 'proxy-secret-value', OTHER: 'other-value' } as Env;
    const text = await (await get(env, { headers: { authorization: 'Bearer ak_visitor', 'x-rozo-gift-buyer-token': 'visitor-token' } })).text();
    for (const s of ['4321', 'proxy-secret-value', 'other-value', 'visitor', 'BRIDGE_MAX', 'EXPOSE_', 'http']) expect(text).not.toContain(s);
    expect(text).toBe(await (await get(COMBINATIONS.at(-1)!)).text());
    expect(called).not.toHaveBeenCalled();
  });

  it('any other method is still not found', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'HEAD']) expect((await get({}, { method })).status).toBe(404);
  });
});

describe('canonicalJson', () => {
  it('sorts keys at every depth, keeps arrays, has no whitespace', () => {
    expect(canonicalJson({ b: [{ d: 1, c: 'x y' }, 2], a: null, 10: true, 9: {} })).toBe('{"10":true,"9":{},"a":null,"b":[{"c":"x y","d":1},2]}');
    expect(canonicalJson({ a: 1, b: { c: 2, d: 3 } })).toBe(canonicalJson({ b: { d: 3, c: 2 }, a: 1 }));
    expect(canonicalJson(['b', 'a'])).not.toBe(canonicalJson(['a', 'b']));
  });
});
