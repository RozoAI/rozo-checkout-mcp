import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleMcp } from '../src/index';
import { INTENTS_BASE, MPP_BASE } from '../src/api';

/**
 * Every branch of payment_status: an answer either belongs to one of the few payable cases, or it carries the clause for
 * a payer who already sent something and no word that asks for money. The expectation is written here on its own terms, not
 * taken from src/order-state.ts.
 */
const NOW = Date.parse('2026-12-25T00:00:00.000Z');
const FUTURE = '2026-12-25T01:00:00.000Z';
const PAST = '2026-12-24T23:00:00.000Z';
const ID = '11111111-2222-3333-4444-555555555555';
const LINK = 'https://payments.coinbase.com/payment-links/pl_01TEST';
const SESSION_ID = 'paymentSession_11111111-2222-3333-4444-555555555555';

const CLAUSE = /If you already sent funds for this order, do NOT pay again; contact hi@rozo\.ai with the (rozoPaymentId|linkId|payment link)( if this does not resolve)?\.$/;
/** Words that ask for money or play down a payment. */
const ASKS = /awaiting deposit|sending exactly|completes it|unfunded|nothing was lost|not lost|is safe|pay only|send the (rest|missing)/i;
const CONDITIONAL_NEW_ORDER = /If nothing was sent, (create a fresh order|request a new quote)|If you did not send anything, wait until this order expires before requesting a new quote/;

type Json = Record<string, any>;
type Router = Json | 'down';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

async function status(args: Json, fetchFn: (url: string) => Response) {
  const res = await handleMcp(
    new Request('https://mcp.rozo.ai/mcp?src=test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'payment_status', arguments: args } }),
    }),
    (async (url: string) => fetchFn(url)) as unknown as typeof fetch,
    {},
  );
  const { result } = (await res.json()) as any;
  return { isError: Boolean(result.isError), p: JSON.parse(result.content[0].text) as Json };
}
const byId = (order: Json, router: Router) =>
  status({ rozoPaymentId: ID }, (url) => {
    if (url === `${INTENTS_BASE}/payments/${ID}`) return json(order);
    expect(url.startsWith(`${MPP_BASE}/invoice-status`)).toBe(true);
    return router === 'down' ? json({ error: 'down' }, 503) : json(router);
  });

function expectNoPayment(what: unknown, text: string, p: Json) {
  expect([what, CLAUSE.test(text), text]).toEqual([what, true, text]);
  expect([what, ASKS.exec(text)?.[0]]).toEqual([what, undefined]);
  // A new order is only ever offered to someone who sent nothing.
  if (/fresh order|new quote/.test(text)) expect(text).toMatch(CONDITIONAL_NEW_ORDER);
  if (p.unsettledPayin) expect([what, p.unsettledPayin.canTopUp, p.unsettledPayin.remaining]).toEqual([what, false, null]);
}

const STATUSES = [
  'payment_unpaid', 'payment_started', 'payment_expired', 'payment_payin_completed', 'payment_bridging', 'payment_payout_started', 'payment_payout_review',
  'payment_payout_completed', 'payment_completed', 'payment_bounced', 'payment_refunded', 'payment_failed', 'payment_cancelled', 'something_new', undefined, 7,
];
const TIMES: Json[] = [{ expiresAt: FUTURE }, { expiresAt: PAST }, {}, { expiresAt: 'soon' }, { expiresAt: FUTURE, quoteExpiresAt: FUTURE }, { expiresAt: FUTURE, quoteExpiresAt: PAST }];
const SHORT = { direction: 'underpay', expectedAmount: '5.12', receivedAmount: '3', remainingAmount: '2.12', excessAmount: '0', currency: 'USDT', canTopUp: true };
const SEEN = { earlierPayment: { detected: true, chainId: '56', chainName: 'BNB Chain' } };
const HOLD = { paymentHold: { kind: 'mixed_tokens' } };
/** What the order says about money: [name, fields, may a checkout order be topped up]. `none` is an order without any. */
const MONEY: [string, Json, boolean][] = [
  ['none', {}, false],
  ['zero', { source: { amountReceived: '0' } }, false],
  ['received', { source: { amountReceived: '5.12' } }, false],
  ['tx', { source: { txHash: 'tx' } }, false],
  ['confirmed', { source: { confirmedAt: PAST } }, false],
  ['unreadable', { source: { amountReceived: 'abc' } }, false],
  ['btc', { source: { btc: { receivedSat: '35501' } } }, false],
  ['short', { amountMismatch: SHORT }, true],
  ['short, no top-up', { amountMismatch: { ...SHORT, canTopUp: false } }, false],
  ['short, not exactly true', { amountMismatch: { ...SHORT, canTopUp: 'true' } }, false],
  ['short, received unknown', { amountMismatch: { ...SHORT, receivedAmount: null } }, false],
  ['short, missing unknown', { amountMismatch: { ...SHORT, remainingAmount: null } }, false],
  ['short and held', { amountMismatch: SHORT, ...HOLD }, false],
  ['short and seen elsewhere', { amountMismatch: SHORT, ...SEEN }, false],
  ['over', { amountMismatch: { ...SHORT, direction: 'overpay', receivedAmount: '6', excessAmount: null } }, false],
  ['late', { paymentHold: { kind: 'late_payin' } }, false],
  ['held', HOLD, false],
  ['seen elsewhere', SEEN, false],
];
const BRIDGE_ID = 'mcp_b_' + 'a'.repeat(40);
const CHECKOUT = { appId: 'merchant_openrouter', orderId: 'pl_01TEST' };
const OTHERS: Json[] = [{}, { appId: ' ' }, { appId: 'merchant_x' }, { orderId: 'order-1' }];
const BRIDGES: Json[] = [{ appId: 'rozoAgent', orderId: BRIDGE_ID }, { appId: 'rozoAgent' }, { appId: 'rozoAgent', orderId: 'scan_1' }, { orderId: BRIDGE_ID }, { appId: 'merchant_openrouter', orderId: BRIDGE_ID }];
/** [name, answer, is the invoice read as open, does it rule out a deposit]. */
const ROUTERS: [string, Router, boolean, boolean][] = [
  ['open link', { coinbase: { settled: false, status: 'ACTIVE' } }, true, false],
  ['open link, lower case', { coinbase: { settled: false, status: 'active' } }, true, false],
  ['open session', { coinbase: { settled: false, status: 'PAYMENT_SESSION_STATUS_CREATED' }, routerState: { status: 'created' } }, true, false],
  ['settled', { coinbase: { settled: true, status: 'COMPLETED' } }, false, true],
  ['closed', { coinbase: { settled: false, status: 'DEACTIVATED' } }, false, true],
  ['paid through another order', { coinbase: { settled: false, status: 'ACTIVE' }, routerState: { status: 'paid' } }, false, true],
  ['review', { coinbase: { settled: false, status: 'ACTIVE' }, routerState: 'manual_review' }, false, true],
  ['no invoice', {}, false, false],
  ['down', 'down', false, false],
];
const orderOf = (origin: Json, st: unknown, time: Json, money: Json): Json => ({
  ...origin, status: st, ...time, ...money, source: { chainId: '900', tokenSymbol: 'USDT', amount: '5.12', txHash: null, ...money.source },
});

describe('payment_status: what may be sent', () => {
  beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
  afterEach(() => void vi.useRealTimers());

  it('by id, not a bridge order: only an open unpaid order and an allowed top-up are payable', async () => {
    const count = { deposit: 0, topUp: 0, no: 0 };
    for (const origin of [CHECKOUT, ...OTHERS]) {
      for (const st of STATUSES) for (const time of TIMES) for (const [money, fields, shortOk] of MONEY) for (const [router, answer, open, closed] of origin === CHECKOUT ? ROUTERS : ROUTERS.filter(([name]) => name === 'open link' || name === 'settled')) {
        const what = [origin, st, time, money, router];
        const { p, isError } = await byId(orderOf(origin, st, time, fields), answer);
        expect([what, isError]).toEqual([what, false]);
        const inTime = st === 'payment_unpaid' && time.expiresAt === FUTURE && time.quoteExpiresAt !== PAST;
        if (inTime && shortOk && origin === CHECKOUT && open) {
          count.topUp++;
          expect([what, p.guidance]).toEqual([what, expect.stringMatching(/2\.12 USDT missing\. While the order is open, sending exactly the missing amount .*do NOT send it again/)]);
          expect(p.unsettledPayin).toMatchObject({ canTopUp: true, remaining: '2.12' });
        } else if (inTime && (money === 'none' || money === 'zero') && !closed) {
          count.deposit++;
          expect([what, p.guidance]).toEqual([what, 'Awaiting deposit. If you already sent it, do not send it again. Poll again in about 10 seconds.']);
          expect(p).toMatchObject({ moneyDetected: false, payin: { expected: '5.12' } });
        } else {
          count.no++;
          expectNoPayment(what, p.guidance, p);
          if (!p.moneyDetected) expect([what, p.payin.expected]).toEqual([what, null]);
        }
      }
    }
    // Two times in reach: with and without a price lock. A checkout order: three open invoices, and five readings that do not
    // rule out a deposit. The four other origins: one reading each.
    expect(count.topUp).toBe(2 * 3);
    expect(count.deposit).toBe(2 * 2 * (5 + 4));
    expect(count.no).toBe(16 * 6 * 18 * (ROUTERS.length + 4 * 2) - count.topUp - count.deposit);
  }, 120_000);

  it('by id, one or both marks of a bridge order: never a top-up, whatever upstream allows', async () => {
    const states = new Set<string>();
    for (const origin of BRIDGES) for (const st of STATUSES) for (const time of TIMES) for (const [money, fields] of MONEY) {
      const what = [origin, st, time, money];
      const { p } = await byId(orderOf(origin, st, time, fields), 'down');
      states.add(p.state);
      expect(p).not.toHaveProperty('unsettledPayin');
      if (p.state === 'awaiting_payment') {
        expect([what, st, time.expiresAt, ['none', 'zero'].includes(money)]).toEqual([what, 'payment_unpaid', FUTURE, true]);
        expect(p.guidance).toBe('No payment seen yet. If it was already sent, wait and poll again in about 15 seconds; do not send it twice.');
      } else expectNoPayment(what, p.guidance, p);
    }
    expect([...states].sort()).toEqual(['awaiting_payment', 'bounced', 'completed', 'expired', 'needs_review', 'processing', 'refunded', 'started_unconfirmed', 'unknown']);
  }, 60_000);

  it('by payment link (TRON, TON): no answer asks for money', async () => {
    const ok = (over: Json) => ({ ok: true, pl_id: 'pl_01TEST', ...over });
    const cases: [string, Response, string][] = [
      ['not found', json({ error: 'x' }, 404), 'not_found'],
      ['nothing yet', json(ok({ payin: { confirmed: false } })), 'pending'],
      ['paid', json(ok({ payin: { confirmed: true } })), 'paid'],
      ['review', json(ok({ routerState: { status: 'failed_provider' } })), 'review'],
      ['mismatch', json(ok({ rozoPayment: { amountMismatch: SHORT } })), 'review'],
      ['settled', json(ok({ coinbase: { settled: true, status: 'COMPLETED' } })), 'settled'],
      ['http error', json({ error: 'create a new order' }, 500), ''],
      ['not ok', json({ ok: false }), ''],
      ['another link', json(ok({ pl_id: 'pl_OTHER', payin: { confirmed: false } })), ''],
    ];
    for (const [what, answer, phase] of cases) {
      const { p, isError } = await status({ url: LINK }, () => answer);
      expect([what, isError, p.phase ?? '']).toEqual([what, phase === '', phase]);
      expectNoPayment(what, p.guidance ?? p.error.message, p);
    }
    const session = await status({ url: `https://payments.coinbase.com/payment-sessions/${SESSION_ID}` }, () =>
      json({ ok: true, pl_id: SESSION_ID, coinbase: { settled: true, status: 'PAYMENT_SESSION_STATUS_AUTHORIZED' } }));
    expect(session.p).toMatchObject({ phase: 'pending', settled: false, coinbaseSettled: false });
    expectNoPayment('session', session.p.guidance, session.p);
  });

  it('an order or link that cannot be read: a fixed text, never the upstream message', async () => {
    const upstream = 'expired, please create a new order';
    for (const args of [{ rozoPaymentId: ID }, { url: LINK }]) {
      for (const answer of [() => json({ message: upstream }, 404), () => json({ message: upstream }, 500), () => new Response('x'), () => { throw new TypeError(upstream); }]) {
        const { p } = await status(args, answer);
        const text = p.guidance ?? p.error.message;
        expectNoPayment(args, text, p);
        expect(JSON.stringify(p)).not.toContain(upstream);
      }
    }
  });
});
