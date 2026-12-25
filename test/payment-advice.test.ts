import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleMcp } from '../src/index';
import { INTENTS_BASE, MPP_BASE } from '../src/api';

/**
 * Every branch of payment_status, by id and by link. The whole text of each answer is written out here, so a changed or an
 * added sentence fails: what may be sent is never judged by looking for words.
 */
const NOW = Date.parse('2026-12-25T00:00:00.000Z');
const FUTURE = '2026-12-25T01:00:00.000Z';
const PAST = '2026-12-24T23:00:00.000Z';
const ID = '11111111-2222-3333-4444-555555555555';
const LINK = 'https://payments.coinbase.com/payment-links/pl_01TEST';
const SESSION_ID = 'paymentSession_11111111-2222-3333-4444-555555555555';

const sent = (ref = 'rozoPaymentId') => ` If you already sent funds for this order, do NOT pay again; contact hi@rozo.ai with the ${ref}.`;
const stuck = (ref = 'rozoPaymentId') => ` If you already sent funds for this order, do NOT pay again; contact hi@rozo.ai with the ${ref} if this does not resolve.`;

/** The only two texts that ask for money. */
const DEPOSIT = 'Awaiting deposit. If you already sent it, do not send it again. Poll again in about 10 seconds.';
const TOP_UP =
  'Underpaid: received 3 of 5.12 USDT, 2.12 USDT missing. While the order is open, sending exactly the missing amount once to the same address, network and token completes it. ' +
  'If you already sent the missing amount, do NOT send it again. Once the order has expired, send nothing more and contact hi@rozo.ai with the rozoPaymentId.';

const HANDLED = 'The ROZO team handles it, usually within 24 hours. Do NOT pay again and do not create a new order for this bill.';
const short = (received: string) => `The amount received was short: ${received} of 5.12 USDT. Do NOT send more, do NOT pay again and do not create a new order. Contact hi@rozo.ai with the rozoPaymentId.`;
const DONE = 'Done: the Coinbase invoice is settled.';
const PAID = 'Payment seen, processing. Do NOT pay again; poll again in about 10 seconds.';
const REVIEW = 'The payment needs manual review. Do NOT pay again; contact ROZO support.';
const CLOSED = 'This invoice can no longer be paid. Do not pay this order.';
const SEEN_TEXT = 'Funds were already seen for this order. Do NOT pay again and do not create a replacement order. Contact ROZO support (hi@rozo.ai) with the order id (rozoPaymentId).';
const BOUNCED =
  'Your payment was received but this order could not be completed automatically. Do NOT pay again and do not create a new order for this bill. It is being handled by the ROZO team. ' +
  'If it is not resolved within 1 hour, contact ROZO support and quote the order id (rozoPaymentId): hi@rozo.ai, X https://x.com/ROZOai, Discord https://discord.gg/EfWejgTbuU. You may poll again in about 5 minutes.';
const REFUNDED =
  'This order was not completed and its payment was refunded. Do NOT pay again to its deposit address, and do not create a replacement order until the refund has arrived. ' +
  'If it does not arrive, contact ROZO support (hi@rozo.ai) with the order id (rozoPaymentId).';
const UNREADABLE = 'The amount received for this order could not be read. Do not pay this order, do NOT pay again and do not create a new order. Contact hi@rozo.ai with the rozoPaymentId.';
const LATE = `The payment arrived after the order's time limit. ${HANDLED}`;
const HELD = `The payment arrived and a person needs to check it. ${HANDLED}`;
/** Every answer by id, not a bridge order, after which nothing may be sent. */
const NO_PAYMENT = {
  done: DONE + stuck(),
  doneDiffers: `${DONE} Nothing more to send, although this order itself received a different amount.${stuck()}`,
  seen: SEEN_TEXT + sent(),
  bounced: BOUNCED + sent(),
  refunded: REFUNDED + sent(),
  unreadable: UNREADABLE + sent(),
  short: short('3') + sent(),
  over: `Overpaid: received 6 of 5.12 USDT. ${HANDLED}${sent()}`,
  late: LATE + sent(),
  held: HELD + sent(),
  review: REVIEW + sent(),
  paid: PAID + stuck(),
  closed: CLOSED + sent(),
  expired: 'Expired, no payment seen. Do not pay this order. If nothing was sent, create a fresh order if needed.' + sent(),
  notOpen: 'This order cannot be confirmed as open for payment. Do not pay it now; check again in a minute.' + sent(),
};
/** Every answer of payment_status for an order with a mark of a bridge order, after which nothing may be sent. */
const BRIDGE_AWAITING = 'No payment seen yet. If it was already sent, wait and poll again in about 15 seconds; do not send it twice.';
const BRIDGE_NO_PAYMENT = [
  'Done: the recipient has been paid. Nothing more to send.' + stuck(),
  'Payment received; paying the recipient. Do NOT pay again; poll again in about 15 seconds.' + stuck(),
  'Funds detected. Do NOT pay again; poll again in about 15 seconds.' + stuck(),
  SEEN_TEXT + stuck(),
  NO_PAYMENT.bounced, NO_PAYMENT.refunded, NO_PAYMENT.unreadable, NO_PAYMENT.short, NO_PAYMENT.over, NO_PAYMENT.late, NO_PAYMENT.held,
  'The payment arrived and the payout waits for a check by the ROZO team. Do NOT pay again. Contact hi@rozo.ai with the rozoPaymentId.' + sent(),
  'The expiry of this order could not be read, so do not pay it. If a payment was sent, do NOT pay again. Contact hi@rozo.ai with the rozoPaymentId.' + sent(),
  'Expired, no payment seen. Do not pay this order. If nothing was sent, request a new quote. If you did send funds, contact support with the order id (rozoPaymentId) at hi@rozo.ai and do NOT pay again.' + sent(),
  'A payment was started for this order. If you sent it, do NOT send again; check status again shortly. If you did not send anything, wait until this order expires before requesting a new quote.' + sent(),
  'The state of this order could not be read. Do NOT pay again. Contact hi@rozo.ai with the rozoPaymentId.' + sent(),
];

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

/** The structured fields of an answer after which nothing may be sent. */
function expectNoAmount(what: unknown, p: Json) {
  if (p.unsettledPayin) expect([what, p.unsettledPayin.canTopUp, p.unsettledPayin.remaining]).toEqual([what, false, null]);
  if (!p.moneyDetected) expect([what, p.payin.expected]).toEqual([what, null]);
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
const ACTIVE = { settled: false, status: 'ACTIVE' };
/** What the router read of the same order a moment later. */
const later = (over: Json): Json => ({ coinbase: ACTIVE, rozoPayment: { status: 'payment_unpaid', source: { amount: '5.12' }, ...over } });
/** [name, answer, may a short payment be topped up, may a first deposit be sent]. */
const ROUTERS: [string, Router, boolean, boolean][] = [
  ['open link', { coinbase: ACTIVE }, true, true],
  ['open link, lower case', { coinbase: { settled: false, status: 'active' } }, true, true],
  ['open session', { payin: { confirmed: false }, coinbase: { settled: false, status: 'PAYMENT_SESSION_STATUS_CREATED' }, routerState: { status: 'pending' } }, true, true],
  ['payment confirmed', { payin: { confirmed: true }, coinbase: ACTIVE, routerState: { status: 'pending' } }, false, false],
  ['settled', { coinbase: { settled: true, status: 'COMPLETED' } }, false, false],
  ['session authorized', { coinbase: { settled: true, status: 'PAYMENT_SESSION_STATUS_AUTHORIZED' } }, false, false],
  ['closed', { coinbase: { settled: false, status: 'DEACTIVATED' } }, false, false],
  ['paid through another order', { coinbase: ACTIVE, routerState: { status: 'paid' } }, false, false],
  ['review', { coinbase: ACTIVE, routerState: 'manual_review' }, false, false],
  ['later: unpaid', later({}), true, true],
  ['later: the same short payment', later({ amountMismatch: { ...SHORT, reviewed: false } }), true, false],
  ['later: the rest arrived', later({ status: 'payment_payin_completed', source: { amount: '5.12', confirmedAt: PAST } }), false, false],
  ['later: another amount', later({ amountMismatch: { ...SHORT, receivedAmount: '4', remainingAmount: '1.12' } }), false, false],
  ['later: held', later(HOLD), false, false],
  ['later: expired', later({ status: 'payment_expired' }), false, false],
  ['no invoice', {}, false, true],
  ['down', 'down', false, true],
];
const orderOf = (origin: Json, st: unknown, time: Json, money: Json): Json => ({
  ...origin, status: st, ...time, ...money, source: { chainId: '900', tokenSymbol: 'USDT', amount: '5.12', txHash: null, ...money.source },
});

describe('payment_status: what may be sent', () => {
  beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
  afterEach(() => void vi.useRealTimers());

  it('by id, not a bridge order: only an open unpaid order and an allowed top-up are payable', async () => {
    const none = new Set(Object.values(NO_PAYMENT));
    const texts = new Set<string>();
    const count = { deposit: 0, topUp: 0 };
    for (const origin of [CHECKOUT, ...OTHERS]) {
      for (const st of STATUSES) for (const time of TIMES) for (const [money, fields, shortOk] of MONEY) for (const [router, answer, topUpOk, depositOk] of origin === CHECKOUT ? ROUTERS : ROUTERS.slice(0, 1)) {
        const what = [origin, st, time, money, router];
        const { p, isError } = await byId(orderOf(origin, st, time, fields), answer);
        expect([what, isError]).toEqual([what, false]);
        const inTime = st === 'payment_unpaid' && time.expiresAt === FUTURE && time.quoteExpiresAt !== PAST;
        if (inTime && shortOk && origin === CHECKOUT && topUpOk) {
          count.topUp++;
          expect([what, p.guidance]).toEqual([what, TOP_UP]);
          expect(p.unsettledPayin).toMatchObject({ canTopUp: true, remaining: '2.12' });
        } else if (inTime && (money === 'none' || money === 'zero') && depositOk) {
          count.deposit++;
          expect([what, p.guidance]).toEqual([what, DEPOSIT]);
          expect(p).toMatchObject({ moneyDetected: false, payin: { expected: '5.12' } });
        } else {
          texts.add(p.guidance);
          if (!none.has(p.guidance) && router !== 'later: another amount' && !p.guidance.startsWith('The amount received was short: null')) expect([what, p.guidance]).toEqual([what, 'one of NO_PAYMENT']);
          expectNoAmount(what, p);
        }
      }
    }
    // Two times in reach: with and without a price lock. A checkout order: five answers allow a top-up, six a deposit.
    expect(count).toEqual({ topUp: 2 * 5, deposit: 2 * 2 * (6 + OTHERS.length) });
    expect([...none].filter((t) => !texts.has(t))).toEqual([]);
    expect([...texts].filter((t) => !none.has(t))).toEqual([short('4') + sent()]);
  }, 120_000);

  it('by id: the text of each branch', async () => {
    const at = (over: Json, answer: Router = { coinbase: ACTIVE }): [Json, Router] => [orderOf(CHECKOUT, over.status ?? 'payment_unpaid', { expiresAt: FUTURE, ...over }, over), answer];
    const paid = { payin: { confirmed: true }, coinbase: ACTIVE, routerState: { status: 'pending' } };
    const cases: [string, [Json, Router], string, Json][] = [
      ['open', at({}), DEPOSIT, { moneyDetected: false }],
      ['short', at({ amountMismatch: SHORT }), TOP_UP, { moneyDetected: true }],
      ['short, the router leaves it out', at({ amountMismatch: SHORT }, later({})), TOP_UP, { unsettledPayin: { canTopUp: true, remaining: '2.12' } }],
      ['short, the router writes it differently', at({ amountMismatch: SHORT }, later({ amountMismatch: { ...SHORT, receivedAmount: '3.00', remainingAmount: '2.120' } })), TOP_UP, { unsettledPayin: { canTopUp: true } }],
      ['short, the router has another amount', at({ amountMismatch: SHORT }, later({ amountMismatch: { ...SHORT, receivedAmount: '4', remainingAmount: '1.12' } })), NO_PAYMENT.short, { unsettledPayin: { canTopUp: false, remaining: null } }],
      ['short, the router does not allow it', at({ amountMismatch: SHORT }, later({ amountMismatch: { ...SHORT, canTopUp: false } })), NO_PAYMENT.short, { unsettledPayin: { canTopUp: false, remaining: null } }],
      ['open, the router saw the payment', at({}, paid), NO_PAYMENT.paid, { moneyDetected: true }],
      ['short, the router saw the payment', at({ amountMismatch: SHORT }, paid), NO_PAYMENT.short, { moneyDetected: true }],
      ['open, the router needs a person', at({}, { coinbase: ACTIVE, routerState: { status: 'failed_provider' } }), NO_PAYMENT.review, { moneyDetected: true }],
      ['settled', at({}, { coinbase: { settled: true, status: 'COMPLETED' } }), NO_PAYMENT.done, { coinbaseSettled: true }],
      ['settled, short', at({ amountMismatch: SHORT }, { coinbase: { settled: true, status: 'COMPLETED' } }), NO_PAYMENT.doneDiffers, { coinbaseSettled: true }],
      ['session authorized', at({}, { coinbase: { settled: true, status: 'PAYMENT_SESSION_STATUS_AUTHORIZED' } }), NO_PAYMENT.paid, { coinbaseSettled: false }],
      ['session captured', at({}, { coinbase: { settled: true, status: 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED' } }), NO_PAYMENT.done, { coinbaseSettled: true }],
      ['invoice closed', at({}, { coinbase: { settled: false, status: 'DEACTIVATED' } }), NO_PAYMENT.closed, { moneyDetected: false }],
      ['processing', at({ status: 'payment_payin_completed' }), NO_PAYMENT.paid, { moneyDetected: true }],
      ['bounced', at({ status: 'payment_bounced' }), NO_PAYMENT.bounced, { moneyDetected: true }],
      ['refunded', at({ status: 'payment_refunded' }), NO_PAYMENT.refunded, { moneyDetected: true }],
      ['seen elsewhere', at(SEEN), NO_PAYMENT.seen, { moneyDetected: true }],
      ['seen elsewhere, by the router', at({}, later(SEEN)), NO_PAYMENT.seen, { moneyDetected: true }],
      ['unreadable', at({ source: { amountReceived: 'abc' } }), NO_PAYMENT.unreadable, { moneyDetected: true }],
      ['over', at({ amountMismatch: { ...SHORT, direction: 'overpay', receivedAmount: '6', excessAmount: null } }), NO_PAYMENT.over, { moneyDetected: true }],
      ['late', at({ paymentHold: { kind: 'late_payin' } }), NO_PAYMENT.late, { moneyDetected: true }],
      ['held', at(HOLD), NO_PAYMENT.held, { moneyDetected: true }],
      ['expired', at({ status: 'payment_expired' }), NO_PAYMENT.expired, { moneyDetected: false }],
      ['past its time', at({ expiresAt: PAST }), NO_PAYMENT.expired, { moneyDetected: false }],
      ['past its price lock', at({ quoteExpiresAt: PAST }), NO_PAYMENT.expired, { moneyDetected: false }],
      ['no readable expiry', at({ expiresAt: 'soon' }), NO_PAYMENT.notOpen, { moneyDetected: false }],
    ];
    for (const [what, [order, answer], text, fields] of cases) {
      const { p } = await byId(order, answer);
      expect([what, p.guidance]).toEqual([what, text]);
      expect(p).toMatchObject(fields);
    }
  });

  it('by id, one or both marks of a bridge order: never a top-up, whatever upstream allows', async () => {
    const texts = new Set<string>();
    for (const origin of BRIDGES) for (const st of STATUSES) for (const time of TIMES) for (const [money, fields] of MONEY) {
      const what = [origin, st, time, money];
      const { p } = await byId(orderOf(origin, st, time, fields), 'down');
      expect(p).not.toHaveProperty('unsettledPayin');
      if (st === 'payment_unpaid' && time.expiresAt === FUTURE && ['none', 'zero'].includes(money)) {
        expect([what, p.state, p.guidance]).toEqual([what, 'awaiting_payment', BRIDGE_AWAITING]);
      } else {
        texts.add(p.guidance);
        expectNoAmount(what, p);
      }
    }
    expect([...texts].sort()).toEqual([...BRIDGE_NO_PAYMENT].sort());
  }, 60_000);

  it('by payment link (TRON, TON): no answer asks for money', async () => {
    const ok = (over: Json) => ({ ok: true, pl_id: 'pl_01TEST', ...over });
    const s = sent('linkId');
    const k = stuck('linkId');
    const unavailable = `Payment status is unavailable right now. Do not pay again; retry in a minute.${k}`;
    const pending = `No confirmed payment yet. If you already sent it, wait and poll again in about 30 seconds; do not pay again.${k}`;
    const cases: [string, Response, string, string][] = [
      ['not found', json({ error: 'x' }, 404), 'not_found', `No order or payment is recorded for this link yet. If you just paid, poll again in about 30 seconds; do not pay again.${k}`],
      ['nothing yet', json(ok({ payin: { confirmed: false }, coinbase: ACTIVE })), 'pending', pending],
      ['closed', json(ok({ coinbase: { settled: false, status: 'DEACTIVATED' } })), 'pending', CLOSED + s],
      ['paid', json(ok({ payin: { confirmed: true } })), 'paid', PAID + k],
      ['paid, router state only', json(ok({ routerState: { status: 'payin_seen' } })), 'paid', PAID + k],
      ['review', json(ok({ routerState: { status: 'failed_provider' } })), 'review', REVIEW + s],
      ['short', json(ok({ rozoPayment: { status: 'payment_unpaid', amountMismatch: SHORT } })), 'review', short('3') + s],
      ['held', json(ok({ rozoPayment: { status: 'payment_unpaid', ...HOLD } })), 'review', HELD + s],
      ['seen elsewhere', json(ok({ rozoPayment: { status: 'payment_unpaid', ...SEEN } })), 'review', SEEN_TEXT + s],
      ['bounced', json(ok({ rozoPayment: { status: 'payment_bounced' } })), 'review', BOUNCED + s],
      ['refunded', json(ok({ rozoPayment: { status: 'payment_refunded' } })), 'review', REFUNDED + s],
      ['settled', json(ok({ coinbase: { settled: true, status: 'COMPLETED' } })), 'settled', DONE + k],
      ['http error', json({ error: 'create a new order' }, 500), '', unavailable],
      ['not ok', json({ ok: false }), '', unavailable],
      ['another link', json(ok({ pl_id: 'pl_OTHER', payin: { confirmed: false } })), '', `The status answer is for a different link. Do not pay again; retry in a minute.${k}`],
    ];
    for (const [what, answer, phase, text] of cases) {
      const { p, isError } = await status({ url: LINK }, () => answer);
      expect([what, isError, p.phase ?? '', p.guidance ?? p.error.message]).toEqual([what, phase === '', phase, text]);
    }
    for (const [state, phase, text] of [['AUTHORIZED', 'paid', PAID + k], ['CAPTURE_SUCCEEDED', 'settled', DONE + k]]) {
      const { p } = await status({ url: `https://payments.coinbase.com/payment-sessions/${SESSION_ID}` }, () =>
        json({ ok: true, pl_id: SESSION_ID, coinbase: { settled: true, status: `PAYMENT_SESSION_STATUS_${state}` } }));
      expect(p).toMatchObject({ phase, settled: phase === 'settled', coinbaseSettled: phase === 'settled', guidance: text });
    }
  });

  it('by id and by link agree on every sign of a payment that the router gives', async () => {
    const order = orderOf(CHECKOUT, 'payment_unpaid', { expiresAt: FUTURE }, {});
    for (const [router, answer, , depositOk] of ROUTERS) {
      if (answer === 'down') continue;
      const id = (await byId(order, answer)).p;
      const link = (await status({ url: LINK }, () => json({ ...answer, ok: true, pl_id: 'pl_01TEST' }))).p;
      expect([router, link.settled]).toEqual([router, id.coinbaseSettled]);
      expect([router, link.phase !== 'pending']).toEqual([router, id.moneyDetected]);
      if (!depositOk && id.moneyDetected) expect([router, link.guidance.replace('with the linkId', 'with the rozoPaymentId')]).toEqual([router, id.guidance]);
    }
  });

  it('input that is refused, and an order or link that cannot be read', async () => {
    const e = stuck('rozoPaymentId or payment link');
    const never = () => { throw new Error('no request'); };
    for (const [args, text] of [
      [{ rozoPaymentId: ID, url: LINK }, 'Pass either rozoPaymentId or url, not both.'],
      [{}, 'rozoPaymentId must be a UUID.'],
      [{ rozoPaymentId: 'x' }, 'rozoPaymentId must be a UUID.'],
      [{ url: 'https://evil.example/pl_x' }, 'Only https://payments.coinbase.com links are supported.'],
    ] as const) expect((await status(args, never)).p.error.message).toBe(text + e);

    const upstream = 'expired, please create a new order';
    const down = 'Payment status is unavailable right now. Do not pay again; retry in a minute.';
    const answers: [() => Response, string][] = [
      [() => json({ message: upstream }, 404), `No order was found for this id. Check the id.${stuck()}`],
      [() => json({ message: upstream }, 500), down + stuck()],
      [() => new Response('x'), down + stuck()],
      [() => { throw new TypeError(upstream); }, down + stuck()],
    ];
    for (const [answer, text] of answers) {
      const { p } = await status({ rozoPaymentId: ID }, answer);
      expect(p.error.message).toBe(text);
      expect(JSON.stringify(p)).not.toContain(upstream);
    }
    expect((await status({ url: LINK }, answers[3]![0])).p.error.message).toBe(down + stuck('payment link'));
  });
});
