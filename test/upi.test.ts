import { describe, expect, it } from 'vitest';
import { handleMcp } from '../src/index';
import { MUGGLELINK_BASE, upiDraftFromBody, upiFailure, usdFromCents } from '../src/upi';

const LINK = 'https://payments.coinbase.com/payment-links/pl_01UPI';
const ORDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const PREPARE = `${MUGGLELINK_BASE}/api/invoice/prepare`;

type Call = { url: string; method: string; body: any; redirect: unknown };

function draft(over: Record<string, unknown> = {}) {
  return {
    order_id: ORDER_ID,
    claimed: false,
    provider: 'coinbase',
    merchant: 'OpenRouter, Inc',
    currency: 'USD',
    base_amount_minor: 1050,
    service_fee_minor: 63,
    charged_amount_minor: 1113,
    markup_bps: 600,
    rounding: 'half_up_to_usd_cent',
    quote_expires_at: new Date(Date.now() + 50 * 60 * 1000).toISOString(),
    locale: 'en',
    source: 'upi_rozo',
    payin_state: 'draft',
    fulfillment_state: null,
    refund_state: null,
    ...over,
  };
}

function mockFetch(o: { body?: unknown; status?: number; throws?: boolean } = {}) {
  const calls: Call[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null, redirect: init?.redirect });
    if (o.throws) throw new TypeError('network down');
    const body = o.body === undefined ? draft() : o.body;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: o.status ?? 201, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

async function call(args: Record<string, unknown>, fetchFn: typeof fetch, src = 'test-chan') {
  const req = new Request(`https://mcp.rozo.ai/mcp?src=${src}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'upi_create_checkout', arguments: args } }),
  });
  const res = await handleMcp(req, fetchFn, {});
  expect(res.status).toBe(200);
  const out = (await res.json()) as any;
  return { isError: out.result.isError === true, payload: JSON.parse(out.result.content[0].text) };
}

describe('upi_create_checkout', () => {
  it('returns the MuggleLink checkout page and the amounts MuggleLink sent', async () => {
    const { fn, calls } = mockFetch();
    const { isError, payload } = await call({ url: `${LINK}?utm=x#frag` }, fn, 'Partner-A');
    expect(isError).toBe(false);
    expect(payload).toMatchObject({
      method: 'upi',
      checkoutUrl: `https://mugglelink.com/invoice/${ORDER_ID}`,
      orderId: ORDER_ID,
      linkId: 'pl_01UPI',
      merchant: 'OpenRouter, Inc',
      currency: 'USD',
      invoiceUsd: '10.50',
      serviceFeeUsd: '0.63',
      totalUsd: '11.13',
      feeBps: 600,
      state: 'draft_unpaid',
    });
    expect(payload.userSteps).toHaveLength(5);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: PREPARE, method: 'POST', redirect: 'manual' });
    // Only the canonical link goes upstream: the caller's query and fragment are dropped.
    expect(calls[0]!.body).toEqual({
      pay_url: LINK,
      source: 'upi_rozo',
      locale: 'en',
      entry_host: 'mcp.rozo.ai',
      entry_point: 'mcp',
      attribution: { utm_source: 'rozo-checkout-mcp', utm_medium: 'mcp', ref: 'partner-a' },
    });
  });

  it('passes the hi locale and accepts a payment session link', async () => {
    const { fn, calls } = mockFetch();
    const session = 'https://payments.coinbase.com/payment-sessions/paymentSession_0f8fad5b-d9cb-469f-a165-70867728950e';
    const { isError } = await call({ url: session, locale: 'hi' }, fn);
    expect(isError).toBe(false);
    expect(calls[0]!.body.locale).toBe('hi');
    expect(calls[0]!.body.pay_url).toBe(session);
  });

  it('refuses a link that is not a Coinbase payment link without calling MuggleLink', async () => {
    for (const url of ['https://crypto.stripe.com/pay/abc', 'https://evil.example/payment-links/pl_1', 'http://payments.coinbase.com/payment-links/pl_1', 'not a url']) {
      const { fn, calls } = mockFetch();
      const { isError, payload } = await call({ url }, fn);
      expect(isError).toBe(true);
      expect(payload.error.code).toBe('BAD_LINK');
      expect(calls).toHaveLength(0);
    }
  });

  it('maps MuggleLink refusals and never gives a checkout link', async () => {
    const cases: [number, string, string][] = [
      [400, 'not_payable', 'NOT_PAYABLE'],
      [400, 'expired', 'LINK_EXPIRED'],
      [400, 'unsupported_url', 'BAD_LINK'],
      [429, 'rate_limit_exceeded', 'RATE_LIMITED'],
      [502, 'upstream_error', 'UPSTREAM_ERROR'],
      [400, 'merchant_not_approved', 'UPI_REFUSED'],
      [500, 'server_error', 'HTTP_500'],
      [400, 'constructor', 'UPI_REFUSED'],
      [400, 'toString', 'UPI_REFUSED'],
    ];
    for (const [status, type, code] of cases) {
      const { fn } = mockFetch({ status, body: { error: { message: 'Upstream said no.', type, code: status } } });
      const { isError, payload } = await call({ url: LINK }, fn);
      expect(isError).toBe(true);
      expect(payload.error.code).toBe(code);
      expect(payload.nothingToPay).toBe(true);
      expect(JSON.stringify(payload)).not.toContain('checkoutUrl');
    }
  });

  it('refuses when the answer is not a complete unpaid USD draft', async () => {
    const bad: Record<string, unknown>[] = [
      { order_id: 'not-a-uuid' },
      { currency: 'INR' },
      { payin_state: 'captured' },
      { charged_amount_minor: 1114 },
      { base_amount_minor: 0, service_fee_minor: 0, charged_amount_minor: 0 },
      { base_amount_minor: 10.5 },
      { service_fee_minor: -1 },
      { quote_expires_at: 'soon' },
    ];
    for (const over of bad) {
      const { fn } = mockFetch({ body: draft(over) });
      const { isError, payload } = await call({ url: LINK }, fn);
      expect(isError, JSON.stringify(over)).toBe(true);
      expect(payload.error.code).toBe('CHECKOUT_INCOMPLETE');
    }
    const { fn } = mockFetch({ body: 'not json' });
    expect((await call({ url: LINK }, fn)).payload.error.code).toBe('CHECKOUT_INCOMPLETE');
    // A 200 is not the documented success status.
    const two = mockFetch({ status: 200 });
    expect((await call({ url: LINK }, two.fn)).isError).toBe(true);
  });

  it('refuses when under 10 minutes remain on the price lock', async () => {
    const { fn } = mockFetch({ body: draft({ quote_expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString() }) });
    const { isError, payload } = await call({ url: LINK }, fn);
    expect(isError).toBe(true);
    expect(payload.error.code).toBe('NOT_ENOUGH_TIME');
  });

  it('accepts a draft without an expiry', async () => {
    const { fn } = mockFetch({ body: draft({ quote_expires_at: null }) });
    const { isError, payload } = await call({ url: LINK }, fn);
    expect(isError).toBe(false);
    expect(payload.quoteExpiresAt).toBeNull();
  });

  it('answers with a retry message when MuggleLink is unreachable', async () => {
    const { fn } = mockFetch({ throws: true });
    const { isError, payload } = await call({ url: LINK }, fn);
    expect(isError).toBe(true);
    expect(payload.error.code).toBe('HTTP_UNREACHABLE');
    expect(payload.nothingToPay).toBe(true);
  });
});

describe('upi helpers', () => {
  it('formats cents', () => {
    expect(usdFromCents(5)).toBe('0.05');
    expect(usdFromCents(1113)).toBe('11.13');
    expect(usdFromCents(20000)).toBe('200.00');
  });
  it('strips control characters from the merchant name and caps it', () => {
    const d = upiDraftFromBody(draft({ merchant: 'Open\u0000Router\u202e' + 'x'.repeat(300) }))!;
    expect(d.merchant!.length).toBeLessThanOrEqual(120);
    expect(d.merchant).not.toMatch(/[\u0000\u202e]/);
  });
  it('keeps the upstream reason short and free of control characters', () => {
    const f = upiFailure(400, { error: { type: 'not_payable', message: 'a\u0007'.repeat(400) } });
    expect(f.code).toBe('NOT_PAYABLE');
    expect(f.reason!.length).toBeLessThanOrEqual(240);
    expect(f.reason).not.toContain('\u0007');
  });
});
