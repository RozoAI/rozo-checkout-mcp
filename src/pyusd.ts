/**
 * PYUSD (PayPal USD) on Arbitrum and Ethereum. It is in no static table, tool description or server instruction: it
 * exists only for an invoice whose live quote lists it (MPP Router quote-invoice `supportedSources`), and for an order
 * that was already made with it. Pure functions, no reads.
 */
import { toBaseUnits, type SourceRow } from './coins';
import { BOUNCED_GUIDANCE, FUNDS_SEEN_GUIDANCE, REFUNDED_GUIDANCE, fundsSeen, isBounced, moneyDetected, parseTime, unsettledPayin } from './order-state';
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

/** The link has a PYUSD order, and a payment may be on its way to it: follow that order, nothing else. */
const existing = (id: string | null, seen: boolean): string =>
  (seen
    ? 'A payment was seen on the PYUSD order of this payment link. Do NOT pay again. '
    : 'This payment link already has a PYUSD order. It cannot be switched, replaced or paid with this call. Do not send anything now, and do NOT pay again. ') +
  (id ? 'Keep the order id (rozoPaymentId) and call payment_status with it.' : `Call payment_status with the order id (rozoPaymentId) of the earlier create_deposit_order answer, or contact ${SUPPORT.email}.`);
/** The router names an order without saying which coin it is in, and PYUSD is possible. */
const possible = (id: string | null): string =>
  'An order already exists on this payment link, and it may be a PYUSD order. Do NOT pay (again), and do not create another order. ' +
  (id ? 'Call payment_status with the order id (rozoPaymentId).' : `Call payment_status with the order id (rozoPaymentId) of the earlier create_deposit_order answer, or contact ${SUPPORT.email}.`);
/** TRON / TON asked for, and the status of the link shows a PYUSD order. */
export const PYUSD_IN_THE_WAY = 'This payment link already has an order that is, or may be, a PYUSD order. Do not pay anything else for it, and do NOT pay again if you already did. Check payment_status.';
const FUNDED = `A payment was found on this order. Do NOT pay again. Contact ${SUPPORT.email} with the order id.`;
const UNREAD = `This payment link already has an order, but its progress could not be read. Do NOT pay (again) and do not create another order. Check payment_status with rozoPaymentId, or retry in a few seconds. If a payment was sent and this stays so, contact ${SUPPORT.email}.`;
const MAYBE =
  'No clear answer: a PYUSD order may exist for this payment link. Do not pay anything yet. Check the status before you retry: payment_status if you have a rozoPaymentId, otherwise quote_invoice to see that the invoice is still unpaid. Then retry with the same chain and token only, which returns the existing order instead of a second one.';

const REFUSED =
  'This PYUSD order could not be made. Do not pay anything for it now, and do NOT pay again if you already did. Check payment_status if you have a rozoPaymentId; otherwise call quote_invoice again, or retry in a minute.';
/** PYUSD asked for and the payment link itself is over: used, settled or past its end. */
export const PYUSD_LINK_OVER = 'This payment link cannot be paid now. If you already paid, do NOT pay again; check payment_status.';

/** The only codes that leave the PYUSD path. An upstream code that is not here becomes PYUSD_ORDER_FAILED. */
const CODES = new Set([
  ...Object.keys(REFUSALS), 'ORDER_ALREADY_ACTIVE', 'PAYMENT_DETECTED', 'PAYMENT_EXPIRED', 'INTENTS_API_FAILED', 'SERVICE_UNAVAILABLE', 'RATE_LIMITED', 'LINK_EXPIRES_TOO_SOON',
  'DEPOSIT_INCOMPLETE', 'HTTP_TIMEOUT', 'HTTP_UNREACHABLE', 'HTTP_BAD_JSON',
]);

/**
 * What to say when a create or a read failed and PYUSD is on either side: asked for, or marked in the error body. Null
 * for every other failure, whatever its code is called. The answer is a code of the list above, a text written here and
 * the order id when one is stated without a contradiction: no stage, no text and no other field of the error body. A
 * marked refusal never names another coin or link as the way on. "Nothing was created" only when no order is named.
 * `known`: the id of the order, when the caller has one.
 */
export function pyusdFailureText(asked: boolean, err: { code: string; httpStatus: number | null; body: any }, known: string | null = null): { code: string; message: string; rozoPaymentId: string | null } | null {
  const b = obj(err.body) ?? {};
  const mark = pyusdMark(b);
  const marked = mark === 'order';
  const other = !marked && namesOtherCoin(b.existingOrder?.source);
  const maybe = mark === 'possible' && !other;
  if (!asked && !marked && !maybe) return null;
  const refusal = Object.hasOwn(REFUSALS, err.code);
  const stated = [known, ...carriers([b]).flatMap(statedIds), ...statedIds(obj(b.existingOrder) ?? {})].filter(given);
  const id = soleId(stated);
  const exists = stated.length > 0 || b.orderExists === true || marked || maybe;
  const say = (message: string) => ({ code: CODES.has(err.code) ? err.code : 'PYUSD_ORDER_FAILED', message, rozoPaymentId: id });
  if (err.httpStatus === null || err.httpStatus < 400 || err.httpStatus >= 500) return say(exists ? UNREAD : MAYBE);
  // Money found on an earlier order of the link: a person has to look at it, no wait for an expiry helps.
  if ((marked || maybe) && text(b.reason).startsWith('previous_order_fund')) return say(FUNDED);
  if (marked) return say(existing(id, err.code === 'PAYMENT_DETECTED'));
  // A switch is only refused because of an order. The other codes mean one only when the answer says so.
  if (!other && (exists || err.code === 'PYUSD_SWITCH_REFUSED')) return say(possible(id));
  return say(refusal ? REFUSALS[err.code]! : REFUSED);
}

// ---------------------------------------------------------------- the order

const STAGES = ['awaiting_payment', 'expired', 'payin_seen', 'confirming', 'sweeping', 'paying_invoice', 'completed', 'needs_review'] as const;
export type PyusdStage = (typeof STAGES)[number];

const PINNED = new Set(Object.values(PYUSD_CONTRACTS).map((a) => a.toLowerCase()));
const obj = (v: any): any => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
// Upstream values can be of any type. They are never coerced: an object in a text field must not throw or match.
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
/** Text or a number, as text; '' for everything else. */
const plain = (v: unknown): string => (typeof v === 'number' ? String(v) : text(v));
const orderId = (v: unknown): string | null => (typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v) ? v : null);
/** '' when the source names no coin: missing, empty or not text. */
const symbolOf = (source: any): string => (typeof source?.tokenSymbol === 'string' ? source.tokenSymbol.trim() : '');
const isPyusdCoin = (source: any): boolean => symbolOf(source).toUpperCase() === PYUSD || PINNED.has(text(source?.tokenAddress).toLowerCase());
/** Only a stated symbol names another coin; a missing one says nothing. */
const namesOtherCoin = (source: any): boolean => symbolOf(source) !== '' && !isPyusdCoin(source);

/** The order rows in an answer: an Intents order itself, `rozoPayment` of invoice-status, `raw` of create-invoice. */
const nested = (read: any): any[] => [obj(read?.rozoPayment), obj(read?.raw)].filter(Boolean);
/** Every object of the answers that can carry a mark. */
const carriers = (reads: any[]): any[] => reads.flatMap((r) => (obj(r) ? [r, ...nested(r)] : []));
const given = (v: unknown): boolean => v !== undefined && v !== null;

/**
 * The PYUSD mark in any of these answers (an order, invoice-status, create-invoice, a refusal): 'order' by the symbol, a
 * pinned contract or a `pyusd` block; 'possible' when only the router's `pyusdPossible` says so; null for none.
 */
export function pyusdMark(...reads: any[]): 'order' | 'possible' | null {
  const all = carriers(reads);
  if (all.some((c) => obj(c.pyusd) || isPyusdCoin(c.source) || isPyusdCoin(c.existingOrder?.source))) return 'order';
  return all.some((c) => c.pyusdPossible === true) ? 'possible' : null;
}

/** Every order id that an object states about itself, as given. */
const statedIds = (c: any): unknown[] => [c.id, c.rozoPaymentId, c.rozo_payment_id].filter((v) => given(v) && v !== '');
/** The one id that all of these state; null when they differ, one is no id, or there is none. */
const soleId = (stated: unknown[]): string | null => {
  const id = orderId(text(stated[0]).trim())?.toLowerCase() ?? null;
  return stated.every((v) => text(v).trim().toLowerCase() === id) ? id : null;
};

/**
 * The stage of a PYUSD order; null when no answer gives one, or one gives a stage that is not known. Intents keeps the
 * payment status unpaid until the payment is collected, so the stage decides. Of several the one further along wins.
 */
function stageOf(objects: any[]): PyusdStage | null {
  let at = -1;
  for (const { pyusd: p } of objects) {
    if (!given(p)) continue;
    if (!obj(p)) return null;
    if (!p.exceptionKind && !given(p.stage)) continue;
    const i = STAGES.indexOf(p.exceptionKind ? 'needs_review' : p.stage);
    if (i < 0) return null;
    at = Math.max(at, i);
  }
  return STAGES[at] ?? null;
}

/** Money was seen, or a person has the order. */
const touched = (stage: PyusdStage | null): boolean => stage !== null && stage !== 'awaiting_payment' && stage !== 'expired';

const CHECKING = `We are checking the order: do not pay now, and do NOT pay again if you already did. Check payment_status with rozoPaymentId, or retry in a few seconds.`;
const ALREADY = 'This link already has a funded or in-flight Rozo order. Do NOT pay again; check payment_status.';

/** What create_deposit_order was asked for. `linkExpiryMs`: the end of the payment link; `floorMs`: least time left. */
export interface PyusdAsk {
  chainId: string;
  token: string;
  callerPays: string | null;
  linkExpiryMs: number | null;
  floorMs: number;
}

export interface PyusdDecision {
  rozoPaymentId: string | null;
  /** Which answers state the id of this order. Facts of the other ones are not to be reported; neither when the ids differ. */
  named: { payment: boolean; router: boolean };
  stage: PyusdStage | null;
  /** Null when the payment itself bounced, was refunded or was seen elsewhere: `message` says what to do. */
  state: State | null;
  moneyDetected: boolean;
  /** The order amount, normalized to 6 decimals; null when it cannot be read. */
  amount: string | null;
  /** Error code of a create that gets no deposit; null without an `ask` or with a `deposit`. */
  code: string | null;
  /** The one text about this order: guidance without an `ask`, the refusal with one, '' with a `deposit`. */
  message: string;
  /** The end of the time to pay, for a create. */
  deadlineMs: number | null;
  /** Payment details: only here, and only when every fact holds for the coin and chain of `ask`. */
  deposit: { address: string; amount: string; amountBaseUnits: string; deadlineMs: number } | null;
}

/**
 * The one decision about what may be shown for an order that is, or may be, a PYUSD one: details, or a neutral text, or
 * the sentence of its stage. Null: not such an order, and the general rules apply.
 *   payment  the Intents order, null when only the router was read
 *   router   the router's answer about the same order (invoice-status or create-invoice), null when unread
 *   ask      the coin and chain wanted now; null to report progress only
 *   wanted   the id of the order asked about; null to take the one the router names (a read by payment link)
 * Identity first: two different ids in the answers give the neutral text and nothing else. Stage, address and amount are
 * taken only from objects that state the id of this order; an object without an id can hold a payment back, no more.
 * Completed comes only from stage `completed`, expired only from stage `expired`: never from a settled invoice, a payment
 * status or a clock. A mark on either answer is enough to be held to this; details need the Intents order to state every
 * fact, and no answer may contradict it.
 */
export function pyusdDecision(payment: any, router: any, ask: PyusdAsk | null, now: number, wanted: string | null): PyusdDecision | null {
  const reads = [payment, router];
  const row = obj(payment) ?? nested(router)[0] ?? {};
  const askedPyusd = ask?.token === PYUSD;
  // Asked for PYUSD and the order names no coin at all: it may be one.
  if (!pyusdMark(...reads) && !(askedPyusd && !namesOtherCoin(row.source))) return null;

  const rows = [...(obj(payment) ? [payment] : []), ...nested(router)];
  const all = carriers(reads);
  const ids = [wanted, ...all.flatMap(statedIds)].filter(given);
  const id = soleId(ids);
  if (ids.length && id === null) {
    return {
      rozoPaymentId: null, named: { payment: false, router: false }, stage: null, state: 'unknown', moneyDetected: false, amount: null, deadlineMs: null, deposit: null,
      code: ask && 'DEPOSIT_INCOMPLETE', message: `The answers about this order do not name the same order. ${CHECKING}`,
    };
  }
  const own = all.filter((c) => statedIds(c).length > 0);
  const identified = own.includes(row);
  const stage = stageOf(own);
  const named = { payment: own.includes(payment), router: carriers([router]).some((c) => own.includes(c)) };
  const mine = rows.filter((r) => own.includes(r));
  const moneyOn = (r: any): boolean => fundsSeen(r) || isBounced(r.status) || r.status === 'payment_refunded' || unsettledPayin(r) !== null || moneyDetected(r.source, r.status);
  const routerSettled = router?.coinbase?.settled === true;
  const routerReview = ['manual_review', 'failed_provider'].includes(router?.routerState?.status);
  const routerPaid = router?.payin?.confirmed === true;
  // An answer that does not name the order says nothing about it, but what it shows holds a payment back.
  const held = rows.some((r) => !own.includes(r) && moneyOn(r)) || (!named.router && (routerSettled || routerReview || routerPaid));
  const settled = named.router && routerSettled;
  const seen = mine.some(fundsSeen);
  const bounced = mine.some((r) => isBounced(r.status));
  const refunded = mine.some((r) => r.status === 'payment_refunded');
  // The router holds the order for a person, or has recorded a payment of the invoice itself.
  const problem = mine.some((r) => unsettledPayin(r) !== null) || (named.router && routerReview);
  const money = problem || (named.router && routerPaid && !settled) || mine.some(moneyOn);
  // `payable` is stated by the order, and no answer that speaks of it disagrees.
  const payable = identified && !held && row.pyusd?.payable === true &&
    all.every(({ pyusd: b }) => !given(b) || ((!given(b.payable) || b.payable === true) && (!given(b.stage) || b.stage === 'awaiting_payment')));
  // The earliest end that any object states, the top of the router answer included. None, or one that cannot be read: over.
  const expiries = [row.expiresAt, ...all.map((c) => c.expiresAt).filter(given)].map(parseTime);
  const expiry = expiries.includes(null) ? null : Math.min(...(expiries as number[]));
  const raw = identified ? toBaseUnits(text(row.source?.amount), PYUSD_DECIMALS) : null;
  const amount = raw === null ? null : decimal(raw);
  const facts = { rozoPaymentId: id, named, stage, moneyDetected: money || touched(stage), amount };

  const elsewhere = seen ? FUNDS_SEEN_GUIDANCE : bounced ? BOUNCED_GUIDANCE : refunded ? REFUNDED_GUIDANCE : null;
  const progress: { state: State | null; guidance: string } =
    elsewhere && stage !== 'needs_review'
      ? { state: null, guidance: elsewhere }
      : pyusdState(stage, {
          settled,
          problem,
          money,
          pastExpiry: expiry === null || expiry <= now || rows.some((r) => r.status === 'payment_expired'),
          nearlyOver: expiry !== null && expiry - now <= PYUSD_HIDE_BEFORE_EXPIRY_MS,
          payable,
        });
  if (!ask) return { ...facts, state: progress.state, code: null, message: progress.guidance, deadlineMs: null, deposit: null };

  const deadlineMs = expiry === null ? null : Math.min(expiry, ask.linkExpiryMs ?? expiry);
  const no = (code: string, message: string): PyusdDecision => ({ ...facts, state: progress.state, code, message, deadlineMs, deposit: null });
  if (seen) return no('ORDER_ALREADY_FUNDED', FUNDS_SEEN_GUIDANCE);
  if (facts.moneyDetected) return no('ORDER_ALREADY_FUNDED', ALREADY);
  if (settled || row.status !== 'payment_unpaid' || rows.some((r) => given(r.status) && r.status !== 'payment_unpaid')) return no('ORDER_NOT_PAYABLE', `The order is not open for a payment. ${CHECKING}`);
  if (!askedPyusd || plain(row.source?.chainId) !== ask.chainId) {
    return no('REUSED_SOURCE_MISMATCH', `This payment link already has an order that is, or may be, a PYUSD order, and it is not for the coin and chain asked for now. ${CHECKING}`);
  }
  const why = !identified ? 'The order does not state its id.' : detailsProblem(row, all, stage, payable, raw, ask);
  if (why) return no('DEPOSIT_INCOMPLETE', `${why} ${CHECKING}`);
  if (deadlineMs === null || deadlineMs - now < Math.max(ask.floorMs, PYUSD_HIDE_BEFORE_EXPIRY_MS)) return no('NOT_ENOUGH_TIME', PYUSD_NEARLY_OVER);
  return { ...facts, state: progress.state, code: null, message: '', deadlineMs, deposit: { address: row.source.receiverAddress, amount: amount!, amountBaseUnits: raw!, deadlineMs } };
}

/** Exact decimal text of base units, always 6 decimals. */
const decimal = (raw: string): string => raw.padStart(PYUSD_DECIMALS + 1, '0').replace(/(\d{6})$/, '.$1');

/**
 * Why the details of a PYUSD order must not be handed out, or null. Every fact must be stated by the order and fit:
 * coin, chain, pinned contract, address, amount, expected amount, stage and `payable`. A missing one is never assumed,
 * and one that another answer states differently is not used.
 */
function detailsProblem(row: any, all: any[], stage: PyusdStage | null, payable: boolean, raw: string | null, ask: PyusdAsk): string | null {
  const s = row.source ?? {};
  const contract = PYUSD_CONTRACTS[ask.chainId]?.toLowerCase();
  if (symbolOf(s).toUpperCase() !== PYUSD || !contract) return 'The order is not a PYUSD order on this chain.';
  if (stage !== 'awaiting_payment' || row.pyusd?.stage !== 'awaiting_payment') return 'The order does not say that it is waiting for a PYUSD payment.';
  if (!payable) return 'The order does not say that it can be paid now.';
  if (!text(s.tokenAddress)) return 'The order does not name its token contract.';
  if (text(s.tokenAddress).toLowerCase() !== contract) return 'The order names another token contract.';
  if (!/^0x[0-9a-fA-F]{40}$/.test(text(s.receiverAddress)) || s.receiverMemo) return 'The order has no plain deposit address of its own.';
  const due = ask.callerPays === null ? null : toBaseUnits(ask.callerPays, PYUSD_DECIMALS);
  if (raw === null || raw === '0' || due === null || !given(row.pyusd.expectedRaw)) return 'The order or the invoice does not state its amount.';
  if (raw !== due || plain(row.pyusd.expectedRaw) !== raw) return 'The order amount does not match the invoice total.';
  const fits = (v: unknown, want: string): boolean => !given(v) || plain(v).toLowerCase() === want.toLowerCase();
  const agrees = all.every(({ source: c, pyusd }) =>
    fits(c?.tokenSymbol, PYUSD) && fits(c?.chainId, ask.chainId) && fits(c?.tokenAddress, contract) && fits(c?.receiverAddress, s.receiverAddress) && !c?.receiverMemo &&
    (!given(c?.amount) || toBaseUnits(plain(c.amount), PYUSD_DECIMALS) === raw) && fits(pyusd?.expectedRaw, raw));
  return agrees ? null : 'Two answers about this order differ.';
}

type State = 'invoice_settled_elsewhere' | 'awaiting_payment' | 'started_unconfirmed' | 'processing' | 'completed' | 'needs_review' | 'expired' | 'unknown';
const REVIEW = `A person needs to check this PYUSD payment. Do NOT pay again and do not create a new order for this bill. Contact ${SUPPORT.email} with the order id (rozoPaymentId).`;

/**
 * payment_status for a PYUSD order. `problem`: money arrived and did not settle it, or an unreadable amount. A review
 * comes first, also when the invoice was settled another way: this payment still needs a person. Only stage completed is
 * "completed": a settled invoice with an order that saw no money is its own state, neither paid nor to be paid.
 */
function pyusdState(stage: PyusdStage | null, f: { settled: boolean; problem: boolean; money: boolean; pastExpiry: boolean; nearlyOver: boolean; payable: boolean }): { state: State; guidance: string } {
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
      return { state: 'unknown', guidance: `We are checking this PYUSD order: its progress could not be read. Do not pay it now, and do NOT pay again. Poll again in about 60 seconds, or contact ${SUPPORT.email} with the order id (rozoPaymentId).` };
  }
}
