import { describe, expect, it } from 'vitest';
import { handleMcp, type Env } from '../src/index';
import { MPP_BASE, INTENTS_BASE } from '../src/api';
import { CLIENT_LABEL } from '../src/version';
import { formatAtomicUsdc } from '../src/tools';
import { resetMerchantCache } from '../src/merchants';

const LINK = 'https://payments.coinbase.com/payment-links/pl_01TEST';
const ID = '11111111-2222-3333-4444-555555555555';
const DEPOSIT = 'So1anaDepositAddr1111111111111111111111111';

type Call = { url: string; method: string; body: any };

function mockFetch(overrides: { payment?: any; quote?: Record<string, unknown> } = {}) {
  const calls: Call[] = [];
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const fn = async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method: init?.method ?? 'GET', body });
    const reply = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json' } });
    if (url === `${MPP_BASE}/quote-invoice`) {
      return reply({
        linkId: 'pl_01TEST',
        merchant: 'OpenRouter',
        invoice: { amount: '5.00', fiat: 'USD' },
        // Shape of the live MPP Router quote: top-level pricing is fee-inclusive,
        // the nested quote.callerPays is the upstream face value.
        original: '5',
        serviceFee: '0.05',
        callerPays: '5.05',
        feeBps: 100,
        pricingVersion: 'checkout-web-fee-v3',
        quote: {
          callerPays: '5.000000',
          originalAtomicUsdc: '5000000',
          serviceFeeAtomicUsdc: '50000',
          callerPaysAtomicUsdc: '5050000',
          feeBps: 100,
        },
        coinbasePayment: { status: 'ACTIVE', usageCount: 0, maxUsage: 1, preApprovalExpiry: future },
        quoteReceipt: 'rcpt_abc',
        ...(overrides.quote ?? {}),
      });
    }
    if (url === `${MPP_BASE}/create-invoice`) return reply({ rozoPaymentId: ID, reused: false, paymentLink: 'https://x/pay' });
    if (url === `${INTENTS_BASE}/payments/${ID}`) {
      return reply(
        overrides.payment ?? {
          status: 'payment_unpaid',
          expiresAt: future,
          source: { chainId: '900', tokenSymbol: 'USDT', receiverAddress: DEPOSIT, amount: '5.12', amountReceived: null, txHash: null },
        },
      );
    }
    if (url.startsWith(`${MPP_BASE}/invoice-status`)) return reply({ coinbase: { settled: false, status: 'ACTIVE' } });
    return reply({ error: 'unexpected' }, 500);
  };
  return { fn: fn as unknown as typeof fetch, calls };
}

async function rpc(method: string, params: unknown, fetchFn: typeof fetch, src = 'test-chan', env: Env = {}) {
  const req = new Request(`https://mcp.rozo.ai/mcp?src=${src}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const res = await handleMcp(req, fetchFn, env);
  expect(res.status).toBe(200);
  return (await res.json()) as any;
}

describe('tools/list', () => {
  it('hides the two x402 tools by default (EXPOSE_X402_TOOLS unset)', async () => {
    const { fn } = mockFetch();
    const out = await rpc('tools/list', {}, fn);
    const names = (out.result.tools as any[]).map((t) => t.name).sort();
    expect(names).toEqual([
      'create_deposit_order',
      'find_crypto_merchant',
      'funding_capabilities',
      'list_crypto_merchants',
      'payment_options',
      'payment_status',
      'quote_invoice',
      'stellar_wallet_create_order',
      'stellar_wallet_get_signing_request',
      'stellar_wallet_order_status',
      'stellar_wallet_quote',
      'stellar_wallet_submit_signed',
      'supported_coins',
      'upi_create_checkout',
    ]);
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } }, fn);
    expect(init.result.instructions).not.toMatch(/x402/i);
    expect(init.result.instructions).toMatch(/Stellar wallet: funding_capabilities/);
  });

  it('x402 tools stay hidden for "0" / "false" and appear for "1" / "true"', async () => {
    const { fn } = mockFetch();
    for (const v of ['0', 'false', 'no']) {
      const out = await rpc('tools/list', {}, fn, 'test-chan', { EXPOSE_X402_TOOLS: v });
      expect((out.result.tools as any[]).some((t) => String(t.name).startsWith('x402_'))).toBe(false);
    }
    for (const v of ['1', 'true', ' TRUE ']) {
      const out = await rpc('tools/list', {}, fn, 'test-chan', { EXPOSE_X402_TOOLS: v });
      expect((out.result.tools as any[]).filter((t) => String(t.name).startsWith('x402_')).map((t) => t.name).sort()).toEqual(['x402_sign', 'x402_topup']);
    }
  });

  it('server instructions mention x402 only when the x402 tools are exposed', async () => {
    const { fn } = mockFetch();
    const init = (env: Env) => rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } }, fn, 'test-chan', env);
    for (const v of ['', '0', 'false']) {
      expect((await init({ EXPOSE_X402_TOOLS: v })).result.instructions).not.toMatch(/x402/i);
    }
    expect((await init({})).result.instructions).not.toMatch(/x402/i);
    const on = (await init({ EXPOSE_X402_TOOLS: '1' })).result.instructions;
    expect(on).toMatch(/x402_sign returns a PAYMENT-SIGNATURE/);
    expect(on).toMatch(/Stellar wallet: funding_capabilities/);
  });

  it('tools/call on a hidden x402 tool fails without any upstream call', async () => {
    const { fn, calls } = mockFetch();
    const out = await rpc('tools/call', { name: 'x402_sign', arguments: { accepts: {}, budget: '1', idempotencyKey: 'k' } }, fn);
    expect(out.error ?? out.result?.isError).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it('exposes the checkout tools and the two x402 tools with titles and JSON schemas', async () => {
    const { fn } = mockFetch();
    const out = await rpc('tools/list', {}, fn, 'test-chan', { EXPOSE_X402_TOOLS: '1' });
    const tools = out.result.tools as any[];
    expect(tools.map((t) => t.name).sort()).toEqual([
      'create_deposit_order',
      'find_crypto_merchant',
      'funding_capabilities',
      'list_crypto_merchants',
      'payment_options',
      'payment_status',
      'quote_invoice',
      'stellar_wallet_create_order',
      'stellar_wallet_get_signing_request',
      'stellar_wallet_order_status',
      'stellar_wallet_quote',
      'stellar_wallet_submit_signed',
      'supported_coins',
      'upi_create_checkout',
      'x402_sign',
      'x402_topup',
    ]);
    const writers = ['create_deposit_order', 'upi_create_checkout', 'x402_sign', 'x402_topup', 'stellar_wallet_create_order', 'stellar_wallet_get_signing_request', 'stellar_wallet_submit_signed'];
    for (const t of tools) {
      expect(t.title).toBeTruthy();
      expect(t.annotations.readOnlyHint).toBe(!writers.includes(t.name));
      expect(t.annotations.destructiveHint).toBe(false);
      expect(t.inputSchema.type).toBe('object');
    }
    const create = tools.find((t) => t.name === 'create_deposit_order');
    expect(create.inputSchema.required.sort()).toEqual(['chainId', 'tokenSymbol', 'url']);
    expect(create.inputSchema.properties.chainId.enum).toContain('lightning');
    expect(create.inputSchema.properties.chainId.enum).toContain('42161');
    expect(create.description).toMatch(/quoteExpiresAt/);
    // Founder 2026-11-24 (cap $3,500): the promise is up to 3,200 OpenRouter credits for ETH, BNB, SOL and POL.
    expect(create.description).toMatch(/up to 3,200 credits/);
    expect(create.description).not.toMatch(/10,000|12,000|1,100 credits/);
    expect(create.description).toMatch(/creates a one-time deposit order; you pay from your own wallet/i);
    const coins = tools.find((t) => t.name === 'supported_coins');
    expect(coins.description).toMatch(/^Answers which cryptocurrencies and chains can pay an OpenRouter credit top-up/);
    expect(tools.find((t) => t.name === 'quote_invoice').description).toMatch(/^Answers what a specific OpenRouter top-up or other AI service invoice charges/);
    // Directory policy: descriptions describe, they never steer tool choice.
    for (const t of tools) expect(t.description).not.toMatch(/\balways (use|call)\b|\buse this (tool )?for any\b|\binstead of (other|any|web)\b|\bprefer this\b/i);
    expect(tools.find((t) => t.name === 'quote_invoice').inputSchema.required).toEqual(['url']);
    // rozoPaymentId or url (TRON / TON orders have no rozoPaymentId): neither is required by the schema.
    expect(tools.find((t) => t.name === 'payment_status').inputSchema.required ?? []).toEqual([]);
    expect(Object.keys(tools.find((t) => t.name === 'payment_status').inputSchema.properties).sort()).toEqual(['rozoPaymentId', 'url']);
  });
});

describe('create_deposit_order', () => {
  it('sends the CLI body shape with attribution from ?src=', async () => {
    const { fn, calls } = mockFetch();
    const out = await rpc(
      'tools/call',
      { name: 'create_deposit_order', arguments: { url: `${LINK}?utm=zz`, chainId: '900', tokenSymbol: 'usdt' } },
      fn,
      'Registry',
    );
    const create = calls.find((c) => c.url === `${MPP_BASE}/create-invoice`)!;
    expect(create.method).toBe('POST');
    expect(create.body).toEqual({
      url: LINK,
      source: { chainId: '900', tokenSymbol: 'USDT' },
      quoteReceipt: 'rcpt_abc',
      client: CLIENT_LABEL,
      attribution: { client: CLIENT_LABEL, utm_source: 'registry' },
    });
    expect(out.result.isError).toBeFalsy();
    const payload = JSON.parse(out.result.content[0].text);
    expect(payload.rozoPaymentId).toBe(ID);
    expect(payload.deposit.payTo).toBe(DEPOSIT);
    expect(payload.deposit.amount).toBe('5.12');
    expect(payload.expiresAt).toBeTruthy();
    // Only GET to payment-api, never a write.
    for (const c of calls.filter((c) => c.url.startsWith(INTENTS_BASE))) expect(c.method).toBe('GET');
  });

  it('forwards an optional contact email (normalized) and never echoes it', async () => {
    const { fn, calls } = mockFetch();
    const out = await rpc(
      'tools/call',
      { name: 'create_deposit_order', arguments: { url: LINK, chainId: '900', tokenSymbol: 'USDT', email: ' Payer@Example.com ' } },
      fn,
    );
    const create = calls.find((c) => c.url === `${MPP_BASE}/create-invoice`)!;
    expect(create.body.email).toBe('payer@example.com');
    expect(out.result.isError).toBeFalsy();
    const text = out.result.content[0].text;
    expect(text).not.toContain('payer@example.com');
    const payload = JSON.parse(text);
    expect(payload.contactEmailProvided).toBe(true);
    expect(payload.support).toEqual({ email: 'hi@rozo.ai', x: 'https://x.com/ROZOai', discord: 'https://discord.gg/EfWejgTbuU' });
  });

  it('reports contactEmailProvided false when the order was reused', async () => {
    const { fn } = mockFetch();
    const reusedFn = (async (url: string, init?: RequestInit) =>
      url === `${MPP_BASE}/create-invoice`
        ? new Response(JSON.stringify({ rozoPaymentId: ID, reused: true, paymentLink: 'https://x/pay' }), { status: 200, headers: { 'content-type': 'application/json' } })
        : fn(url, init)) as unknown as typeof fetch;
    const out = await rpc(
      'tools/call',
      { name: 'create_deposit_order', arguments: { url: LINK, chainId: '900', tokenSymbol: 'USDT', email: 'payer@example.com' } },
      reusedFn,
    );
    expect(out.result.isError).toBeFalsy();
    const payload = JSON.parse(out.result.content[0].text);
    expect(payload.reused).toBe(true);
    expect(payload.contactEmailProvided).toBe(false);
  });

  it('omits email when absent and rejects an invalid one without any network call', async () => {
    const a = mockFetch();
    await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '900', tokenSymbol: 'USDT' } }, a.fn);
    const create = a.calls.find((c) => c.url === `${MPP_BASE}/create-invoice`)!;
    expect('email' in create.body).toBe(false);

    const b = mockFetch();
    const out = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '900', tokenSymbol: 'USDT', email: 'nope' } }, b.fn);
    expect(out.result.isError).toBe(true);
    expect(out.result.content[0].text).toContain('INVALID_EMAIL');
    expect(b.calls).toHaveLength(0);
  });

  it('refuses a blacklisted deposit address', async () => {
    const future = new Date(Date.now() + 3600e3).toISOString();
    const { fn } = mockFetch({
      payment: { status: 'payment_unpaid', expiresAt: future, source: { chainId: '1', tokenSymbol: 'USDC', receiverAddress: '0x5772fbe7a7817ef7f586215ca8b23b8dd22c8897', amount: '5' } },
    });
    const out = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '1', tokenSymbol: 'USDC' } }, fn);
    expect(out.result.isError).toBe(true);
    expect(out.result.content[0].text).toContain('BLACKLIST_HIT');
    expect(out.result.content[0].text).not.toContain('0x5772fbe7a7817ef7f586215ca8b23b8dd22c8897');
  });

  it('refuses an already funded order', async () => {
    const future = new Date(Date.now() + 3600e3).toISOString();
    const { fn } = mockFetch({
      payment: { status: 'payment_payin_completed', expiresAt: future, source: { chainId: '900', tokenSymbol: 'USDT', receiverAddress: DEPOSIT, amount: '5', txHash: '0xabc' } },
    });
    const out = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '900', tokenSymbol: 'USDT' } }, fn);
    expect(out.result.isError).toBe(true);
    expect(out.result.content[0].text).toContain('ORDER_ALREADY_FUNDED');
  });

  it('rejects unsupported coins and non-coinbase urls without any network call', async () => {
    const { fn, calls } = mockFetch();
    const a = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '8453', tokenSymbol: 'USDT' } }, fn);
    expect(a.result.content[0].text).toContain('UNSUPPORTED_SOURCE');
    const b = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: 'https://evil.example/payment-links/pl_1', chainId: '900', tokenSymbol: 'USDT' } }, fn);
    expect(b.result.content[0].text).toContain('BAD_LINK');
    // On-chain BTC (chain 9000, web only for now) is refused before any network call.
    const c = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '9000', tokenSymbol: 'BTC' } }, fn);
    expect(c.error ?? c.result?.isError).toBeTruthy();
    expect(calls).toHaveLength(0);
  });
});

describe('supported_coins and payment_status', () => {
  it('supported_coins returns the static list', async () => {
    const { fn, calls } = mockFetch();
    const out = await rpc('tools/call', { name: 'supported_coins', arguments: {} }, fn);
    const payload = JSON.parse(out.result.content[0].text);
    expect(payload.supportedSources.find((s: any) => s.chainId === 'lightning').tokens).toEqual(['BTC']);
    expect(calls).toHaveLength(0);
  });
  it('payment_status validates the id and reads both views', async () => {
    const { fn, calls } = mockFetch();
    const bad = await rpc('tools/call', { name: 'payment_status', arguments: { rozoPaymentId: '../x' } }, fn);
    expect(bad.result.isError).toBe(true);
    const out = await rpc('tools/call', { name: 'payment_status', arguments: { rozoPaymentId: ID } }, fn);
    const payload = JSON.parse(out.result.content[0].text);
    expect(payload.status).toBe('payment_unpaid');
    expect(payload.moneyDetected).toBe(false);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });
});

describe('money that did not settle the order (2026-12-16)', () => {
  const PAST = new Date(Date.now() - 3600_000).toISOString();
  const btc = { chainId: '9000', tokenSymbol: 'BTC', receiverAddress: 'bc1qdeposit', amount: '0.00035501', amountReceived: null, txHash: null };
  const under = { direction: 'underpay', expectedAmount: '0.00035501', receivedAmount: '0.00032875', remainingAmount: '0.00002626', currency: 'BTC', canTopUp: false };
  const status = async (payment: any) =>
    JSON.parse((await rpc('tools/call', { name: 'payment_status', arguments: { rozoPaymentId: ID } }, mockFetch({ payment }).fn)).result.content[0].text);

  it('an expired underpaid BTC order is money received, never "expired unfunded"', async () => {
    const p = await status({ status: 'payment_expired', expiresAt: PAST, source: btc, amountMismatch: under });
    expect(p).toMatchObject({ moneyDetected: true, unsettledPayin: { kind: 'underpaid', remaining: '0.00002626', canTopUp: false } });
    expect(p.guidance).toMatch(/received 0\.00032875 of 0\.00035501 BTC, 0\.00002626 BTC missing.*within 24 hours.*Do NOT pay again and do not create a new order/s);
    expect(p.guidance).not.toMatch(/unfunded|create a fresh/i);
  });
  it('an open stablecoin order says the difference completes it', async () => {
    const p = await status({ appId: 'merchant_x', orderId: 'order-1', status: 'payment_unpaid', expiresAt: PAST, source: { chainId: '8453', tokenSymbol: 'USDC' }, amountMismatch: { ...under, currency: 'USDC', canTopUp: true } });
    expect(p.guidance).toMatch(/exactly the missing amount to the same address, network and token/);
  });
  it('an order of another app without an orderId keeps the top-up text', async () => {
    const p = await status({ appId: 'merchant_openrouter', orderId: null, status: 'payment_unpaid', expiresAt: PAST, source: { chainId: '8453', tokenSymbol: 'USDC' }, amountMismatch: { ...under, currency: 'USDC', canTopUp: true } });
    expect(p.unsettledPayin.canTopUp).toBe(true);
    expect(p.guidance).toBe(
      'Underpaid: received 0.00032875 of 0.00035501 USDC, 0.00002626 USDC missing. While the order is open, sending exactly the missing amount to the same address, network and token completes it. ' +
        'Otherwise: The money is not lost. The ROZO team handles it, usually within 24 hours. Do NOT pay again and do not create a new order for this bill.',
    );
  });
  it('overpaid, late, held and custody-only states all say do not pay again', async () => {
    const over = { direction: 'overpay', expectedAmount: '5', receivedAmount: '6', excessAmount: '1', currency: 'USDT' };
    for (const [extra, kind] of [
      [{ amountMismatch: over }, 'overpaid'],
      [{ paymentHold: { kind: 'late_payin' } }, 'late'],
      [{ paymentHold: { kind: 'mixed_tokens' } }, 'held'],
      [{ source: { ...btc, btc: { payinState: 'late_review', receivedSat: '35501' } } }, 'late'],
    ] as const) {
      const p = await status({ status: 'payment_expired', expiresAt: PAST, source: btc, ...extra });
      expect(p.moneyDetected, kind).toBe(true);
      expect(p.unsettledPayin.kind).toBe(kind);
      expect(p.guidance).toContain('Do NOT pay again');
    }
  });
  it('an expired order nobody paid still says so', async () => {
    const p = await status({ status: 'payment_expired', expiresAt: PAST, source: btc });
    expect(p.moneyDetected).toBe(false);
    expect(p.guidance).toContain('Expired unfunded');
  });
  it('create_deposit_order withholds the address when the reused order already holds money', async () => {
    const { fn } = mockFetch({
      payment: { status: 'payment_unpaid', expiresAt: new Date(Date.now() + 3600_000).toISOString(), source: { chainId: '900', tokenSymbol: 'USDT', receiverAddress: DEPOSIT, amount: '5.12' }, amountMismatch: { ...under, currency: 'USDT' } },
    });
    const out = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '900', tokenSymbol: 'USDT' } }, fn);
    expect(out.result.content[0].text).toContain('ORDER_ALREADY_FUNDED');
    expect(out.result.content[0].text).not.toContain(DEPOSIT);
  });
});

describe('a bounced order is never "awaiting deposit" (2026-12-22)', () => {
  const FUTURE = new Date(Date.now() + 3600_000).toISOString();
  const ltc = { chainId: '9001', tokenSymbol: 'LTC', receiverAddress: 'ltc1qdeposit', amount: '0.25', amountReceived: null, txHash: null };
  // Shape of the real order: bounced, refund pending, nothing recorded on the source or the destination.
  const bouncedOrder = { status: 'payment_bounced', refundStatus: 'pending', errorCode: 'payout_failed', bounceCode: 'internal_error', amountMismatch: null, paymentHold: null, expiresAt: FUTURE, destination: { txHash: null } };
  const status = async (payment?: any) =>
    JSON.parse((await rpc('tools/call', { name: 'payment_status', arguments: { rozoPaymentId: ID } }, mockFetch(payment ? { payment } : {}).fn)).result.content[0].text);
  const expectBounced = (p: any) => {
    expect(p.status).toBe('payment_bounced');
    expect(p.moneyDetected).toBe(true);
    expect(p.guidance).not.toMatch(/awaiting deposit/i);
    expect(p.guidance).not.toMatch(/unfunded|create a fresh|about 10 seconds/i);
    expect(p.guidance).toMatch(/not pay again/i);
    expect(p.guidance).toMatch(/received but this order could not be completed automatically/);
    expect(p.guidance).toMatch(/being handled by the ROZO team/);
    expect(p.guidance).not.toMatch(/you will get/i);
    expect(p.guidance).toMatch(/within 1 hour, contact ROZO support and quote the order id/);
    expect(p.guidance).toContain(p.support.email);
  };

  it('with no source txHash and no received amount', async () => {
    const p = await status({ ...bouncedOrder, source: ltc });
    expectBounced(p);
    expect(p.payin.txHash).toBeNull();
  });
  it('with a source txHash', async () => {
    const p = await status({ ...bouncedOrder, source: { ...ltc, txHash: 'abc123', amountReceived: '0.2499' } });
    expectBounced(p);
    expect(p.payin.txHash).toBe('abc123');
  });
  it('past its expiry it is still not "expired unfunded"', async () => {
    expectBounced(await status({ ...bouncedOrder, expiresAt: new Date(Date.now() - 3600_000).toISOString(), source: ltc }));
  });
  it('with an underpay record it does not suggest sending the difference', async () => {
    const p = await status({ ...bouncedOrder, source: ltc, amountMismatch: { direction: 'underpay', expectedAmount: '0.25', receivedAmount: '0.2499', remainingAmount: '0.0001', currency: 'LTC', canTopUp: true } });
    expectBounced(p);
    expect(p.guidance).not.toMatch(/missing amount/);
    expect(p.unsettledPayin.kind).toBe('underpaid');
    expect(p.unsettledPayin.canTopUp).toBe(false);
  });
  it('a settled invoice still reads done', async () => {
    const base = mockFetch({ payment: { ...bouncedOrder, source: ltc } });
    const fn = (async (url: string, init?: RequestInit) =>
      String(url).startsWith(`${MPP_BASE}/invoice-status`)
        ? new Response(JSON.stringify({ coinbase: { settled: true, status: 'COMPLETED' } }), { status: 200, headers: { 'content-type': 'application/json' } })
        : base.fn(url, init)) as unknown as typeof fetch;
    const p = JSON.parse((await rpc('tools/call', { name: 'payment_status', arguments: { rozoPaymentId: ID } }, fn)).result.content[0].text);
    expect(p.guidance).toBe('Done: the Coinbase invoice is settled.');
  });
  it('an ordinary unpaid order still awaits its deposit', async () => {
    const p = await status();
    expect(p.status).toBe('payment_unpaid');
    expect(p.moneyDetected).toBe(false);
    expect(p.guidance).toBe('Awaiting deposit. Poll again in about 10 seconds.');
  });
});

describe('worker routes', () => {
  it('serves /healthz with the version and rejects GET /mcp', async () => {
    const worker = (await import('../src/index')).default;
    const h = await worker.fetch(new Request('https://mcp.rozo.ai/healthz'));
    expect(await h.json()).toEqual({ ok: true, name: 'rozo-checkout-mcp', version: (await import('../package.json')).default.version });
    const g = await worker.fetch(new Request('https://mcp.rozo.ai/mcp', { headers: { accept: 'text/event-stream' } }));
    expect(g.status).toBe(405);
  });
});

describe('expiry guard', () => {
  it('refuses when the order expiry is missing', async () => {
    const { fn } = mockFetch({
      payment: { status: 'payment_unpaid', source: { chainId: '900', tokenSymbol: 'USDT', receiverAddress: DEPOSIT, amount: '5' } },
    });
    const out = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '900', tokenSymbol: 'USDT' } }, fn);
    expect(out.result.isError).toBe(true);
    expect(out.result.content[0].text).toContain('EXPIRY_UNPARSABLE');
    expect(out.result.content[0].text).not.toContain(DEPOSIT);
  });
});

describe('native coins and Arbitrum', () => {
  const SOL_DEPOSIT = 'So1anaNativeDeposit11111111111111111111111';
  const ALL_NATIVE = {
    '1': ['USDC', 'USDT', 'ETH'],
    '56': ['USDC', 'USDT', 'BNB'],
    '137': ['USDC', 'USDT', 'POL'],
    '8453': ['USDC', 'ETH'],
    '42161': ['USDC', 'USDT', 'ETH'],
    '900': ['USDC', 'USDT', 'SOL'],
    '1500': ['USDC'],
  };
  const inMin = (m: number) => new Date(Date.now() + m * 60e3).toISOString();
  const nativePayment = (extra: Record<string, unknown> = {}) => ({
    status: 'payment_unpaid',
    expiresAt: inMin(60 + 720),
    quoteExpiresAt: inMin(55),
    source: { chainId: '900', tokenSymbol: 'SOL', receiverAddress: SOL_DEPOSIT, amount: '0.0321', amountReceived: null, txHash: null },
    ...extra,
  });

  it('supported_coins lists native coins with on-chain decimals and never labels POL beta', async () => {
    const { fn } = mockFetch();
    const out = await rpc('tools/call', { name: 'supported_coins', arguments: {} }, fn);
    const text = out.result.content[0].text;
    const rows = JSON.parse(text).supportedSources as any[];
    const by = (id: string) => rows.find((r) => r.chainId === id);
    expect(by('1').tokens).toEqual(['USDC', 'USDT', 'ETH']);
    expect(by('8453').tokens).toEqual(['USDC', 'ETH']);
    expect(by('42161').tokens).toEqual(['USDC', 'USDT', 'ETH']);
    expect(by('56').native).toBe('BNB');
    expect(by('137').native).toBe('POL');
    expect(by('900').decimals.SOL).toBe(9);
    for (const [id, sym] of [['1', 'ETH'], ['8453', 'ETH'], ['42161', 'ETH'], ['56', 'BNB'], ['137', 'POL']] as const) expect(by(id).decimals[sym]).toBe(18);
    expect(by('56').decimals.USDC).toBe(18);
    expect(by('1500').tokens).toEqual(['USDC']);
    // No direct source is labelled Beta: TRON USDT and TRX left Beta (founder
    // 2026-12-04), transparent ZEC is production (founder 2026-11-17), and POL
    // and TON carry no Beta label either.
    const zecNote = 'ZEC on Zcash is not available through this server: send a payer holding ZEC to https://checkout.rozo.ai/zec.';
    expect(text).toContain(zecNote);
    // On-chain BTC (public Beta, PR-12) is web only: named apart from Lightning, sent to its page.
    const btcNote = 'On-chain BTC (the Bitcoin network, Beta) is not available through this server either; the lightning chain id here is Bitcoin Lightning only. Send a payer who wants to pay on-chain to https://checkout.rozo.ai/btc-onchain.';
    expect(text).toContain(btcNote);
    // Only LTC, DOGE and BCH are labelled Beta (founder 2026-12-13), each OpenRouter only with a refund address.
    expect(rows.filter((r) => r.beta === true).map((r) => r.chainId)).toEqual(['9001', '9003', '9004']);
    for (const [id, sym, eta] of [['9001', 'LTC', 900], ['9003', 'DOGE', 600], ['9004', 'BCH', 3600]] as const) {
      expect(by(id)).toMatchObject({ tokens: [sym], native: sym, decimals: { [sym]: 8 }, openRouterOnly: true, refundAddressRequired: true, etaSeconds: eta });
    }
    expect(text).not.toMatch(/TRON[^.]{0,10}Beta/);
    const stripped = text
      .replace(zecNote, '')
      .replace(btcNote, '')
      .replace(/"beta": (true|false)/g, '')
      .replace(/LTC on Litecoin[\s\S]*?are a Beta/g, '')
      .replace(/LTC, DOGE and BCH \(Beta[^)]*\)/g, '');
    expect(stripped.toLowerCase()).not.toContain('beta');
    expect(rows.some((r) => r.tokens.includes('ZEC'))).toBe(false);
    expect(text).not.toMatch(/ZEC[^.]{0,20}\(Beta\)/);
  });

  it('quote_invoice offers a native coin only when the invoice lists it', async () => {
    const none = await rpc('tools/call', { name: 'quote_invoice', arguments: { url: LINK } }, mockFetch().fn);
    const noneRows = JSON.parse(none.result.content[0].text).supportedSources as any[];
    expect(noneRows.find((r) => r.chainId === '900').tokens).toEqual(['USDC', 'USDT']);
    expect(noneRows.find((r) => r.chainId === '42161').tokens).toEqual(['USDC', 'USDT']);
    expect(noneRows.find((r) => r.chainId === 'lightning').tokens).toEqual(['BTC']);

    const some = await rpc(
      'tools/call',
      { name: 'quote_invoice', arguments: { url: LINK } },
      mockFetch({ quote: { supportedSources: { ...ALL_NATIVE, '137': ['USDC', 'USDT'] }, nativeMinUsd: { '1': { ETH: 1 } } } }).fn,
    );
    const payload = JSON.parse(some.result.content[0].text);
    const rows = payload.supportedSources as any[];
    expect(rows.find((r) => r.chainId === '900').tokens).toEqual(['USDC', 'USDT', 'SOL']);
    expect(rows.find((r) => r.chainId === '137').tokens).toEqual(['USDC', 'USDT']);
    expect(rows.find((r) => r.chainId === '137').native).toBeUndefined();
    expect(payload.nativeMinUsd).toEqual({ '1': { ETH: 1 } });
    expect(payload.nativeMaxUsd).toBe(3500);
    expect(payload.nativeMaxUsdPol).toBe(3500);
  });

  it('creates a native SOL order: exact amount, 9 decimals, expiresAt is the price lock', async () => {
    const payment = nativePayment();
    const { fn, calls } = mockFetch({ quote: { supportedSources: ALL_NATIVE }, payment });
    const out = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '900', tokenSymbol: 'sol' } }, fn);
    expect(out.result.isError).toBeFalsy();
    const create = calls.find((c) => c.url === `${MPP_BASE}/create-invoice`)!;
    expect(create.body.source).toEqual({ chainId: '900', tokenSymbol: 'SOL' });
    const p = JSON.parse(out.result.content[0].text);
    expect(p.deposit).toMatchObject({ payTo: SOL_DEPOSIT, amount: '0.0321', decimals: 9, amountBaseUnits: '32100000', native: true, exactOut: true });
    expect(p.quoteExpiresAt).toBe(new Date(payment.quoteExpiresAt).toISOString());
    expect(p.expiresAt).toBe(p.quoteExpiresAt);
    expect(p.instructions[0]).toContain(p.quoteExpiresAt);
    expect(p.instructions[0]).toMatch(/EXACTLY 0\.0321 SOL \(32100000 base units, 9 decimals\)/);
  });

  it('expresses ETH, BNB and POL amounts in 18-decimal base units', async () => {
    for (const [chainId, sym] of [['42161', 'ETH'], ['56', 'BNB'], ['137', 'POL'], ['8453', 'ETH']]) {
      const payment = nativePayment({ source: { chainId, tokenSymbol: sym, receiverAddress: '0x1111111111111111111111111111111111111111', amount: '0.0142' } });
      const { fn } = mockFetch({ quote: { supportedSources: ALL_NATIVE }, payment });
      const out = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId, tokenSymbol: sym } }, fn);
      expect(out.result.isError).toBeFalsy();
      const p = JSON.parse(out.result.content[0].text);
      expect(p.deposit.decimals).toBe(18);
      expect(p.deposit.amountBaseUnits).toBe('14200000000000000');
    }
  });

  it('refuses a native coin the invoice does not list, before creating anything', async () => {
    const { fn, calls } = mockFetch({ quote: { supportedSources: { '900': ['USDC', 'USDT'] } } });
    const out = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '900', tokenSymbol: 'SOL' } }, fn);
    expect(out.result.isError).toBe(true);
    expect(out.result.content[0].text).toContain('NATIVE_NOT_OFFERED');
    expect(calls.some((c) => c.url === `${MPP_BASE}/create-invoice`)).toBe(false);
  });

  it('enforces the $3,500 cap and the per-chain minimum before creating anything', async () => {
    const over = mockFetch({ quote: { supportedSources: ALL_NATIVE, callerPays: '3500.01', quote: { callerPays: '3465.36' } } });
    const a = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '1', tokenSymbol: 'ETH' } }, over.fn);
    expect(a.result.content[0].text).toContain('NATIVE_OVER_LIMIT');
    // Payers are promised up to 3,200 credits (founder 2026-11-24 cap $3,500).
    expect(a.result.content[0].text).toContain('up to 3,200 credits');
    expect(a.result.content[0].text).not.toContain('10,000');
    expect(over.calls.some((c) => c.url === `${MPP_BASE}/create-invoice`)).toBe(false);

    const under = mockFetch({ quote: { supportedSources: ALL_NATIVE, callerPays: '0.50', quote: { callerPays: '0.50' } } });
    const b = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '1', tokenSymbol: 'ETH' } }, under.fn);
    expect(b.result.content[0].text).toContain('NATIVE_UNDER_MINIMUM');
    expect(under.calls.some((c) => c.url === `${MPP_BASE}/create-invoice`)).toBe(false);

    // The same $0.50 is fine on Base, whose floor is $0.10.
    const base = mockFetch({
      quote: { supportedSources: ALL_NATIVE, callerPays: '0.50', quote: { callerPays: '0.50' } },
      payment: nativePayment({ source: { chainId: '8453', tokenSymbol: 'ETH', receiverAddress: '0x1111111111111111111111111111111111111111', amount: '0.0002' } }),
    });
    const c = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '8453', tokenSymbol: 'ETH' } }, base.fn);
    expect(c.result.isError).toBeFalsy();

    // The cap itself and just under it are allowed (amount <= $3,500); $3,393.60 and $3,427.54 are the promised
    // 3,200 credits with the fee, and with the 1% quote buffer on top. The earlier $1,200 cap is gone.
    for (const usd of ['1200.01', '3393.60', '3427.54', '3499.99', '3500', '3500.00']) {
      const at = mockFetch({
        quote: { supportedSources: ALL_NATIVE, callerPays: usd, quote: { callerPays: usd } },
        payment: nativePayment({ source: { chainId: '8453', tokenSymbol: 'ETH', receiverAddress: '0x1111111111111111111111111111111111111111', amount: '1.2' } }),
      });
      const r = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '8453', tokenSymbol: 'ETH' } }, at.fn);
      expect(r.result.content[0].text, usd).not.toContain('NATIVE_OVER_LIMIT');
      expect(at.calls.some((c) => c.url === `${MPP_BASE}/create-invoice`), usd).toBe(true);
    }
  });

  it('refuses a native order without a price lock or with one about to end, without leaking the address', async () => {
    const missing = mockFetch({ quote: { supportedSources: ALL_NATIVE }, payment: nativePayment({ quoteExpiresAt: undefined }) });
    const a = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '900', tokenSymbol: 'SOL' } }, missing.fn);
    expect(a.result.isError).toBe(true);
    expect(a.result.content[0].text).toContain('EXPIRY_UNPARSABLE');
    expect(a.result.content[0].text).not.toContain(SOL_DEPOSIT);

    const late = mockFetch({ quote: { supportedSources: ALL_NATIVE }, payment: nativePayment({ quoteExpiresAt: inMin(5) }) });
    const b = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '900', tokenSymbol: 'SOL' } }, late.fn);
    expect(b.result.isError).toBe(true);
    expect(b.result.content[0].text).toContain('QUOTE_EXPIRED');
    expect(b.result.content[0].text).not.toContain(SOL_DEPOSIT);
  });

  it('accepts USDC and USDT on Arbitrum without any native gating or price lock', async () => {
    const payment = {
      status: 'payment_unpaid',
      expiresAt: inMin(60),
      source: { chainId: '42161', tokenSymbol: 'USDT', receiverAddress: '0x2222222222222222222222222222222222222222', amount: '5.06' },
    };
    const { fn } = mockFetch({ payment });
    const out = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '42161', tokenSymbol: 'USDT' } }, fn);
    expect(out.result.isError).toBeFalsy();
    const p = JSON.parse(out.result.content[0].text);
    expect(p.deposit).toMatchObject({ chain: 'Arbitrum', decimals: 6, amountBaseUnits: '5060000', native: false, exactOut: false });
    expect(p.quoteExpiresAt).toBeUndefined();
  });

  const LTC_REFUND = 'ltc1qg82vm9tq0p2uwhvl4t4kpc4kl9sxs0sh5y6h2v';
  const LTC_DEPOSIT = 'ltc1qdeposit0000000000000000000000000000000';
  const pilotPayment = (extra: Record<string, unknown> = {}) =>
    nativePayment({ source: { chainId: '9001', tokenSymbol: 'LTC', receiverAddress: LTC_DEPOSIT, amount: '0.01067307', amountReceived: null, txHash: null }, ...extra });
  const PILOT_QUOTE = { supportedSources: { ...ALL_NATIVE, '9001': ['LTC'], '9003': ['DOGE'], '9004': ['BCH'] }, nativeMaxUsd: { '9001': { LTC: 500 } } };

  it('quote_invoice lists LTC, DOGE and BCH only when the invoice lists them, with sourceMeta', async () => {
    const none = await rpc('tools/call', { name: 'quote_invoice', arguments: { url: LINK } }, mockFetch({ quote: { supportedSources: ALL_NATIVE } }).fn);
    const noneRows = JSON.parse(none.result.content[0].text).supportedSources as any[];
    expect(noneRows.some((r) => ['9001', '9003', '9004'].includes(r.chainId))).toBe(false);
    const meta = { 'LTC@9001': { eta_seconds: 900, refund_address_required: true, beta: true, address_single_use: true } };
    const some = await rpc('tools/call', { name: 'quote_invoice', arguments: { url: LINK } }, mockFetch({ quote: { ...PILOT_QUOTE, sourceMeta: meta } }).fn);
    const p = JSON.parse(some.result.content[0].text);
    expect(p.supportedSources.find((r: any) => r.chainId === '9001')).toMatchObject({ tokens: ['LTC'], beta: true, refundAddressRequired: true });
    expect(p.supportedSources.find((r: any) => r.chainId === '9004').tokens).toEqual(['BCH']);
    expect(p.sourceMeta).toEqual(meta);
  });

  it('creates an LTC order with the refund address: refund_address sent, 8 decimals, single use', async () => {
    const payment = pilotPayment();
    const { fn, calls } = mockFetch({ quote: PILOT_QUOTE, payment });
    const out = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '9001', tokenSymbol: 'ltc', refundAddress: ` ${LTC_REFUND} ` } }, fn);
    expect(out.result.isError).toBeFalsy();
    const create = calls.find((c) => c.url === `${MPP_BASE}/create-invoice`)!;
    expect(create.body.source).toEqual({ chainId: '9001', tokenSymbol: 'LTC' });
    expect(create.body.refund_address).toBe(LTC_REFUND);
    const p = JSON.parse(out.result.content[0].text);
    expect(p.deposit).toMatchObject({
      chain: 'Litecoin',
      payTo: LTC_DEPOSIT,
      decimals: 8,
      amountBaseUnits: '1067307',
      native: true,
      exactOut: true,
      beta: true,
      refundAddress: LTC_REFUND,
      addressSingleUse: true,
      etaSeconds: 900,
    });
    expect(p.expiresAt).toBe(new Date(payment.quoteExpiresAt).toISOString());
    expect(p.instructions.join(' ')).toContain(`returned to the refund address ${LTC_REFUND}`);
    expect(p.instructions.join(' ')).toMatch(/single use/);
  });

  it('refuses LTC, DOGE and BCH without a usable refund address, before any network call', async () => {
    for (const [chainId, tokenSymbol] of [['9001', 'LTC'], ['9003', 'DOGE'], ['9004', 'BCH']]) {
      const { fn, calls } = mockFetch({ quote: PILOT_QUOTE });
      const missing = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId, tokenSymbol } }, fn);
      expect(missing.result.isError, tokenSymbol).toBe(true);
      expect(missing.result.content[0].text).toContain('REFUND_ADDRESS_REQUIRED');
      const blank = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId, tokenSymbol, refundAddress: '   ' } }, fn);
      expect(blank.result.content[0].text).toContain('REFUND_ADDRESS_REQUIRED');
      const junk = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId, tokenSymbol, refundAddress: 'not an address!' } }, fn);
      expect(junk.result.content[0].text).toContain('INVALID_REFUND_ADDRESS');
      expect(calls, tokenSymbol).toHaveLength(0);
    }
  });

  it('refuses a refund address on any other coin, and refuses a compromised one', async () => {
    const { fn, calls } = mockFetch({ quote: PILOT_QUOTE });
    const other = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '900', tokenSymbol: 'SOL', refundAddress: LTC_REFUND } }, fn);
    expect(other.result.content[0].text).toContain('REFUND_ADDRESS_NOT_APPLICABLE');
    const bad = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '9001', tokenSymbol: 'LTC', refundAddress: '0x5772FBe7a7817ef7F586215CA8b23b8dD22C8897' } }, fn);
    expect(bad.result.content[0].text).toContain('BLACKLIST_HIT');
    expect(calls).toHaveLength(0);
  });

  it('refuses LTC when the invoice does not list it, and caps it at $500 whatever the quote says', async () => {
    const notListed = mockFetch({ quote: { supportedSources: ALL_NATIVE } });
    const a = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '9001', tokenSymbol: 'LTC', refundAddress: LTC_REFUND } }, notListed.fn);
    expect(a.result.content[0].text).toContain('NATIVE_NOT_OFFERED');
    expect(notListed.calls.some((c) => c.url === `${MPP_BASE}/create-invoice`)).toBe(false);

    const over = mockFetch({ quote: { ...PILOT_QUOTE, nativeMaxUsd: { '9003': { DOGE: 3500 } }, callerPays: '500.01', quote: { callerPays: '495.06' } } });
    const b = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '9003', tokenSymbol: 'DOGE', refundAddress: 'DH5yaieqoZN36fDVciNyRueRGvGLR3mr7L' } }, over.fn);
    expect(b.result.content[0].text).toContain('NATIVE_OVER_LIMIT');
    expect(over.calls.some((c) => c.url === `${MPP_BASE}/create-invoice`)).toBe(false);

    const at = mockFetch({
      quote: { ...PILOT_QUOTE, callerPays: '500', quote: { callerPays: '495.05' } },
      payment: pilotPayment({ source: { chainId: '9004', tokenSymbol: 'BCH', receiverAddress: 'bitcoincash:qdeposit00000000000000000000000000000000', amount: '1.2' } }),
    });
    const c = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '9004', tokenSymbol: 'BCH', refundAddress: 'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a' } }, at.fn);
    expect(c.result.isError).toBeFalsy();
    expect(at.calls.find((x) => x.url === `${MPP_BASE}/create-invoice`)!.body.refund_address).toBe('bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a');
  });

  it('still rejects coins that are not sources (USDT on Base, ETH on Polygon)', async () => {
    const { fn, calls } = mockFetch({ quote: { supportedSources: ALL_NATIVE } });
    for (const [chainId, tokenSymbol] of [['8453', 'USDT'], ['137', 'ETH'], ['1500', 'XLM']]) {
      const out = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId, tokenSymbol } }, fn);
      expect(out.result.content[0].text).toContain('UNSUPPORTED_SOURCE');
    }
    expect(calls).toHaveLength(0);
  });
});

describe('quote_invoice pricing: callerPays is the fee-inclusive total', () => {
  const ALL_NATIVE = { '1': ['USDC', 'USDT', 'ETH'] };
  const inMin = (m: number) => new Date(Date.now() + m * 60e3).toISOString();
  const nativePayment = (extra: Record<string, unknown> = {}) => ({
    status: 'payment_unpaid',
    expiresAt: inMin(60 + 720),
    quoteExpiresAt: inMin(55),
    ...extra,
  });

  // Numbers from the 2026-11-11 live probe of a $10.50 OpenRouter v3 link.
  const LIVE_QUOTE = {
    invoice: { amount: '10.50', fiat: 'USD' },
    original: '10.5',
    serviceFee: '0.11',
    callerPays: '10.61',
    feeBps: 100,
    pricingVersion: 'checkout-web-fee-v3',
    quote: {
      callerPays: '10.500000',
      originalAtomicUsdc: '10500000',
      serviceFeeAtomicUsdc: '110000',
      callerPaysAtomicUsdc: '10610000',
      feeBps: 100,
    },
  };

  async function quote(q: Record<string, unknown>) {
    const out = await rpc('tools/call', { name: 'quote_invoice', arguments: { url: LINK } }, mockFetch({ quote: q }).fn);
    expect(out.result.isError).toBeFalsy();
    return JSON.parse(out.result.content[0].text);
  }

  it('reports the amount the backend charges, with face value, fee and rate split out', async () => {
    const p = await quote(LIVE_QUOTE);
    expect(p.callerPays).toBe('10.610000');
    expect(p.callerPaysAtomicUsdc).toBe('10610000');
    expect(p.invoiceAmount).toBe('10.50');
    expect(p.original).toBe('10.500000');
    expect(p.serviceFee).toBe('0.110000');
    expect(p.feeBps).toBe(100);
  });

  it('prefers the atomic field over the top-level decimal', async () => {
    const p = await quote({ ...LIVE_QUOTE, callerPays: '99.99' });
    expect(p.callerPays).toBe('10.610000');
  });

  it('falls back to the top-level decimals when the atomic fields are absent', async () => {
    const p = await quote({ ...LIVE_QUOTE, quote: { callerPays: '10.500000' } });
    expect(p.callerPays).toBe('10.610000');
    expect(p.callerPaysAtomicUsdc).toBe('10610000');
    expect(p.original).toBe('10.500000');
    expect(p.serviceFee).toBe('0.110000');
    expect(p.feeBps).toBe(100);
  });

  it('never reports the nested face value as callerPays', async () => {
    const p = await quote({ original: undefined, serviceFee: undefined, callerPays: undefined, feeBps: undefined, quote: { callerPays: '10.500000' } });
    expect(p.callerPays).toBeNull();
    expect(p.callerPaysAtomicUsdc).toBeNull();
    expect(p.feeBps).toBeNull();
  });

  it('rejects malformed amounts instead of guessing', async () => {
    const p = await quote({ ...LIVE_QUOTE, callerPays: '1e3', quote: { callerPaysAtomicUsdc: '-5', feeBps: 1.5 }, feeBps: 'x' });
    expect(p.callerPays).toBeNull();
    expect(p.feeBps).toBeNull();
  });

  it('formats sub-dollar atomic amounts exactly', () => {
    expect(formatAtomicUsdc('0')).toBe('0.000000');
    expect(formatAtomicUsdc('5')).toBe('0.000005');
    expect(formatAtomicUsdc('110000')).toBe('0.110000');
    expect(formatAtomicUsdc('3500000000')).toBe('3500.000000');
  });

  it('applies the native $3,500 cap to the fee-inclusive total, not the face value', async () => {
    // Face value $3,470 is under the cap; with the 1% fee it is $3,504.70.
    const over = mockFetch({
      quote: { supportedSources: ALL_NATIVE, callerPays: '3504.7', quote: { callerPays: '3470.000000', callerPaysAtomicUsdc: '3504700000' } },
    });
    const a = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '1', tokenSymbol: 'ETH' } }, over.fn);
    expect(a.result.content[0].text).toContain('NATIVE_OVER_LIMIT');
    expect(a.result.content[0].text).toContain('3504.700000');
    expect(over.calls.some((c) => c.url === `${MPP_BASE}/create-invoice`)).toBe(false);
  });

  it('prefers the live per-coin cap from quote-invoice nativeMaxUsd over the ORDER_CAP_USD fallback', async () => {
    // Router says $500 for Ethereum ETH: $600 is refused although the fallback is $3,500.
    const lower = mockFetch({ quote: { supportedSources: ALL_NATIVE, callerPays: '600', nativeMaxUsd: { '1': { ETH: 500 } }, quote: { callerPays: '594.06' } } });
    const a = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '1', tokenSymbol: 'ETH' } }, lower.fn);
    expect(a.result.content[0].text).toContain('NATIVE_OVER_LIMIT');
    expect(a.result.content[0].text).toContain('up to 460 credits (about $483)');
    expect(lower.calls.some((c) => c.url === `${MPP_BASE}/create-invoice`)).toBe(false);
    // Router says $2,000: $1,500 passes the MCP check (the backend stays the final gate).
    const higher = mockFetch({
      quote: { supportedSources: ALL_NATIVE, callerPays: '1500', nativeMaxUsd: { '1': { ETH: 2000 } }, quote: { callerPays: '1485.15' } },
      payment: nativePayment({ source: { chainId: '1', tokenSymbol: 'ETH', receiverAddress: '0x1111111111111111111111111111111111111111', amount: '0.5' } }),
    });
    const b = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '1', tokenSymbol: 'ETH' } }, higher.fn);
    expect(b.result.content[0].text).not.toContain('NATIVE_OVER_LIMIT');
    expect(higher.calls.some((c) => c.url === `${MPP_BASE}/create-invoice`)).toBe(true);
  });

  it('caps POL at the lower of its own $3,500 and the app cap ($3,500)', async () => {
    const polSources = { '137': ['USDC', 'USDT', 'POL'] };
    const over = mockFetch({ quote: { supportedSources: polSources, callerPays: '3500.01', quote: { callerPays: '3465.36' } } });
    const a = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '137', tokenSymbol: 'POL' } }, over.fn);
    expect(a.result.content[0].text).toContain('NATIVE_OVER_LIMIT');
    expect(a.result.content[0].text).toContain('up to 3,200 credits');
    expect(over.calls.some((c) => c.url === `${MPP_BASE}/create-invoice`)).toBe(false);

    const at = mockFetch({
      quote: { supportedSources: polSources, callerPays: '3500', quote: { callerPays: '3465.35' } },
      payment: nativePayment({ source: { chainId: '137', tokenSymbol: 'POL', receiverAddress: '0x1111111111111111111111111111111111111111', amount: '40000' } }),
    });
    const r = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '137', tokenSymbol: 'POL' } }, at.fn);
    expect(r.result.content[0].text).not.toContain('NATIVE_OVER_LIMIT');
    expect(at.calls.some((c) => c.url === `${MPP_BASE}/create-invoice`)).toBe(true);
  });

  it('applies the native minimum to the fee-inclusive total', async () => {
    // Face $0.995 is under Ethereum's $1 floor; $1.004950 with the fee is not.
    const at = mockFetch({
      quote: { supportedSources: ALL_NATIVE, callerPays: '1.00495', quote: { callerPays: '0.995000', callerPaysAtomicUsdc: '1004950' } },
      payment: nativePayment({ source: { chainId: '1', tokenSymbol: 'ETH', receiverAddress: '0x1111111111111111111111111111111111111111', amount: '0.0003' } }),
    });
    const r = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '1', tokenSymbol: 'ETH' } }, at.fn);
    expect(r.result.content[0].text).not.toContain('NATIVE_UNDER_MINIMUM');
    expect(at.calls.some((c) => c.url === `${MPP_BASE}/create-invoice`)).toBe(true);
  });
});

describe('payment_options service lookup', () => {
  const call = async (service: string) => {
    resetMerchantCache();
    const { fn } = mockFetch(); // services.json fetch fails, so the bundled snapshot is used
    const r = await rpc('tools/call', { name: 'payment_options', arguments: { service } }, fn);
    return { isError: r.result.isError, body: JSON.parse(r.result.content[0].text) };
  };

  it('resolves a single unambiguous partial name', async () => {
    const r = await call('porkb');
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r.body)).toContain('Porkbun');
  });

  it('returns candidates for an ambiguous name instead of guessing', async () => {
    const r = await call('ode');
    expect(r.isError).toBe(true);
    expect(r.body.error.code).toBe('AMBIGUOUS_SERVICE');
    expect(r.body.candidates).toEqual(['Command Code', 'QuickNode']);
  });

  it('keeps UNKNOWN_SERVICE for a 2-character or unknown name', async () => {
    for (const s of ['po', 'Namecheap']) expect((await call(s)).body.error.code).toBe('UNKNOWN_SERVICE');
  });
});

describe('payment_status: money the order status does not show', () => {
  const FUTURE = new Date(Date.now() + 3600_000).toISOString();
  const PAST = new Date(Date.now() - 3600_000).toISOString();
  const source = { chainId: '900', tokenSymbol: 'USDT', receiverAddress: 'dep', amount: '5.12', amountReceived: null, txHash: null };
  const earlierPayment = { detected: true, chainId: '56', chainName: 'BNB Chain' };
  const short = { direction: 'underpay', expectedAmount: '5.12', receivedAmount: '3', remainingAmount: '2.12', excessAmount: '0', currency: 'USDT', canTopUp: true };
  const status = async (payment: any, env: Env = {}) =>
    JSON.parse((await rpc('tools/call', { name: 'payment_status', arguments: { rozoPaymentId: ID } }, mockFetch({ payment }).fn, 'test-chan', env)).result.content[0].text);
  const invitesPayment = /awaiting deposit|unfunded|create a fresh|nothing was lost|sending exactly|completes it/i;

  it('earlierPayment: funds seen, never pay or create again, whatever the bridge flag', async () => {
    for (const env of [{}, { EXPOSE_BRIDGE_TOOLS: '1' }]) {
      for (const over of [
        { status: 'payment_unpaid', expiresAt: FUTURE },
        { status: 'payment_unpaid', expiresAt: FUTURE, amountMismatch: short },
        { status: 'payment_expired', expiresAt: PAST },
        { status: 'payment_expired', expiresAt: PAST, appId: 'rozoAgent', orderId: 'mcp_b_x' },
      ]) {
        const p = await status({ ...over, source, earlierPayment }, env);
        expect(p.moneyDetected).toBe(true);
        expect(p.guidance).toMatch(/already seen for this order\. Do NOT pay again and do not create a replacement order\. Contact ROZO support \(hi@rozo\.ai\) with the order id/);
        expect(p.guidance).not.toMatch(invitesPayment);
        expect(p.unsettledPayin?.canTopUp ?? false).toBe(false);
      }
    }
  });

  it('a settled invoice wins over earlierPayment and keeps its text', async () => {
    const settledStatus = async (payment: any) => {
      const { fn } = mockFetch({ payment });
      const router = (async (url: string, init?: RequestInit) =>
        url.startsWith(`${MPP_BASE}/invoice-status`)
          ? new Response(JSON.stringify({ coinbase: { settled: true, status: 'COMPLETED' } }), { status: 200 })
          : fn(url, init)) as unknown as typeof fetch;
      return JSON.parse((await rpc('tools/call', { name: 'payment_status', arguments: { rozoPaymentId: ID } }, router)).result.content[0].text);
    };
    const DONE = 'Done: the Coinbase invoice is settled.';
    for (const over of [{ status: 'payment_unpaid', expiresAt: FUTURE }, { status: 'payment_expired', expiresAt: PAST }]) {
      expect((await settledStatus({ ...over, source })).guidance).toBe(DONE);
      const p = await settledStatus({ ...over, source, earlierPayment });
      expect(p).toMatchObject({ coinbaseSettled: true, moneyDetected: true, guidance: `${DONE} Do NOT pay again.` });
      expect((await settledStatus({ ...over, source, earlierPayment, amountMismatch: short })).guidance).toBe(
        `${DONE} Nothing more to send, although this order itself received a different amount. Do NOT pay again.`,
      );
    }
  });

  it('without a detected earlierPayment nothing changes', async () => {
    for (const e of [undefined, null, {}, { detected: false }]) {
      expect((await status({ status: 'payment_unpaid', expiresAt: FUTURE, source, earlierPayment: e })).guidance).toBe('Awaiting deposit. Poll again in about 10 seconds.');
      expect((await status({ status: 'payment_expired', expiresAt: PAST, source, earlierPayment: e })).guidance).toBe('Expired unfunded. Nothing was lost; create a fresh order if needed.');
    }
  });

  it('refunded, with or without a recorded pay-in: do not pay again, no replacement before the refund arrives', async () => {
    for (const payin of [{}, { txHash: 'abc123', amountReceived: '5.12' }]) {
      const p = await status({ status: 'payment_refunded', refundStatus: 'sent', expiresAt: PAST, source: { ...source, ...payin } });
      expect(p.moneyDetected).toBe(true);
      expect(p.guidance).toMatch(/was refunded\. Do NOT pay again.*do not create a replacement order until the refund has arrived/);
      expect(p.guidance).not.toMatch(invitesPayment);
      expect(p.guidance).not.toMatch(/poll again/i);
    }
  });

  it('create_deposit_order: a reused order on which funds were seen gives no deposit instruction', async () => {
    const create = async (over: object) => {
      const payment = { status: 'payment_unpaid', expiresAt: FUTURE, source: { ...source, receiverAddress: DEPOSIT }, ...over };
      const out = await rpc('tools/call', { name: 'create_deposit_order', arguments: { url: LINK, chainId: '900', tokenSymbol: 'USDT' } }, mockFetch({ payment }).fn);
      return { isError: Boolean(out.result.isError), text: out.result.content[0].text as string };
    };
    const plain = await create({});
    expect(plain.isError).toBe(false);
    expect(plain.text).toContain(DEPOSIT);
    for (const over of [{ earlierPayment }, { status: 'payment_expired', earlierPayment }]) {
      const { isError, text } = await create(over);
      const p = JSON.parse(text);
      expect(isError).toBe(true);
      expect(p.error.code).toBe('ORDER_ALREADY_FUNDED');
      expect(p.error.message).toMatch(/already seen for this order\. Do NOT pay again and do not create a replacement order\. Contact ROZO support/);
      expect(p.rozoPaymentId).toBe(ID);
      expect(p.deposit).toBeUndefined();
      expect(text).not.toContain(DEPOSIT);
    }
  });
});

describe('payment_status of another app: malformed received amounts are read as before', () => {
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const AWAITING = 'Awaiting deposit. Poll again in about 10 seconds.';
  const EXPIRED = 'Expired unfunded. Nothing was lost; create a fresh order if needed.';
  const FUNDS = 'Funds detected. Do NOT pay again; poll again in about 10 seconds.';

  it('keeps the whole answer', async () => {
    // [value, counted as money, shown as received]
    const cases: [unknown, boolean, string | null][] = [
      [undefined, false, null], [null, false, null], [0, false, '0'], ['0', false, '0'], ['0.00', false, '0.00'], ['1.5', true, '1.5'],
      ['', false, null], [' ', false, ' '], [[0], false, null], [['1'], true, null], [{}, true, null], [true, true, null], [-1, false, '-1'], ['1e3', true, '1e3'], ['abc', true, 'abc'],
    ];
    for (const orderId of ['order-1', null]) {
      for (const [status, expiresAt, unpaid] of [['payment_unpaid', at(3600_000), AWAITING], ['payment_started', at(3600_000), FUNDS], ['payment_expired', at(-3600_000), EXPIRED]]) {
        for (const [amountReceived, money, received] of cases) {
          const payment = { appId: 'merchant_x', orderId, status, expiresAt, source: { chainId: '900', tokenSymbol: 'USDT', amount: '5.12', amountReceived, txHash: null } };
          const p = JSON.parse((await rpc('tools/call', { name: 'payment_status', arguments: { rozoPaymentId: ID } }, mockFetch({ payment }).fn)).result.content[0].text);
          const funded = money || status === 'payment_started';
          expect([amountReceived, p]).toEqual([amountReceived, {
            rozoPaymentId: ID, status, moneyDetected: funded, coinbaseSettled: false, coinbaseStatus: 'ACTIVE', routerState: null, expiresAt, quoteExpiresAt: null,
            payin: { chainId: '900', tokenSymbol: 'USDT', expected: '5.12', amountUnit: null, received, txHash: null, confirmedAt: null, senderAddressMasked: null },
            payout: { txHash: null, confirmedAt: null }, support: p.support, guidance: funded ? FUNDS : unpaid,
          }]);
        }
      }
    }
  });
});
