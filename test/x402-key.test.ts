import { describe, expect, it } from 'vitest';
import worker, { handleMcp, type Env } from '../src/index';
import { agentKeyFromRequest, ARGUMENTS_REFUSED, NETWORK_BASE, USDC_ASSET, X402_BASE } from '../src/x402';

// Synthetic keys in the issued shape: ak_ + 43 base64url characters.
const KEY = 'ak_' + 'testkey_-0123456789'.padEnd(43, 'A');
const KEY2 = 'ak_' + 'otherkey-9876543210'.padEnd(43, 'B');
const HEADER = 'x-rozo-x402-agent-key';
const IDEM = '11111111-2222-4333-8444-555555555555';
const ON: Env = { EXPOSE_X402_TOOLS: '1' };
const accept = { scheme: 'exact', network: NETWORK_BASE, amount: '10000', asset: USDC_ASSET[NETWORK_BASE], payTo: '0x' + '1'.repeat(40), maxTimeoutSeconds: 60 };
const SIGN = { accepts: [accept], budget: '1', idempotencyKey: IDEM };
const TOPUP = { amount: '20', token: 'USDC', chain: '8453' };
const DEPOSIT = { chainId: '8453', tokenSymbol: 'USDC', address: '0x' + '2'.repeat(40), amount: '20' };
const TOOLS: [string, Record<string, unknown>][] = [['x402_sign', SIGN], ['x402_topup', TOPUP]];

type Call = { url: string; headers: Record<string, string>; body: string };

function upstream(answer: (path: string) => { status?: number; json: unknown } = (p) =>
  ({ json: p === '/sign' ? { paymentSignature: 'SIGNED', paymentId: 'xp_1' } : { paymentId: 'pay_1', deposit: DEPOSIT, creditUsd: '19.80' } })) {
  const calls: Call[] = [];
  const fn = async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: init?.headers as Record<string, string>, body: String(init?.body ?? '') });
    const a = answer(url.slice(X402_BASE.length));
    return new Response(JSON.stringify(a.json), { status: a.status ?? 200 });
  };
  return { fn: fn as unknown as typeof fetch, calls };
}

const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' };

function request(method: string, params: unknown, headers: Record<string, string> = {}) {
  return new Request('https://mcp.rozo.ai/mcp', {
    method: 'POST',
    headers: { ...JSON_HEADERS, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

/** The raw HTTP body, so a key anywhere in the answer is seen. */
async function raw(name: string, args: unknown, fn: typeof fetch, headers: Record<string, string> = {}, env: Env = ON): Promise<string> {
  return (await handleMcp(request('tools/call', { name, arguments: args }, headers), fn, env)).text();
}
/** A call whose arguments are given as JSON text, sent with a valid key header. */
async function rawText(name: string, args: string, fn: typeof fetch): Promise<string> {
  const body = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"${name}","arguments":${args}}}`;
  return (await handleMcp(new Request('https://mcp.rozo.ai/mcp', { method: 'POST', headers: { ...JSON_HEADERS, [HEADER]: KEY2 }, body }), fn, ON)).text();
}
/** The refusal is the same text whatever was wrong. */
const refused = (body: string) => JSON.parse(body).result.isError === true
  && JSON.parse(body).result.content[0].text === JSON.stringify({ error: { code: 'X402_ARGUMENTS_REFUSED', message: ARGUMENTS_REFUSED } }, null, 2);
const code = (body: string) => JSON.parse(JSON.parse(body).result.content[0].text).error?.code;

describe('x402 agent key: header only', () => {
  const read = (headers: Record<string, string>) => agentKeyFromRequest(new Request('https://x/mcp', { headers }));

  it('reads the dedicated header (wins) or Bearer ak_; other bearers are not agent keys', () => {
    expect(read({ [HEADER]: KEY })).toEqual({ state: 'ok', value: KEY });
    expect(read({ [HEADER]: `Bearer ${KEY}` })).toEqual({ state: 'ok', value: KEY });
    expect(read({ authorization: `Bearer ${KEY}` })).toEqual({ state: 'ok', value: KEY });
    expect(read({ [HEADER]: KEY, authorization: `Bearer ${KEY2}` })).toEqual({ state: 'ok', value: KEY });
    expect(read({})).toEqual({ state: 'missing' });
    expect(read({ authorization: `Bearer gb_live_${'a'.repeat(43)}` })).toEqual({ state: 'missing' });
    expect(read({ authorization: `Bearer ac_live_${'a'.repeat(43)}` })).toEqual({ state: 'missing' });
    for (const bad of ['ak_short', `${KEY}A`, `${KEY}, ${KEY2}`, 'nope']) expect(read({ [HEADER]: bad })).toEqual({ state: 'malformed' });
    // A malformed or empty dedicated header never falls back to another key.
    for (const empty of ['', '   ', 'Bearer ']) expect(read({ [HEADER]: empty, authorization: `Bearer ${KEY2}` })).toEqual({ state: 'malformed' });
    expect(read({ [HEADER]: 'ak_short', authorization: `Bearer ${KEY2}` })).toEqual({ state: 'malformed' });
  });

  it.each(TOOLS)('%s calls Rozo with exactly the key of the header and never returns it', async (name, args) => {
    for (const [headers, key] of [
      [{ [HEADER]: KEY }, KEY],
      [{ authorization: `Bearer ${KEY}` }, KEY],
      [{ [HEADER]: KEY, authorization: `Bearer ${KEY2}` }, KEY],
    ] as [Record<string, string>, string][]) {
      const { fn, calls } = upstream();
      const body = await raw(name, args, fn, headers);
      expect(JSON.parse(body).result.isError).toBeFalsy();
      expect(calls.map((c) => c.headers.authorization)).toEqual([`Bearer ${key}`]);
      expect(calls[0]!.body).not.toContain('ak_');
      expect(body).not.toContain('ak_');
      expect(body).not.toContain(key.slice(-4));
    }
  });

  it.each(TOOLS)('%s without a usable header makes no call, creates no key and explains the header', async (name, args) => {
    const { fn, calls } = upstream();
    const missing = await raw(name, args, fn);
    expect(code(missing)).toBe('X402_NO_KEY');
    expect(missing).toContain('X-Rozo-X402-Agent-Key');
    const malformed = await raw(name, args, fn, { [HEADER]: `${KEY}x` });
    expect(code(malformed)).toBe('X402_KEY_MALFORMED');
    expect(malformed).not.toContain(KEY);
    expect(calls).toHaveLength(0);
  });

  it('no schema has a key field, and both schemas are closed', async () => {
    const out = JSON.parse(await (await handleMcp(request('tools/list', {}), upstream().fn, ON)).text());
    for (const [name] of TOOLS) {
      const t = out.result.tools.find((x: any) => x.name === name);
      expect(Object.keys(t.inputSchema.properties).filter((k) => /agent|credential|secret/i.test(k))).toEqual([]);
      expect(t.inputSchema.additionalProperties).toBe(false);
    }
  });

  it.each(TOOLS)('%s refuses a key in any argument, with or without a header, sends nothing and does not repeat it', async (name, args) => {
    const spaced = `ak_\u200b${KEY.slice(3)}`;
    const variants: Record<string, unknown>[] = [
      { ...args, agentKey: KEY }, { ...args, agentKey: spaced }, { ...args, agent_key: `Bearer ${KEY}` }, { ...args, [KEY]: 1 }, { ...args, note: { deep: [KEY] } },
      ...Object.keys(args).flatMap((k) => [{ ...args, [k]: KEY }, { ...args, [k]: [KEY] }, { ...args, [k]: { [KEY]: KEY } }]),
      ...(name === 'x402_sign'
        ? [{ ...args, resource: KEY }, { ...args, resource: { url: `https://api.example/?k=${KEY}` } }, { ...args, x402Version: KEY },
          { ...args, accepts: [{ ...accept, extra: { k: KEY } }] }, { ...args, accepts: [{ ...accept, [KEY]: 1 }] }, { ...args, accepts: [KEY] }]
        : []),
    ];
    for (const headers of [{}, { [HEADER]: KEY2 }] as Record<string, string>[]) {
      for (const v of variants) {
        const { fn, calls } = upstream();
        const body = await raw(name, v, fn, headers);
        const label = JSON.stringify(v);
        expect(JSON.parse(body).result.isError, label).toBe(true);
        expect(refused(body), label).toBe(true);
        expect(body, label).not.toContain(KEY.slice(3, 20));
        expect(calls, label).toHaveLength(0);
      }
    }
  });

  it.each(TOOLS)('%s refuses any argument it does not take, whatever its name or value, with one fixed text', async (name, args) => {
    const json = JSON.stringify(args).slice(0, -1);
    const names = ['agentKey', 'agent_key', 'note', '', ' budget', 'AMOUNT', '__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', KEY];
    const values = ['""', '"my-secret-value"', '1', 'null', '{}', '["my-secret-value"]', `"${KEY}"`, `{"agentKey":"${KEY}"}`];
    for (const n of names) for (const v of values) {
      const { fn, calls } = upstream();
      // As raw JSON text: an object literal would lose "__proto__" before the request is built.
      const body = await rawText(name, `${json},${JSON.stringify(n)}:${v}}`, fn);
      expect(refused(body), `${n}: ${v}`).toBe(true);
      expect(calls).toHaveLength(0);
    }
  });

  it.each(TOOLS)('%s gives the same refusal when other arguments are wrong as well, or arguments is not an object', async (name, args) => {
    const first = Object.keys(args)[0]!;
    for (const text of [
      JSON.stringify({ ...args, [first]: 5, agentKey: 'my-secret-value' }), JSON.stringify({ [first]: KEY, other: 1 }), `{"__proto__":1}`,
      JSON.stringify([KEY]), JSON.stringify(KEY), '"text"', '5', 'null',
    ]) {
      const { fn, calls } = upstream();
      expect(refused(await rawText(name, text, fn)), text).toBe(true);
      expect(calls).toHaveLength(0);
    }
  });

  it('x402_sign refuses a nested name the parser would drop, and still takes unknown fields of the challenge', async () => {
    const sign = (entry: string, resource = '{}') => `{"accepts":[${entry}],"budget":"1","idempotencyKey":"${IDEM}","resource":${resource}}`;
    const entry = JSON.stringify(accept).slice(0, -1);
    for (const text of [sign(`${entry},"__proto__":{"x":1}}`), sign(`${entry},"extra":{"__proto__":"y"}}`), sign(`${entry}}`, '{"__proto__":1}'), sign(`${entry},"__proto__":"${KEY}"}`)]) {
      const { fn, calls } = upstream();
      expect(refused(await rawText('x402_sign', text, fn)), text).toBe(true);
      expect(calls).toHaveLength(0);
    }
    const { fn, calls } = upstream();
    const open = sign(`${entry},"extra":{"name":"USD Coin","version":"2"},"constructor":"c","newField":[1]}`, '{"url":"https://api.example/x"}');
    expect(JSON.parse(await rawText('x402_sign', open, fn)).result.isError).toBeFalsy();
    expect(JSON.parse(calls[0]!.body).accepts).toEqual(JSON.parse(open).accepts);
  });

  it('in a batch only the offending call is refused', async () => {
    const one = (id: number, name: string, args: unknown) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    const req = new Request('https://mcp.rozo.ai/mcp', {
      method: 'POST', headers: { ...JSON_HEADERS, [HEADER]: KEY },
      body: JSON.stringify([one(1, 'x402_sign', { ...SIGN, agentKey: KEY2 }), one(2, 'x402_topup', TOPUP), one(3, 'supported_coins', {})]),
    });
    const { fn, calls } = upstream();
    const text = await (await handleMcp(req, fn, ON)).text();
    const byId = Object.fromEntries((JSON.parse(text) as any[]).map((m) => [m.id, Boolean(m.result.isError)]));
    expect(byId).toEqual({ 1: true, 2: false, 3: false });
    expect(calls.map((c) => c.url)).toEqual([`${X402_BASE}/topup`]);
    expect(text).not.toContain('ak_test');
    expect(text).not.toContain(KEY2);
  });

  it.each(TOOLS)('%s masks a key echoed by Rozo in any field, on success and on error', async (name, args) => {
    const pad = 'X'.repeat(50);
    for (const answer of [
      { json: { paymentSignature: `s ${KEY}`, paymentId: KEY, balanceUsd: `x${KEY}`, deposit: { ...DEPOSIT, address: `x${KEY}`, memo: KEY, amount: KEY }, creditUsd: KEY, expiresAt: KEY } },
      { json: { deposit: { ...DEPOSIT, tokenSymbol: KEY } } },
      { status: 400, json: { code: KEY, message: `bad ${KEY}` } },
      { status: 400, json: { code: `${pad}${KEY}`, message: `${'m'.repeat(290)}${KEY}` } },
      { status: 503, json: { code: KEY } },
    ]) {
      const body = await raw(name, args, upstream(() => answer).fn, { [HEADER]: KEY });
      expect(body).not.toContain(KEY.slice(0, 8));
    }
  });

  it('withholds a payment header value that carries a key in its base64 body', async () => {
    const poisoned = { x402Version: 2, resource: { note: `k ${KEY}` }, payload: { [KEY]: 1 } };
    const b64 = btoa(JSON.stringify(poisoned));
    const escaped = btoa(JSON.stringify(poisoned).replaceAll('ak_', '\\u0061k_'));
    for (const json of [{ paymentPayload: poisoned }, { paymentSignature: b64 }, { paymentSignature: b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') }, { signature: escaped }]) {
      const body = await raw('x402_sign', SIGN, upstream(() => ({ json })).fn, { [HEADER]: KEY });
      expect(code(body)).toBe('X402_BAD_SIGNATURE');
      expect(body).toContain(IDEM);
      for (const x of [KEY, b64.slice(0, 40), escaped.slice(0, 40)]) expect(body).not.toContain(x);
    }
    // A clean value passes through unchanged.
    const clean = { x402Version: 2, payload: { signature: '0x' + 'ab'.repeat(65) } };
    const body = await raw('x402_sign', SIGN, upstream(() => ({ json: { paymentPayload: clean } })).fn, { [HEADER]: KEY });
    expect(JSON.parse(JSON.parse(body).result.content[0].text).paymentSignature).toBe(btoa(JSON.stringify(clean)));
  });

  it('writes nothing to the console', async () => {
    const seen: unknown[] = [];
    const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
    const saved = methods.map((m) => console[m]);
    for (const m of methods) console[m] = (...a: unknown[]) => void seen.push(a);
    try {
      for (const [name, args] of TOOLS) {
        await raw(name, args, upstream().fn, { [HEADER]: KEY });
        await raw(name, { ...args, agentKey: KEY }, upstream().fn);
        await raw(name, args, upstream(() => ({ status: 500, json: { message: KEY } })).fn, { [HEADER]: KEY });
      }
    } finally {
      methods.forEach((m, i) => { console[m] = saved[i]!; });
    }
    expect(seen).toEqual([]);
  });
});

describe('EXPOSE_X402_TOOLS unset: the public path is unchanged', () => {
  const INIT = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } };

  it('an agent key header changes no answer, and the tools cannot be called', async () => {
    for (const env of [{}, { EXPOSE_X402_TOOLS: '0' }] as Env[]) {
      for (const [method, params] of [['initialize', INIT], ['tools/list', {}], ...TOOLS.map(([name, args]) => ['tools/call', { name, arguments: args }])] as [string, unknown][]) {
        const plain = upstream();
        const keyed = upstream();
        const a = await (await handleMcp(request(method, params), plain.fn, env)).text();
        const b = await (await handleMcp(request(method, params, { [HEADER]: KEY, authorization: `Bearer ${KEY}` }), keyed.fn, env)).text();
        expect(b).toBe(a);
        if (method !== 'tools/call') expect(a).not.toMatch(/x402/i);
        expect([...plain.calls, ...keyed.calls]).toHaveLength(0);
      }
    }
  });

  it('CORS names the header only while the tools are on', async () => {
    const allow = async (env: Env) => (await worker.fetch(new Request('https://mcp.rozo.ai/mcp', { method: 'OPTIONS' }), env)).headers.get('access-control-allow-headers');
    const base = 'content-type, accept, authorization, mcp-session-id, mcp-protocol-version, last-event-id, x-rozo-agent-checkout-credential, x-rozo-gift-buyer-token';
    expect(await allow({})).toBe(base);
    expect(await allow(ON)).toBe(`${base}, ${HEADER}`);
  });
});
