/**
 * What the state of an Intents order means for the payer: the one source of truth for payment_status and the bridge
 * tools. It does not depend on EXPOSE_BRIDGE_TOOLS: an order outlives the flag it was created under.
 */
import { SUPPORT } from './support';

function str(v: unknown, max = 200): string | null {
  return typeof v === 'string' && v ? v.slice(0, max) : typeof v === 'number' ? String(v) : null;
}

export function moneyDetected(source: any, status: unknown): boolean {
  const received = Number(source?.amountReceived ?? 0);
  return Boolean(
    (source?.txHash && String(source.txHash)) ||
      (source?.confirmedAt && String(source.confirmedAt)) ||
      (Number.isFinite(received) ? received > 0 : source?.amountReceived != null) ||
      (typeof status === 'string' && status !== 'payment_unpaid' && !['payment_expired', 'payment_bounced', 'payment_refunded'].includes(status)),
  );
}

/**
 * Money that reached an order without settling it: amountMismatch (under or over paid) or paymentHold (late, held, or
 * mixed coins), including on-chain BTC and ZEC custody and expired orders (2026-12-16: order 68ac4f84 read "expired
 * unfunded" here although the customer's BTC had arrived).
 */
export function unsettledPayin(payment: any): { kind: 'underpaid' | 'overpaid' | 'late' | 'held'; expected: string | null; received: string | null; remaining: string | null; excess: string | null; currency: string | null; canTopUp: boolean } | null {
  const m = payment?.amountMismatch;
  const none = { expected: null, received: null, remaining: null, excess: null, currency: null, canTopUp: false };
  if (m && typeof m === 'object' && (m.direction === 'underpay' || m.direction === 'overpay')) {
    return {
      kind: m.direction === 'underpay' ? 'underpaid' : 'overpaid',
      expected: str(m.expectedAmount),
      received: str(m.receivedAmount),
      remaining: str(m.remainingAmount),
      excess: str(m.excessAmount),
      currency: str(m.currency),
      canTopUp: m.direction === 'underpay' && m.canTopUp === true,
    };
  }
  const h = payment?.paymentHold;
  if (h && typeof h === 'object') return { kind: h.kind === 'late_payin' ? 'late' : 'held', ...none };
  for (const b of [payment?.source?.btc, payment?.source?.zec]) {
    const got = Number(b?.receivedSat ?? b?.receivedZat ?? 0);
    if (got > 0 && ['underpaid', 'late_review', 'manual_review'].includes(b?.payinState)) return { kind: b.payinState === 'late_review' ? 'late' : 'held', ...none };
  }
  return null;
}

/**
 * Upstream ended the order after the payer's coins arrived without delivering it (for example a slightly short LTC
 * payment). The record can carry no source txHash or received amount, so the status alone decides (2026-12-22: such
 * an order read "Awaiting deposit" here, which invites a second payment).
 */
export function isBounced(status: unknown): boolean {
  return status === 'payment_bounced';
}

export const BOUNCED_GUIDANCE =
  'Your payment was received but this order could not be completed automatically. Do NOT pay again and do not create a new order for this bill. ' +
  'It is being handled by the ROZO team. ' +
  `If it is not resolved within 1 hour, contact ROZO support and quote the order id (rozoPaymentId): ${SUPPORT.email}, X ${SUPPORT.x}, Discord ${SUPPORT.discord}. ` +
  'You may poll again in about 5 minutes.';

/**
 * Intents `earlierPayment: { detected: true, chainId, chainName, confirming? }`: money was seen on an address of an
 * order that still reads payment_unpaid or payment_expired (still confirming, or on another chain or token).
 */
export function fundsSeen(payment: any): boolean {
  return payment?.earlierPayment?.detected === true;
}

export const FUNDS_SEEN_GUIDANCE =
  'Funds were already seen for this order. Do NOT pay again and do not create a replacement order. ' +
  `Contact ROZO support (${SUPPORT.email}) with the order id (rozoPaymentId).`;

export const REFUNDED_GUIDANCE =
  'This order was not completed and its payment was refunded. Do NOT pay again to its deposit address, and do not create a replacement order until the refund has arrived. ' +
  `If it does not arrive, contact ROZO support (${SUPPORT.email}) with the order id (rozoPaymentId).`;

const HANDLED = 'The ROZO team handles it, usually within 24 hours. Do NOT pay again and do not create a new order for this bill.';

/** Money that is over, late or held. An underpaid order is worded by underpaidNoTopUp or checkoutAdvice. */
export function unsettledGuidance(u: NonNullable<ReturnType<typeof unsettledPayin>>): string {
  const unit = u.currency ?? '';
  if (u.kind === 'overpaid') return `Overpaid: received ${u.received} of ${u.expected ?? '?'} ${unit}${u.excess ? `, ${u.excess} ${unit} extra` : ''}. ${HANDLED}`;
  if (u.kind === 'late') return `The payment arrived after the order's time limit. ${HANDLED}`;
  return `The payment arrived and a person needs to check it. ${HANDLED}`;
}

// ---------------------------------------------------------------- bridge orders

/** Keyless Intents app of the chat's Scan & Pay: the same price on every surface. */
export const BRIDGE_APP_ID = 'rozoAgent';
/** Start of the orderId that bridge_create_order gives every order. */
export const BRIDGE_ORDER_PREFIX = 'mcp_b_';

/**
 * Does payment_status read this order by the bridge rules? Either mark is enough, the shared appId or the orderId of
 * bridge_create_order: the other one may be lost, and the bridge rules never ask for a second payment.
 */
export function isBridgeOrder(o: any): boolean {
  return o?.appId === BRIDGE_APP_ID || (typeof o?.orderId === 'string' && o.orderId.startsWith(BRIDGE_ORDER_PREFIX));
}

/**
 * Is this order positively not one of bridge_create_order: another app's, or one of the shared app with another kind of
 * orderId? An appId or orderId that is missing, empty or not a string proves nothing, so it is not enough.
 */
export function isOtherOrder(o: any): boolean {
  if (typeof o?.appId !== 'string' || !o.appId) return false;
  if (o.appId !== BRIDGE_APP_ID) return true;
  return typeof o.orderId === 'string' && o.orderId !== '' && !o.orderId.startsWith(BRIDGE_ORDER_PREFIX);
}

type State = 'awaiting_payment' | 'started_unconfirmed' | 'processing' | 'completed' | 'expired' | 'bounced' | 'refunded' | 'needs_review' | 'unknown';

const PROCESSING = new Set(['payment_payin_completed', 'payment_bridging', 'payment_payout_started']);
const CONTACT = `Contact ${SUPPORT.email} with the rozoPaymentId.`;

/**
 * The one reader of received amounts of a bridge order. Nothing is coerced: [0] is not 0. Zero is decided on the digits,
 * not on a float, so no positive amount is too small to count.
 */
export function readAmount(v: unknown): 'absent' | 'zero' | 'positive' | 'unreadable' {
  if (v === undefined || v === null) return 'absent';
  if (typeof v === 'number') return !Number.isFinite(v) || v < 0 ? 'unreadable' : v === 0 ? 'zero' : 'positive';
  if (typeof v !== 'string' || !/^\d+(\.\d+)?$/.test(v)) return 'unreadable';
  return /[1-9]/.test(v) ? 'positive' : 'zero';
}

/** Every field that says how much arrived. A mismatch without a received amount is unreadable too. */
function receivedAmounts(o: Record<string, any>) {
  const { source, amountMismatch } = o;
  const list = [source?.amountReceived, source?.btc?.receivedSat, source?.btc?.receivedZat, source?.zec?.receivedSat, source?.zec?.receivedZat].map(readAmount);
  if (amountMismatch !== undefined && amountMismatch !== null) {
    const received = readAmount(amountMismatch.receivedAmount);
    list.push(received === 'absent' ? 'unreadable' : received);
  }
  return list;
}

const UNREADABLE_RECEIVED_GUIDANCE = `The amount received for this order could not be read. Do not pay this order, do NOT pay again and do not create a new order. ${CONTACT}`;

/** A pay-in is recorded on the order. payment_started is no record: the API looks for early or wrong-chain money on
 * unpaid and expired orders only, so a started order can hold money that no field shows. */
function payinRecorded(o: Record<string, any>): boolean {
  return Boolean(o.source?.txHash || o.source?.confirmedAt) || receivedAmounts(o).includes('positive');
}

/** Did, or may, money have arrived for this bridge order? The amounts are checked before the general helpers run. */
export function bridgeMoneyDetected(o: Record<string, any>): boolean {
  if (!['payment_unpaid', 'payment_started', 'payment_expired'].includes(o.status)) return true;
  return receivedAmounts(o).includes('unreadable') || payinRecorded(o) || fundsSeen(o) || unsettledPayin(o) !== null;
}

/** Time of an expiry, NaN when it is not a readable string. */
export function parseExpiry(v: unknown): number {
  return typeof v === 'string' ? Date.parse(v) : NaN;
}

/** Never a top-up, also when the API allows one. For a bridge order, and for one that may be one. */
export const underpaidNoTopUp = (u: NonNullable<ReturnType<typeof unsettledPayin>>): string =>
  `The amount received was short: ${u.received} of ${u.expected ?? '?'} ${u.currency ?? ''}. Do NOT send more, do NOT pay again and do not create a new order. ${CONTACT}`;

/** State and advice of an order. Money that arrived is read the same way as in payment_status. */
export function bridgeState(o: Record<string, any>, nowMs: number): { state: State; guidance: string } {
  const status = o.status;
  if (status === 'payment_payout_completed' || status === 'payment_completed') return { state: 'completed', guidance: 'Done: the recipient has been paid. Nothing more to send.' };
  if (status === 'payment_bounced') return { state: 'bounced', guidance: BOUNCED_GUIDANCE };
  if (status === 'payment_refunded') return { state: 'refunded', guidance: REFUNDED_GUIDANCE };
  // Before every other reading: what arrived is not known.
  if (receivedAmounts(o).includes('unreadable')) return { state: 'needs_review', guidance: UNREADABLE_RECEIVED_GUIDANCE };
  if (fundsSeen(o)) return { state: 'processing', guidance: FUNDS_SEEN_GUIDANCE };
  const unsettled = unsettledPayin(o);
  // The deposit address is not validated again here.
  if (unsettled?.kind === 'underpaid') return { state: 'needs_review', guidance: underpaidNoTopUp(unsettled) };
  if (unsettled) return { state: 'needs_review', guidance: unsettledGuidance(unsettled) };
  if (status === 'payment_payout_review') {
    return { state: 'needs_review', guidance: `The payment arrived and the payout waits for a check by the ROZO team. Do NOT pay again. ${CONTACT}` };
  }
  if (PROCESSING.has(status)) return { state: 'processing', guidance: 'Payment received; paying the recipient. Do NOT pay again; poll again in about 15 seconds.' };
  if (status === 'payment_unpaid' || status === 'payment_started' || status === 'payment_expired') {
    if (payinRecorded(o)) return { state: 'processing', guidance: 'Funds detected. Do NOT pay again; poll again in about 15 seconds.' };
    const expiresMs = parseExpiry(o.expiresAt);
    if (status !== 'payment_expired' && !Number.isFinite(expiresMs)) {
      return { state: 'unknown', guidance: `The expiry of this order could not be read, so do not pay it. If a payment was sent, do NOT pay again. ${CONTACT}` };
    }
    if (status === 'payment_expired' || expiresMs <= nowMs) {
      return { state: 'expired', guidance: `Expired, no payment seen. Do not pay this order. If nothing was sent, request a new quote. If you did send funds, contact support with the order id (rozoPaymentId) at ${SUPPORT.email} and do NOT pay again.` };
    }
    if (status === 'payment_started') {
      return {
        state: 'started_unconfirmed',
        guidance: 'A payment was started for this order. If you sent it, do NOT send again; check status again shortly. If you did not send anything, wait until this order expires before requesting a new quote.',
      };
    }
    return { state: 'awaiting_payment', guidance: 'No payment seen yet. If it was already sent, wait and poll again in about 15 seconds; do not send it twice.' };
  }
  return { state: 'unknown', guidance: `The state of this order could not be read. Do NOT pay again. ${CONTACT}` };
}

// ---------------------------------------------------------------- payment_status: what the payer may do now

/**
 * The one way payment_status words an answer after which nothing may be sent. `ref` is what support needs; `settling` is
 * for an order that is done or on its way, where support is only needed when it gets stuck.
 */
export function noPayment(text: string, opts: { ref?: string; settling?: boolean } = {}): string {
  return `${text} If you already sent funds for this order, do NOT pay again; contact ${SUPPORT.email} with the ${opts.ref ?? 'rozoPaymentId'}${opts.settling ? ' if this does not resolve' : ''}.`;
}

/** Intents app of every order that MPP Router creates for a payment link. */
export const CHECKOUT_APP_ID = 'merchant_openrouter';
/** Coinbase states of an invoice that nobody has paid: a payment link, a Payment Session. */
const OPEN_INVOICE = new Set(['ACTIVE', 'PAYMENT_SESSION_STATUS_CREATED']);
/** MPP Router states after a payment for the link was seen, by this order or another one. */
const ROUTER_PAID = new Set([
  'test_settled', 'payin_seen', 'payout_seen', 'provider_paying', 'provider_submitted', 'provider_submitted_ambiguous', 'provider_disabled',
  'paid', 'capture_pending', 'pay_invoice_unknown', 'claimed_by_other_channel',
]);
const ROUTER_REVIEW = new Set(['manual_review', 'failed_provider']);
const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null;

/** Everything two reads say about one order that pays an invoice. payment_status by id and by link both decide on this. */
export interface CheckoutState {
  /** The order from Intents, which has the expiry, the price lock and the app. Null by link: only the router is read. */
  order: Record<string, any> | null;
  /** The order as each read gave it. The router reads it a moment later, so it can already know more. */
  views: Record<string, any>[];
  settled: boolean;
  invoiceStatus: string | null;
  routerState: string | null;
  /** The router says that a payment for the invoice was seen, or needs a person. */
  routerPaid: boolean;
  routerReview: boolean;
}

/** The one reader of both answers. `router` is the MPP Router answer, null when it could not be read. */
export function checkoutState(order: Record<string, any> | null, router: any, linkId = ''): CheckoutState {
  const cb = router?.coinbase;
  const invoiceStatus = str(cb?.status);
  const routerState = str(typeof router?.routerState === 'string' ? router.routerState : router?.routerState?.status);
  // A Payment Session is settled only once captured.
  const session = [linkId, cb?.id, router?.pl_id].some((v) => typeof v === 'string' && v.startsWith('paymentSession_')) || cb?.protocolVersion === 'v3' || (invoiceStatus ?? '').startsWith('PAYMENT_SESSION_');
  const settled = cb?.settled === true && (!session || invoiceStatus === 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED');
  const views = [order, router?.rozoPayment].filter(isObject);
  return {
    order,
    views,
    settled,
    invoiceStatus,
    routerState,
    routerPaid: router?.payin?.confirmed === true || cb?.settled === true || ROUTER_PAID.has(routerState ?? ''),
    // By link a mismatch of any form needs a person: the order itself is not there to say more.
    routerReview: ROUTER_REVIEW.has(routerState ?? '') || (!order && Boolean(router?.rozoPayment?.amountMismatch)),
  };
}

/** Is the order unpaid, with a time limit that can be read and is still ahead? The price lock of a native coin counts too. */
function isOpen(o: Record<string, any>, nowMs: number): boolean {
  return o.status === 'payment_unpaid' && parseExpiry(o.expiresAt) > nowMs && !(parseExpiry(o.quoteExpiresAt) <= nowMs);
}

const invoiceOpen = (s: CheckoutState): boolean => OPEN_INVOICE.has((s.invoiceStatus ?? '').toUpperCase());

/**
 * May the payer send the missing amount? Every condition must be read as true, so an unread invoice, a sign of a payment
 * that is not the short one, or two reads that differ are a no.
 */
function mayTopUp(s: CheckoutState, nowMs: number): boolean {
  const o = s.order;
  if (!o || o.appId !== CHECKOUT_APP_ID || !isOpen(o, nowMs) || !invoiceOpen(s) || s.routerPaid || s.routerReview) return false;
  const short = o.amountMismatch;
  return s.views.every((v) => {
    if (v.status !== 'payment_unpaid' || isBridgeOrder(v) || fundsSeen(v) || v.paymentHold || v.source?.confirmedAt) return false;
    const m = v.amountMismatch;
    // The router may leave the short amount out. When it gives one, it must be the same.
    if (v !== o && (m === undefined || m === null)) return true;
    return (
      m?.direction === 'underpay' && m.canTopUp === true && m.reviewed !== true && readAmount(m.receivedAmount) === 'positive' && readAmount(m.remainingAmount) === 'positive' &&
      Number(m.receivedAmount) === Number(short?.receivedAmount) && Number(m.remainingAmount) === Number(short?.remainingAmount)
    );
  });
}

export interface Advice {
  guidance: string;
  /** What may be sent now. Null is the default: every answer without it goes through noPayment. */
  pay: 'deposit' | 'top_up' | null;
  moneyDetected: boolean;
  phase: 'settled' | 'review' | 'paid' | 'pending';
  unsettled: ReturnType<typeof unsettledPayin>;
}

/** The one decision for an order that is not a bridge order, whichever way it was looked up. */
export function checkoutAdvice(s: CheckoutState, nowMs: number): Advice {
  const { order: o, views } = s;
  const unsettled = views.map(unsettledPayin).find((u) => u !== null) ?? null;
  const has = (status: string) => views.some((v) => v.status === status);
  const seen = views.some(fundsSeen);
  const bounced = views.some((v) => isBounced(v.status));
  const refunded = has('payment_refunded');
  const unreadable = views.some((v) => receivedAmounts(v).includes('unreadable'));
  const money =
    s.routerPaid || s.routerReview || bounced || refunded || seen || unreadable || unsettled !== null || views.some((v) => payinRecorded(v) || moneyDetected(v.source, v.status));
  const no = (phase: Advice['phase'], text: string, settling = false): Advice => ({
    guidance: noPayment(text, { ref: o ? 'rozoPaymentId' : 'linkId', settling }), pay: null, moneyDetected: money, phase, unsettled,
  });

  if (s.settled) return no('settled', `Done: the Coinbase invoice is settled.${unsettled ? ' Nothing more to send, although this order itself received a different amount.' : ''}`, true);
  if (seen) return no('review', FUNDS_SEEN_GUIDANCE);
  if (bounced) return no('review', BOUNCED_GUIDANCE);
  if (refunded) return no('review', REFUNDED_GUIDANCE);
  if (unreadable) return no('review', UNREADABLE_RECEIVED_GUIDANCE);
  if (unsettled?.kind === 'underpaid') {
    if (!mayTopUp(s, nowMs)) return no('review', underpaidNoTopUp(unsettled));
    const unit = unsettled.currency ?? '';
    return {
      guidance:
        `Underpaid: received ${unsettled.received} of ${unsettled.expected ?? '?'} ${unit}, ${unsettled.remaining} ${unit} missing. ` +
        'While the order is open, sending exactly the missing amount once to the same address, network and token completes it. ' +
        `If you already sent the missing amount, do NOT send it again. Once the order has expired, send nothing more and contact ${SUPPORT.email} with the rozoPaymentId.`,
      pay: 'top_up',
      moneyDetected: true,
      phase: 'review',
      unsettled,
    };
  }
  if (unsettled) return no('review', unsettledGuidance(unsettled));
  if (s.routerReview) return no('review', 'The payment needs manual review. Do NOT pay again; contact ROZO support.');
  if (money) return no('paid', 'Payment seen, processing. Do NOT pay again; poll again in about 10 seconds.', true);
  if (s.invoiceStatus !== null && !invoiceOpen(s)) return no('pending', 'This invoice can no longer be paid. Do not pay this order.');
  if (!o) return no('pending', 'No confirmed payment yet. If you already sent it, wait and poll again in about 30 seconds; do not pay again.', true);
  if (has('payment_expired') || (o.status === 'payment_unpaid' && (parseExpiry(o.expiresAt) <= nowMs || parseExpiry(o.quoteExpiresAt) <= nowMs))) {
    return no('pending', 'Expired, no payment seen. Do not pay this order. If nothing was sent, create a fresh order if needed.');
  }
  if (isOpen(o, nowMs)) {
    return { guidance: 'Awaiting deposit. If you already sent it, do not send it again. Poll again in about 10 seconds.', pay: 'deposit', moneyDetected: false, phase: 'pending', unsettled };
  }
  return no('pending', 'This order cannot be confirmed as open for payment. Do not pay it now; check again in a minute.');
}
