/**
 * PYUSD (PayPal USD) on Arbitrum and Ethereum. It is in no static table, tool description or server instruction: it
 * exists only for an invoice whose live quote lists it (MPP Router quote-invoice `supportedSources`), and for an order
 * that was already made with it. Pure functions, no reads.
 */
import { toBaseUnits, type SourceRow } from './coins';
import { SUPPORT } from './support';

export const PYUSD = 'PYUSD';
export const PYUSD_DECIMALS = 6;
/** Token contract per chain id. Never taken from a quote or an order. */
export const PYUSD_CONTRACTS: Readonly<Record<string, string>> = Object.freeze({
  '1': '0x6c3ea9036406852006290770bedfcaba0e23a0e8',
  '42161': '0x46850aD61C2B7d64d08c9C754F45254596696984',
});
/** Most one order can take, fees included (equal is accepted), in base units: 200 PYUSD. */
const MAX_RAW = 200_000_000n;

const meta = (quote: any, chainId: string): any => {
  const m = quote?.sourceMeta?.[`${PYUSD}@${chainId}`];
  return m && typeof m === 'object' ? m : {};
};

export function isPyusdSource(chainId: string, token: string): boolean {
  return token === PYUSD && Object.hasOwn(PYUSD_CONTRACTS, chainId);
}

/**
 * The quote lists PYUSD on this chain, with its limit (`max_raw`, base units) and waiting time, and the total is within
 * the limit. A listing without both is not an offer. Integers only.
 */
export function pyusdListed(quote: any, chainId: string, callerPays: string | null): boolean {
  const tokens = quote?.supportedSources?.[chainId];
  if (!Object.hasOwn(PYUSD_CONTRACTS, chainId) || !Array.isArray(tokens) || !tokens.includes(PYUSD)) return false;
  const raw = callerPays === null ? null : toBaseUnits(callerPays, PYUSD_DECIMALS);
  if (raw === null || raw === '0' || BigInt(raw) > MAX_RAW) return false;
  const max = meta(quote, chainId).max_raw;
  if (typeof max !== 'string' || !/^[1-9]\d{0,29}$/.test(max) || pyusdEta(quote, chainId) === null) return false;
  return BigInt(raw) <= BigInt(max);
}

/** Usual seconds until the payment is confirmed, from the quote; null when it gives none. */
export function pyusdEta(quote: any, chainId: string): number | null {
  const s = meta(quote, chainId).eta_seconds;
  return typeof s === 'number' && Number.isFinite(s) && s > 0 && s <= 86_400 ? s : null;
}

/** The offered rows with PYUSD added where this quote lists it; the same array when it lists none. */
export function withPyusd(rows: SourceRow[], quote: any, callerPays: string | null): SourceRow[] {
  if (!rows.some((r) => pyusdListed(quote, r.chainId, callerPays))) return rows;
  return rows.map((r) =>
    pyusdListed(quote, r.chainId, callerPays)
      ? { ...r, tokens: [...r.tokens, PYUSD], decimals: { ...r.decimals, PYUSD: PYUSD_DECIMALS }, tokenContracts: { PYUSD: PYUSD_CONTRACTS[r.chainId]! } }
      : r,
  );
}

export const PYUSD_NOTE =
  'PYUSD (PayPal USD) is open for this invoice on the chains that list it in supportedSources. It always gets its own order and address: an order of this invoice in another coin cannot be switched to PYUSD or from it. ' +
  'The chain must be the one PayPal shows when sending. It takes longer to confirm than USDC (sourceMeta eta_seconds). Never send PYUSD to the address of a USDC or USDT order.';

/** From this long before its expiry a PYUSD order is not to be paid any more: a payment in a later block is not applied. Same as the ROZO pages. */
export const PYUSD_HIDE_BEFORE_EXPIRY_MS = 180_000;
/** Goes with every invitation to pay a PYUSD order. */
export const PYUSD_LATE = 'Send before expiresAt. A payment that arrives late is not applied automatically and needs manual review.';
export const PYUSD_NEARLY_OVER =
  'The time to pay has nearly ended. If PYUSD was already sent, do not send again. Otherwise do not pay this order now; check payment_status.';

const REFUSALS: Record<string, string> = {
  PYUSD_CHAIN_CLOSED: 'PYUSD is not available on this chain right now. Nothing was created. Call quote_invoice again and use a coin from supportedSources.',
  PYUSD_NOT_ELIGIBLE: 'This invoice cannot be paid with PYUSD. Nothing was created. Use another coin from supportedSources.',
  PYUSD_ORDER_LIMIT: 'This invoice is above the PYUSD limit for one order. Nothing was created. Use another coin, or a smaller invoice.',
  PYUSD_DAILY_LIMIT: 'PYUSD payments have reached their limit for now. Nothing was created. Use another coin, or retry later.',
  PYUSD_USDC_UNAVAILABLE: 'PYUSD payments are temporarily unavailable. Nothing was created. Use another coin, or retry later.',
  PYUSD_INVOICE_EXPIRES_TOO_SOON: 'This payment link expires too soon for PYUSD. Nothing was created. Ask for a new payment link, or use another coin.',
  // Only about an order in another coin. A PYUSD order in the way gets `existing`.
  PYUSD_SWITCH_REFUSED:
    'This payment link already has an unpaid order, and an order cannot be switched to or from PYUSD. If that order was already paid, do NOT pay again. Do not send PYUSD to its address. ' +
    'If it was not paid, ask the user, then create an order from a new payment link, or call again after the old order has closed.',
  PYUSD_PAYER_LIMIT: 'Too many unpaid PYUSD orders are open. Nothing was created. Wait for them to expire, or use another coin.',
};

/** The link has a PYUSD order, and a payment may be on its way to it: follow that order, never "make a new link" now. */
const existing = (id: string | null, seen: boolean): string =>
  (seen
    ? 'A payment was seen on the PYUSD order of this payment link. Do NOT pay again. '
    : 'This payment link already has a PYUSD order. It cannot be switched, replaced or paid with this call. Do not send anything now, and do NOT pay again. ') +
  (id ? 'Keep the order id (rozoPaymentId) and call payment_status with it. ' : '') +
  'A new payment link helps only after this order has expired or completed.';
/** The router names an order without saying which coin it is in, and PYUSD is possible. */
const possible = (id: string | null): string =>
  'An order already exists on this payment link, and it may be a PYUSD order. Do NOT pay (again), and do not create a new payment link. ' +
  (id ? 'Call payment_status with the order id (rozoPaymentId).' : `Call payment_status with the order id (rozoPaymentId) of the earlier create_deposit_order answer, or contact ${SUPPORT.email}.`);
const FUNDED = `A payment was found on this order. Do NOT pay again. Contact ${SUPPORT.email} with the order id.`;
const UNREAD = `This payment link already has an order, but its progress could not be read. Do NOT pay (again) and do not create another order. Check payment_status with rozoPaymentId, or retry in a few seconds. If a payment was sent and this stays so, contact ${SUPPORT.email}.`;
const MAYBE =
  'No clear answer: a PYUSD order may exist for this payment link. Do not pay anything yet. Check the status before you retry: payment_status if you have a rozoPaymentId, otherwise quote_invoice to see that the invoice is still unpaid. Then retry with the same chain and token only, which returns the existing order instead of a second one.';

/**
 * What to say when create-invoice failed and PYUSD is on either side: asked for, or the coin of the order in the way.
 * Null for every other create. "Nothing was created" only when the router names no order; the order id is passed on.
 */
export function pyusdCreateFailure(asked: boolean, err: { code: string; message: string; httpStatus: number | null; body: any }): { message: string; extra: Record<string, unknown> } | null {
  const b = err.body && typeof err.body === 'object' ? err.body : {};
  const refusal = Object.hasOwn(REFUSALS, err.code);
  const marked = isPyusdOrder({ source: b.existingOrder?.source, pyusd: b.pyusd });
  const src = b.existingOrder?.source;
  const other = typeof src?.tokenSymbol === 'string' && !marked;
  const maybe = b.pyusdPossible === true && !other;
  if (!asked && !refusal && !marked && !maybe) return null;
  const id = typeof b.rozoPaymentId === 'string' && /^[0-9a-f-]{36}$/i.test(b.rozoPaymentId) ? b.rozoPaymentId : null;
  const exists = id !== null || b.orderExists === true;
  const extra = {
    ...(id ? { rozoPaymentId: id } : {}),
    ...(exists ? { orderExists: true } : {}),
    ...(typeof src?.tokenSymbol === 'string' ? { existingOrder: { tokenSymbol: src.tokenSymbol.slice(0, 12), chainId: String(src.chainId ?? '').slice(0, 12) } } : {}),
    ...(b.pyusd ? { pyusdStage: pyusdStage({ pyusd: b.pyusd }) } : {}),
  };
  const known = err.httpStatus !== null && err.httpStatus >= 400 && err.httpStatus < 500;
  if (!known) return { message: exists ? UNREAD : MAYBE, extra };
  // Money found on an earlier order of the link: a person has to look at it, no wait for an expiry helps.
  if ((marked || maybe) && String(b.reason ?? '').startsWith('previous_order_fund')) return { message: FUNDED, extra };
  if (marked) return { message: existing(id, err.code === 'PAYMENT_DETECTED'), extra };
  // A switch is only refused because of an order. The other codes mean one only when the answer says so, or when PYUSD
  // was not asked for; else nothing was created.
  if (maybe || (refusal && !other && (exists || !asked || err.code === 'PYUSD_SWITCH_REFUSED'))) return { message: possible(id), extra };
  return { message: refusal ? REFUSALS[err.code]! : err.message, extra };
}

// ---------------------------------------------------------------- the order

const STAGES = ['awaiting_payment', 'expired', 'payin_seen', 'confirming', 'sweeping', 'paying_invoice', 'completed', 'needs_review'] as const;
export type PyusdStage = (typeof STAGES)[number];

const PINNED = new Set(Object.values(PYUSD_CONTRACTS).map((a) => a.toLowerCase()));
const hasSymbol = (payment: any): boolean => String(payment?.source?.tokenSymbol ?? '').toUpperCase() === PYUSD;

/** A PYUSD order by any of its marks, the same rule as the router: the symbol, a pinned contract, or a `pyusd` block. */
export const isPyusdOrder = (payment: any): boolean =>
  hasSymbol(payment) || PINNED.has(String(payment?.source?.tokenAddress ?? '').toLowerCase()) || (payment?.pyusd !== undefined && payment?.pyusd !== null);

/**
 * The stage of a PYUSD order; null when it gives none that is known. Intents keeps the payment status unpaid until the
 * payment is collected, so the stage decides. Of two reads the one further along wins.
 */
export function pyusdStage(payment: any, router: any = null): PyusdStage | null {
  let at = -1;
  for (const p of [payment?.pyusd, router?.pyusd]) {
    if (p === undefined || p === null) continue;
    const i = p.exceptionKind ? STAGES.indexOf('needs_review') : STAGES.indexOf(p.stage);
    if (i < 0) return null;
    at = Math.max(at, i);
  }
  return STAGES[at] ?? null;
}

/** Intents says that the order can be paid now, and the router, when it says anything, agrees. Missing is no. */
export const pyusdPayable = (payment: any, router: any = null): boolean => payment?.pyusd?.payable === true && (router?.pyusd?.payable ?? true) === true;

/** Money was seen, or a person has the order. */
export const pyusdTouched = (stage: PyusdStage | null): boolean => stage !== null && stage !== 'awaiting_payment' && stage !== 'expired';

const CHECKING = `Checking the order: do not pay now, and do NOT pay again if you already did. Check payment_status with rozoPaymentId, or retry in a few seconds.`;

/**
 * Why the details of a PYUSD order must not be handed out, or null. Every fact must be stated by the order and fit:
 * coin, chain, pinned contract, address, amount, expected amount, stage and `payable`. A missing one is never assumed.
 */
export function pyusdOrderProblem(payment: any, chainId: string, callerPays: string | null): string | null {
  const s = payment?.source ?? {};
  const p = payment?.pyusd ?? {};
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const no = (why: string) => `${why} ${CHECKING}`;
  if (!hasSymbol(payment) || String(s.chainId ?? '') !== chainId) return no('The order is not a PYUSD order on this chain.');
  if (pyusdStage(payment) !== 'awaiting_payment' || p.exceptionKind) return no('The order does not say that it is waiting for a PYUSD payment.');
  if (!pyusdPayable(payment)) return no('The order does not say that it can be paid now.');
  if (!text(s.tokenAddress)) return no('The order does not name its token contract.');
  if (text(s.tokenAddress).toLowerCase() !== PYUSD_CONTRACTS[chainId]?.toLowerCase()) return no('The order names another token contract.');
  if (!/^0x[0-9a-fA-F]{40}$/.test(text(s.receiverAddress)) || s.receiverMemo) return no('The order has no plain deposit address of its own.');
  const raw = toBaseUnits(text(s.amount), PYUSD_DECIMALS);
  const due = callerPays === null ? null : toBaseUnits(callerPays, PYUSD_DECIMALS);
  if (raw === null || raw === '0' || due === null || p.expectedRaw === undefined || p.expectedRaw === null) return no('The order or the invoice does not state its amount.');
  if (raw !== due || String(p.expectedRaw) !== raw) return no('The order amount does not match the invoice total.');
  return null;
}

type State = 'invoice_settled_elsewhere' | 'awaiting_payment' | 'started_unconfirmed' | 'processing' | 'completed' | 'needs_review' | 'expired' | 'unknown';
const REVIEW = `A person needs to check this PYUSD payment. Do NOT pay again and do not create a new order for this bill. Contact ${SUPPORT.email} with the order id (rozoPaymentId).`;

/**
 * payment_status for a PYUSD order. `problem`: money arrived and did not settle it, or an unreadable amount. A review
 * comes first, also when the invoice was settled another way: this payment still needs a person. Only stage completed is
 * "completed": a settled invoice with an order that saw no money is its own state, neither paid nor to be paid.
 */
export function pyusdState(stage: PyusdStage | null, f: { settled: boolean; problem: boolean; money: boolean; pastExpiry: boolean; nearlyOver: boolean; payable: boolean }): { state: State; guidance: string } {
  if (f.problem || stage === 'needs_review' || (stage === 'expired' && f.money)) return { state: 'needs_review', guidance: REVIEW };
  if (f.settled && !f.money && (stage === 'awaiting_payment' || stage === 'expired')) {
    return { state: 'invoice_settled_elsewhere', guidance: `The invoice is already settled outside this order. Do NOT pay this order. If you already paid it, do NOT pay again; contact ${SUPPORT.email} with the order id (rozoPaymentId).` };
  }
  switch (stage) {
    case 'payin_seen':
    case 'confirming':
      return { state: 'started_unconfirmed', guidance: 'The PYUSD payment was seen and is waiting for network confirmation. This takes longer than USDC (etaSeconds in the create_deposit_order answer). Do NOT pay again; poll again in about 60 seconds.' };
    case 'sweeping':
    case 'paying_invoice':
      return { state: 'processing', guidance: 'The PYUSD payment is confirmed and the invoice is being paid. Do NOT pay again; poll again in about 30 seconds.' };
    case 'completed':
      return { state: 'completed', guidance: 'The PYUSD payment is complete. Do NOT pay again. If the merchant does not show it yet, poll again in about 30 seconds.' };
    case 'expired':
      return { state: 'expired', guidance: 'Expired unfunded. Do not send anything to this order; create a fresh order if needed.' };
    case 'awaiting_payment':
      if (f.money) return { state: 'started_unconfirmed', guidance: 'Funds detected. Do NOT pay again; poll again in about 60 seconds.' };
      if (!f.pastExpiry && !f.payable) return { state: 'awaiting_payment', guidance: `This order cannot be paid right now. ${CHECKING}` };
      if (!f.pastExpiry && f.nearlyOver) return { state: 'awaiting_payment', guidance: PYUSD_NEARLY_OVER };
      return f.pastExpiry
        ? { state: 'awaiting_payment', guidance: 'The time to pay has passed. Do not send anything now. If you already paid, do NOT pay again; poll again in about 60 seconds.' }
        : { state: 'awaiting_payment', guidance: `Awaiting deposit. ${PYUSD_LATE} PYUSD takes longer to confirm than USDC. If you already sent it, do NOT pay again. Poll again in about 60 seconds.` };
    default:
      return { state: 'unknown', guidance: `The progress of this PYUSD order could not be read. Do not pay it now, and do NOT pay again. Poll again in about 60 seconds, or contact ${SUPPORT.email} with the order id (rozoPaymentId).` };
  }
}
