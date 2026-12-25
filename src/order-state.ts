/**
 * What the state of an Intents order means for the payer: the one source of truth for payment_status and the bridge
 * tools. It does not depend on EXPOSE_BRIDGE_TOOLS: an order outlives the flag it was created under.
 */
import { SUPPORT } from './support';

function str(v: unknown, max = 200): string | null {
  return typeof v === 'string' && v ? v.slice(0, max) : typeof v === 'number' ? String(v) : null;
}

/** For orders of other apps only: its loose reading of amounts is kept as it is. Bridge orders use bridgeMoneyDetected. */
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

const HANDLED = 'The money is not lost. The ROZO team handles it, usually within 24 hours. Do NOT pay again and do not create a new order for this bill.';

export function unsettledGuidance(u: NonNullable<ReturnType<typeof unsettledPayin>>): string {
  const unit = u.currency ?? '';
  if (u.kind === 'underpaid') {
    const facts = `Underpaid: received ${u.received} of ${u.expected} ${unit}, ${u.remaining} ${unit} missing.`;
    return u.canTopUp
      ? `${facts} While the order is open, sending exactly the missing amount to the same address, network and token completes it. Otherwise: ${HANDLED}`
      : `${facts} Sending the difference now would not complete it automatically. ${HANDLED}`;
  }
  if (u.kind === 'overpaid') return `Overpaid: received ${u.received} of ${u.expected} ${unit}, ${u.excess} ${unit} extra. ${HANDLED}`;
  if (u.kind === 'late') return `The payment arrived after the order's time limit. ${HANDLED}`;
  return `The payment arrived and a person needs to check it. ${HANDLED}`;
}

// ---------------------------------------------------------------- bridge orders

/** Keyless Intents app of the chat's Scan & Pay: the same price on every surface. */
export const BRIDGE_APP_ID = 'rozoAgent';
/** Start of the orderId that bridge_create_order gives every order. */
export const BRIDGE_ORDER_PREFIX = 'mcp_b_';

/**
 * Was this order made by bridge_create_order? The API returns the appId and orderId it was created with. Another
 * appId is always another order; orderId is optional there. 'unclear' when the appId, or the orderId of an order of the
 * bridge's own app, is not there to read: it may be a bridge order, so it is never told to top up.
 */
export function orderOrigin(o: any): 'bridge' | 'other' | 'unclear' {
  const [appId, orderId] = [o?.appId, o?.orderId];
  if (typeof appId !== 'string' || !appId) return 'unclear';
  if (appId !== BRIDGE_APP_ID) return 'other';
  if (typeof orderId !== 'string' || !orderId) return 'unclear';
  return orderId.startsWith(BRIDGE_ORDER_PREFIX) ? 'bridge' : 'other';
}

export function isBridgeOrder(o: any): boolean {
  return orderOrigin(o) === 'bridge';
}

type State = 'awaiting_payment' | 'started_unconfirmed' | 'processing' | 'completed' | 'expired' | 'bounced' | 'refunded' | 'needs_review' | 'unknown';

const PROCESSING = new Set(['payment_payin_completed', 'payment_bridging', 'payment_payout_started']);
const CONTACT = `Contact ${SUPPORT.email} with the rozoPaymentId.`;

/** Advice for a short payment that must not be topped up. */
export function shortGuidance(u: NonNullable<ReturnType<typeof unsettledPayin>>): string {
  return `The amount received was short: ${u.received} of ${u.expected} ${u.currency ?? ''}. Do NOT send more, do NOT pay again and do not create a new order. ${CONTACT}`;
}

type Amount = { kind: 'absent' } | { kind: 'value'; n: number } | { kind: 'unreadable' };

/** The one reader of amounts of a bridge order, or of an order that may be one. Nothing is coerced: [0] is not 0. */
export function readAmount(v: unknown): Amount {
  if (v === undefined || v === null) return { kind: 'absent' };
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return { kind: 'value', n: v };
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v)) return { kind: 'value', n: Number(v) };
  return { kind: 'unreadable' };
}

/** Every field that says how much arrived. A mismatch without a received amount is unreadable too. */
function receivedAmounts(o: any): Amount[] {
  const { source, amountMismatch } = o ?? {};
  const list = [source?.amountReceived, source?.btc?.receivedSat, source?.btc?.receivedZat, source?.zec?.receivedSat, source?.zec?.receivedZat].map(readAmount);
  if (amountMismatch !== undefined && amountMismatch !== null) {
    const m = readAmount(amountMismatch.receivedAmount);
    list.push(m.kind === 'absent' ? { kind: 'unreadable' } : m);
  }
  return list;
}

const COMPLETED = new Set<unknown>(['payment_payout_completed', 'payment_completed']);
const CLOSED = new Set<unknown>([...COMPLETED, 'payment_bounced', 'payment_refunded']);

/** It cannot be told what arrived on this open order. Decided before anything else that is not a final state. */
export function receivedNeedsReview(o: any): boolean {
  return !CLOSED.has(o?.status) && receivedAmounts(o).some((a) => a.kind === 'unreadable');
}

export const UNREADABLE_RECEIVED_GUIDANCE = `The amount received for this order could not be read. Do not pay this order, do NOT pay again and do not create a new order. ${CONTACT}`;

/** Statuses that say nothing about money by themselves. */
const NO_MONEY_BY_STATUS = new Set<unknown>(['payment_unpaid', 'payment_started', 'payment_expired', 'payment_bounced', 'payment_refunded']);

/**
 * Did money arrive for this bridge order? payment_started alone does not tell: the API looks for early or wrong-chain
 * money on unpaid and expired orders only, so a started order can hold money that no field shows.
 */
export function bridgeMoneyDetected(o: Record<string, any>): boolean {
  return (
    Boolean(o.source?.txHash || o.source?.confirmedAt) ||
    receivedAmounts(o).some((a) => a.kind === 'unreadable' || (a.kind === 'value' && a.n > 0)) ||
    !NO_MONEY_BY_STATUS.has(o.status)
  );
}

/** Time of an expiry, NaN when it is not a readable string. */
export function parseExpiry(v: unknown): number {
  return typeof v === 'string' ? Date.parse(v) : NaN;
}

/** State and advice of an order. Money that arrived is read the same way as in payment_status. */
export function bridgeState(o: Record<string, any>, nowMs: number): { state: State; guidance: string } {
  const status = o.status;
  if (COMPLETED.has(status)) return { state: 'completed', guidance: 'Done: the recipient has been paid. Nothing more to send.' };
  if (status === 'payment_bounced') return { state: 'bounced', guidance: BOUNCED_GUIDANCE };
  if (status === 'payment_refunded') return { state: 'refunded', guidance: REFUNDED_GUIDANCE };
  if (receivedNeedsReview(o)) return { state: 'needs_review', guidance: UNREADABLE_RECEIVED_GUIDANCE };
  if (fundsSeen(o)) return { state: 'processing', guidance: FUNDS_SEEN_GUIDANCE };
  const unsettled = unsettledPayin(o);
  // Never a top-up, also when the API allows one: the deposit address is not validated again here.
  if (unsettled?.kind === 'underpaid') return { state: 'needs_review', guidance: shortGuidance(unsettled) };
  if (unsettled) return { state: 'needs_review', guidance: unsettledGuidance(unsettled) };
  if (status === 'payment_payout_review') {
    return { state: 'needs_review', guidance: `The payment arrived and the payout waits for a check by the ROZO team. The money is safe. Do NOT pay again. ${CONTACT}` };
  }
  if (PROCESSING.has(status)) return { state: 'processing', guidance: 'Payment received; paying the recipient. Do NOT pay again; poll again in about 15 seconds.' };
  if (status === 'payment_unpaid' || status === 'payment_started' || status === 'payment_expired') {
    if (bridgeMoneyDetected(o)) return { state: 'processing', guidance: 'Funds detected. Do NOT pay again; poll again in about 15 seconds.' };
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
        guidance: 'A payment was started for this order. If you already sent it, do NOT send again; check status again shortly. If you have not sent anything, do not pay this order: request a new quote.',
      };
    }
    return { state: 'awaiting_payment', guidance: 'No payment seen yet. If it was already sent, wait and poll again in about 15 seconds; do not send it twice.' };
  }
  return { state: 'unknown', guidance: `The state of this order could not be read. Do NOT pay again. ${CONTACT}` };
}
