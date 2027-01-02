import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { UpstreamError, type Api, type FetchLike } from './api';
import { isBlacklisted } from './blacklist';
import { alphaFailure, alphaOptionFromBody, alphaStatusPhase, canonicalLinkId, capabilityPairs, ALPHA_DECIMALS, type AlphaNetwork } from './alpha';
import {
  ALL_SOURCES,
  ALPHA_SOURCES,
  CHAIN_IDS,
  WEB_ONLY_ROUTES,
  alphaRow,
  type SourceRow,
  NATIVE_MAX_USD,
  NATIVE_MIN_USD_FALLBACK,
  nativeMaxUsdFor,
  liveNativeMaxUsd,
  effectiveNativeMaxUsd,
  capCreditsText,
  capInvoiceText,
  chainName,
  isNativeSource,
  isSupportedSource,
  offeredSources,
  refundAddressRequired,
  NEAR_PILOT_MAX_USD,
  toBaseUnits,
  tokenDecimals,
} from './coins';
import { InputError, assertRozoPaymentId, parseCoinbaseLink, type ParsedLink } from './ids';
import {
  BOUNCED_GUIDANCE,
  FUNDS_SEEN_GUIDANCE,
  REFUNDED_GUIDANCE,
  bridgeMoneyDetected,
  bridgeState,
  fundsSeen,
  hasBridgeMark,
  isBounced,
  isBridgeOrder,
  moneyDetected,
  parseTime,
  underpaidNoTopUp,
  unsettledGuidance,
  unsettledPayin,
} from './order-state';
import { PYUSD_CONTRACTS, PYUSD_DECIMALS, PYUSD_LATE, PYUSD_NOTE, isPyusdSource, pyusdFailureText, pyusdDecision, pyusdEta, pyusdListed, pyusdMark, withPyusd, PYUSD_IN_THE_WAY, PYUSD_LINK_OVER, type PyusdDecision } from './pyusd';
import { SUPPORT, normalizeContactEmail } from './support';
import { paymentOptions } from './payment-options';
import { NOT_FOUND_MESSAGE, findMerchant, listMerchants, loadDirectory, resolveMerchant } from './merchants';

/** Minimum time left on both the Rozo order and the Coinbase link before we hand out a deposit. */
export const MIN_REMAINING_MS = 10 * 60 * 1000;

export interface ToolContext {
  api: Api;
  src: string;
  now?: () => number;
  /** Used to read the public services.json directory. */
  fetchFn?: FetchLike;
}

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function ok(payload: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

function fail(code: string, message: string, extra: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ error: { code, message }, ...extra }, null, 2) }], isError: true };
}

/** An upstream error that is marked as PYUSD never gives its own text, whichever tool met it. */
function fromError(err: unknown): ToolResult {
  if (err instanceof InputError) return fail(err.code, err.message);
  if (err instanceof UpstreamError) return pyusdFailure(false, err) ?? fail(err.code, err.message, { httpStatus: err.httpStatus });
  return fail('INTERNAL', 'Unexpected error.');
}

/**
 * The answer to a failed create or read when PYUSD is asked for, known of the order (`asked` too), or marked in the
 * error; null for every other failure. Nothing of the error body is passed on but an unambiguous order id.
 */
function pyusdFailure(asked: boolean, err: unknown, known: { rozoPaymentId: string } | null = null): ToolResult | null {
  const e = err instanceof UpstreamError ? err : new UpstreamError('', '', null);
  // With a known id the order exists and could not be read, whatever the status of the failure.
  const why = pyusdFailureText(asked, { code: e.code, httpStatus: known ? null : e.httpStatus, body: e.body }, known?.rozoPaymentId);
  return why && fail(why.code, why.message, { httpStatus: e.httpStatus, ...(why.rozoPaymentId ? { rozoPaymentId: why.rozoPaymentId } : {}) });
}

/** The PYUSD decision about an order read by its payment link; null when the answer is for another link. */
function pyusdByLink(body: any, linkId: string, now: number): PyusdDecision | null {
  return typeof body?.pl_id === 'string' && canonicalLinkId(body.pl_id) === canonicalLinkId(linkId) ? pyusdDecision(null, body, null, now, null) : null;
}

function str(v: unknown, max = 200): string | null {
  return typeof v === 'string' && v ? v.slice(0, max) : typeof v === 'number' ? String(v) : null;
}

function mask(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) return null;
  return s.length <= 12 ? s : `${s.slice(0, 6)}...${s.slice(-4)}`;
}

const USDC_DECIMALS = 6;

/** A non-negative integer string of USDC atomic units (6 decimals), else null. */
export function atomicUsdc(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : '';
  if (!/^\d{1,30}$/.test(s)) return null;
  return s.replace(/^0+(?=\d)/, '');
}

/** Exact decimal string for USDC atomic units, always 6 decimals ("10610000" -> "10.610000"). */
export function formatAtomicUsdc(atomic: string): string {
  const padded = atomic.padStart(USDC_DECIMALS + 1, '0');
  return `${padded.slice(0, -USDC_DECIMALS)}.${padded.slice(-USDC_DECIMALS)}`;
}

/**
 * One pricing amount from a quote-invoice response, as [atomic, decimal]. The
 * atomic field (quote.<name>AtomicUsdc) wins; else the top-level decimal
 * (<name>), converted exactly. Never the nested quote.callerPays: that is the
 * upstream invoice face value before the Rozo service fee.
 */
function pricedAmount(quote: any, name: 'callerPays' | 'original' | 'serviceFee'): [string | null, string | null] {
  let atomic = atomicUsdc(quote?.quote?.[`${name}AtomicUsdc`]);
  if (atomic === null) {
    const top = quote?.[name];
    const dec = typeof top === 'number' && Number.isFinite(top) ? String(top) : typeof top === 'string' ? top : '';
    const units = dec ? toBaseUnits(dec, USDC_DECIMALS) : null;
    atomic = units === null ? null : atomicUsdc(units);
  }
  return [atomic, atomic === null ? null : formatAtomicUsdc(atomic)];
}

function feeBpsOf(quote: any): number | null {
  const v = quote?.quote?.feeBps ?? quote?.feeBps;
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 10_000 ? n : null;
}

/** Whitelisted view of a quote-invoice response (mirrors the CLI's snapshotFromQuote). */
export function quoteSnapshot(quote: any) {
  const cb = quote?.coinbasePayment || quote?.paymentLink || null;
  const [callerPaysAtomicUsdc, callerPays] = pricedAmount(quote, 'callerPays');
  const [, original] = pricedAmount(quote, 'original');
  const [, serviceFee] = pricedAmount(quote, 'serviceFee');
  return {
    linkId: str(quote?.linkId ?? quote?.paymentId),
    protocolVersion: str(quote?.protocolVersion),
    merchant: str(quote?.merchant),
    invoiceAmount: str(quote?.invoice?.amount),
    fiat: str(quote?.invoice?.fiat),
    // Total USD the payer is charged: invoice face value plus the Rozo service
    // fee (before bridge/network fees or a native FX spread). null when the
    // quote carries no fee-inclusive amount; the backend then stays the gate.
    callerPays,
    callerPaysAtomicUsdc,
    // Invoice face value as priced by Rozo, the service fee, and its rate.
    original,
    serviceFee,
    feeBps: feeBpsOf(quote),
    coinbase: cb
      ? {
          status: str(cb.status),
          usageCount: cb.usageCount ?? null,
          maxUsage: cb.maxUsage ?? null,
          expiresAt: str(cb.preApprovalExpiry ?? cb.expiresAt),
        }
      : null,
  };
}

/** Same rules as the CLI's derivePayable. */
export function derivePayable(snap: ReturnType<typeof quoteSnapshot>, now: number) {
  const cb = snap.coinbase;
  if (!cb) return { payable: false, code: 'LINK_NO_LONGER_PAYABLE', reason: 'No Coinbase state in the quote.' };
  if (snap.protocolVersion === 'v3' && cb.status && cb.status !== 'PAYMENT_SESSION_STATUS_CREATED') {
    return { payable: false, code: 'LINK_NO_LONGER_PAYABLE', reason: `Payment Session status is ${cb.status}.` };
  }
  if (cb.usageCount !== null && cb.usageCount !== undefined) {
    const max = cb.maxUsage ?? 1;
    if (Number(cb.usageCount) >= Number(max)) {
      return { payable: false, code: 'LINK_NO_LONGER_PAYABLE', reason: `Link already used (${cb.usageCount}/${max}).` };
    }
  }
  const exp = parseTime(cb.expiresAt);
  if (exp === null) return { payable: false, code: 'EXPIRY_UNPARSABLE', reason: 'Coinbase expiry missing or unparsable.' };
  if (exp <= now) return { payable: false, code: 'LINK_NO_LONGER_PAYABLE', reason: 'This payment link has expired.' };
  return { payable: true, code: null, reason: null, expiryMs: exp };
}

function isOffered(offered: readonly { chainId: string; tokens: readonly string[] }[], chainId: string, token: string): boolean {
  return Boolean(offered.find((s) => s.chainId === chainId)?.tokens.includes(token));
}

/** USD minimum for a native coin: the quote's nativeMinUsd, else the built-in floor. */
function nativeMinUsd(quote: any, chainId: string, symbol: string): number {
  const v = Number(quote?.nativeMinUsd?.[chainId]?.[symbol]);
  return Number.isFinite(v) && v > 0 ? v : (NATIVE_MIN_USD_FALLBACK[chainId] ?? 0);
}

const BETA_COINS_NOTE =
  'LTC on Litecoin (chain id "9001"), DOGE on Dogecoin ("9003") and BCH on Bitcoin Cash ("9004") are a Beta, for OpenRouter invoices only. ' +
  'create_deposit_order needs refundAddress: the payer\'s own address on that same coin\'s chain (for example a Litecoin address for LTC), never an exchange deposit address. ' +
  'The order gives a single-use deposit address and an exact coin amount: send it once, before quoteExpiresAt, and never reuse the address. ' +
  'If the conversion cannot complete, or part of the coin is not used, that coin is returned to refundAddress; ROZO holds no wallet for these coins. ' +
  `Each order is capped at $${NEAR_PILOT_MAX_USD} including the service fee (up to ${capCreditsText(NEAR_PILOT_MAX_USD)}, about ${capInvoiceText(NEAR_PILOT_MAX_USD)} of invoice). ` +
  'Typical arrival after sending: LTC about 15 minutes, DOGE about 10 minutes, BCH about 60 minutes.';

const NATIVE_NOTE =
  'Native coins (ETH on Ethereum, Base, Arbitrum; BNB on BNB Chain; POL on Polygon; SOL on Solana) are exact-out like Lightning: ' +
  'the order states the exact coin amount, priced at the current rate plus an FX spread on top of the service fee, and that price holds only until quoteExpiresAt. ' +
  `Native ETH, BNB, SOL and POL take OpenRouter invoices of up to ${capCreditsText(NATIVE_MAX_USD)} (about ${capInvoiceText(NATIVE_MAX_USD)}; refused only above $${NATIVE_MAX_USD} of callerPays, service fee included, so such an invoice always fits; quote_invoice returns the live per-coin cap as nativeMaxUsdBySource). Native ETH on Ethereum needs at least $1, and a native coin is offered only when quote_invoice lists it for that invoice. ` +
  BETA_COINS_NOTE +
  ' ' +
  'ZEC on Zcash is not available through this server: send a payer holding ZEC to https://checkout.rozo.ai/zec. ' +
  'On-chain BTC (the Bitcoin network, Beta) is not available through this server either; the lightning chain id here is Bitcoin Lightning only. Send a payer who wants to pay on-chain to https://checkout.rozo.ai/btc-onchain.';

const TRON_TON_NOTE =
  'USDT and TRX on TRON and USDT on TON go through a dedicated route (route "tron_ton_alpha", the same backend as checkout.rozo.ai/tron and /ton): ' +
  'create_deposit_order returns one exact amount, a receiving address and, on TON when required, a six digit comment, valid until expiresAt. ' +
  'TRON charges 1% with a $0.30 minimum; TON charges 1%; the exact fees come with the order. These orders have no rozoPaymentId: check them with payment_status and the payment link url. ' +
  'Availability can change; quote_invoice reports whether TRON and TON are open for a given invoice.';

/** Ways to pay that are not a coin. */
const OTHER_METHODS = [
  { method: 'UPI', region: 'India', tool: 'upi_create_checkout', note: 'Not a coin. For a payer in India with a UPI app: the tool returns a mugglelink.com checkout page where the payer signs in and pays. Limits and identity checks apply on that page.' },
] as const;

const WEB_ONLY_NOTE = 'webOnlyRoutes lists coins that checkout.rozo.ai (on its own pages) or ROZO chat accepts and this server cannot create orders for: send a payer holding one of them to that page.';

/** Fetch the alpha capability, retrying once: the router answers from a short per-instance cache. */
async function readAlphaCapability(api: Api): Promise<{ checked: boolean; pairs: { network: AlphaNetwork; token: string }[] }> {
  let checked = false;
  for (let i = 0; i < 2; i++) {
    try {
      const r = await api.alphaCapability();
      if (r.ok && r.json && typeof r.json === 'object') {
        checked = true;
        const pairs = capabilityPairs(r.json);
        if (pairs.length) return { checked, pairs };
      }
    } catch {
      // network failure: retry once, then report unchecked
    }
  }
  return { checked, pairs: [] };
}

/** Alpha rows narrowed to what the capability enables; rows with no token left are dropped. */
function enabledAlphaRows(pairs: { network: AlphaNetwork; token: string }[]): SourceRow[] {
  return ALPHA_SOURCES.map((r) => ({ ...r, tokens: r.tokens.filter((t) => pairs.some((p) => p.network === r.network && p.token === t)) })).filter((r) => r.tokens.length > 0);
}

const UPSTREAM_CODE_RE = /^[A-Z0-9_]{1,64}$/;

/**
 * TRON / TON order through the tron-ton-alpha route. Every value shown comes
 * from the router and passes alphaOptionFromBody; anything else is refused.
 */
async function createAlphaOrder(api: Api, now: () => number, link: ParsedLink, r: SourceRow, token: string, emailGiven: boolean): Promise<ToolResult> {
  const net = r.network as AlphaNetwork;
  const base = { linkId: link.linkId, route: 'tron_ton_alpha', support: SUPPORT };
  const inTheWay = (id: string | null, code = 'ORDER_NEEDS_REVIEW', message = PYUSD_IN_THE_WAY) => fail(code, message, { ...base, ...(id ? { rozoPaymentId: id } : {}), doNotPay: true });

  // 1. Never hand out instructions for a link whose payment is already seen
  // (the web page reads status first too). A failed read is not a stop: a
  // fresh link has no status yet, and the router re-checks the link itself.
  try {
    const st = await api.invoiceStatusByLink(link.linkId);
    // A PYUSD mark, in a failed read too: nothing else is to be paid for the link, unless that order ended unpaid.
    if (pyusdMark(st.json)) {
      const order = st.ok ? pyusdByLink(st.json, link.linkId, now()) : null;
      if (order?.state !== 'expired' || alphaStatusPhase(st.json, link.linkId)) return inTheWay(order?.rozoPaymentId ?? null);
    }
    if (st.ok) {
      const phase = alphaStatusPhase(st.json, link.linkId);
      if (phase === 'settled' || phase === 'paid') {
        return fail('ORDER_ALREADY_FUNDED', 'A payment for this link has already been received. Do NOT pay again; check payment_status with this url.', { ...base, phase });
      }
      if (phase === 'review') {
        return fail('ORDER_NEEDS_REVIEW', 'A payment for this link is under review. Do NOT pay again; contact ROZO support.', { ...base, phase });
      }
    }
  } catch {
    // unreachable status: continue, the option route is the gate
  }

  // 2. Create or re-read the order (idempotent per link and coin on the router).
  const res = await api.alphaOption({ url: link.url, network: net, token });
  const t = now();
  // The same decision as for every other address: an answer with a PYUSD mark gives none on TRON or TON.
  const order = res.status === 200 ? pyusdDecision(null, res.json, { chainId: r.chainId, token, callerPays: null, linkExpiryMs: null, floorMs: MIN_REMAINING_MS }, t, null) : null;
  if (order) return inTheWay(order.rozoPaymentId);
  const opt = res.status === 200 ? alphaOptionFromBody(res.json, net, token) : null;
  if (!opt) {
    const raw = res.status === 200 ? 'MALFORMED' : typeof res.json?.code === 'string' ? res.json.code : `HTTP_${res.status}`;
    const upstreamCode = UPSTREAM_CODE_RE.test(raw) ? raw : 'UNKNOWN';
    const pyusd = pyusdFailureText(false, { code: upstreamCode, httpStatus: res.status, body: res.json });
    if (pyusd) return inTheWay(pyusd.rozoPaymentId, pyusd.code, pyusd.message);
    const f = alphaFailure(upstreamCode);
    return fail(f.code, f.message, { ...base, upstreamCode, httpStatus: res.status, doNotPay: f.doNotPay });
  }
  if (opt.linkId !== null && canonicalLinkId(opt.linkId) !== canonicalLinkId(link.linkId)) {
    return fail('DEPOSIT_INCOMPLETE', 'The router answered for a different payment link. Do NOT send anything.', base);
  }
  if (opt.orderState === 'paid') {
    return fail('ORDER_ALREADY_FUNDED', 'This TRON / TON order is already paid. Do NOT pay again; check payment_status with this url.', base);
  }
  if (opt.orderState !== 'open') {
    return fail('ORDER_NEEDS_REVIEW', `This TRON / TON order is "${opt.orderState.slice(0, 32)}", not open. Do NOT pay; contact ROZO support.`, base);
  }
  if (isBlacklisted(opt.address) || isBlacklisted(opt.jetton)) {
    return fail('BLACKLIST_HIT', 'The receiving address matches a known compromised address. Do NOT send anything.', base);
  }

  // 3. Time left, on our clock and on the router's (the deadline is shared by
  // every coin of this link and never renewed).
  let remaining = opt.expiresAtMs - t;
  if (opt.serverTimeMs !== null) remaining = Math.min(remaining, opt.expiresAtMs - opt.serverTimeMs);
  if (opt.expired || remaining <= 0) {
    const f = alphaFailure('ALPHA_ORDER_EXPIRED');
    return fail(f.code, f.message, { ...base, doNotPay: true });
  }
  if (opt.linkExpiresAtMs !== null && opt.linkExpiresAtMs < opt.expiresAtMs) {
    const f = alphaFailure('LINK_EXPIRES_TOO_SOON');
    return fail(f.code, f.message, base);
  }
  if (remaining < MIN_REMAINING_MS) {
    return fail('NOT_ENOUGH_TIME', 'Less than 10 minutes remain on this TRON / TON order and its deadline is never extended. Do not fund it; pay with another coin or ask for a fresh link.', {
      ...base,
      expiresAt: new Date(opt.expiresAtMs).toISOString(),
    });
  }

  const expiresAt = new Date(opt.expiresAtMs).toISOString();
  const memo = opt.memo || null;
  const f = opt.fees;
  const instructions = [
    `Send EXACTLY ${opt.amount} ${token} (${opt.atomic} base units, ${ALPHA_DECIMALS} decimals) on ${r.chain} to deposit.payTo, from your own wallet, before ${expiresAt}. ` +
      'This exact amount identifies the order: do not round it, split it or add to it. If you send from an exchange, make sure its withdrawal fee is not taken out of this amount.',
    net === 'tron'
      ? `TRON uses the address only: no memo. ${token === 'USDT' ? 'Send TRC20 USDT on TRON, not USDT on another network.' : 'Send native TRX.'}`
      : memo
        ? `Put the comment (memo) ${memo} on the transfer exactly as given. Without it the payment cannot be matched. Send USDT (jetton master deposit.tokenContract), not TON coin.`
        : 'This TON address belongs to this order only; no comment is needed. Send USDT (jetton master deposit.tokenContract), not TON coin.',
    'Send one payment only. Never reuse this address, amount or comment for another payment, never send after expiresAt, and do not also pay this link with another coin.',
    f.totalUsd
      ? `Fees: total ${f.totalUsd} USD (invoice ${f.invoiceUsd ?? '?'}, service fee ${f.serviceFeeUsd ?? '?'}, network fee ${f.networkFeeUsd ?? '?'}).`
      : `Fees: ${r.fee ?? 'see the order'} on top of the invoice; the order amount already includes them.`,
    `Then poll payment_status with { "url": "${link.url}" } (TRON / TON orders have no rozoPaymentId).`,
    `If anything goes wrong, contact ROZO: ${SUPPORT.email}, X ${SUPPORT.x}, Discord ${SUPPORT.discord}.`,
  ];

  return ok({
    ...base,
    reused: opt.reused,
    merchant: str(res.json?.merchant),
    deposit: {
      chainId: r.chainId,
      chain: r.chain,
      network: net,
      beta: r.beta === true,
      tokenSymbol: token,
      payTo: opt.address,
      receiverAddress: opt.address,
      memo,
      memoType: memo ? 'text' : null,
      memoRequired: Boolean(memo),
      ...(net === 'ton' ? { addressPerOrder: opt.perOrder, tokenContract: opt.jetton } : {}),
      amount: opt.amount,
      amountUnit: token,
      decimals: ALPHA_DECIMALS,
      amountBaseUnits: opt.atomic,
      native: token === 'TRX',
      exactOut: true,
    },
    fees: f,
    expiresAt,
    contactEmailProvided: false,
    ...(emailGiven ? { contactEmailNote: 'The TRON / TON route does not take a contact email; it was not sent.' } : {}),
    statusCheck: { tool: 'payment_status', arguments: { url: link.url } },
    instructions,
  });
}

/** payment_status for a TRON / TON (or any) order tracked by its Coinbase link. */
async function statusByLink(api: Api, link: ParsedLink, now: number): Promise<ToolResult> {
  const st = await api.invoiceStatusByLink(link.linkId);
  if (!st.ok || st.json?.ok !== true) {
    const unread = pyusdFailure(false, new UpstreamError('', '', null, st.json));
    if (unread) return unread;
  }
  if (st.status === 404) {
    return ok({
      linkId: link.linkId,
      phase: 'not_found',
      guidance: 'No order or payment is recorded for this link yet. If you just paid, poll again in about 30 seconds; do not pay again.',
      support: SUPPORT,
    });
  }
  if (!st.ok || !st.json || typeof st.json !== 'object' || st.json.ok !== true) {
    return fail(`HTTP_${st.status}`, 'Payment status is unavailable right now. Do not pay again; retry in a minute.', { linkId: link.linkId });
  }
  const d = st.json;
  const phase = alphaStatusPhase(d, link.linkId);
  if (typeof d.pl_id !== 'string' || canonicalLinkId(d.pl_id) !== canonicalLinkId(link.linkId)) {
    return fail('STATUS_MISMATCH', 'The status answer is for a different link. Do not pay again; retry in a minute.', { linkId: link.linkId });
  }
  const rp = typeof d.rozo_payment_id === 'string' && /^[0-9a-f-]{36}$/i.test(d.rozo_payment_id) ? d.rozo_payment_id.toLowerCase() : null;
  const pyusd = pyusdByLink(d, link.linkId, now);
  if (pyusd) {
    return ok({
      linkId: link.linkId,
      rozoPaymentId: pyusd.rozoPaymentId,
      // The same fields as for other orders, from the decision: paid and settled only at stage completed.
      phase: pyusd.state === 'completed' ? 'settled' : pyusd.state === 'needs_review' ? 'review' : 'pending',
      settled: pyusd.state === 'completed',
      payinConfirmed: pyusd.state === 'completed',
      ...(pyusd.state ? { state: pyusd.state } : {}),
      pyusdStage: pyusd.stage,
      canTopUp: false,
      moneyDetected: pyusd.moneyDetected,
      coinbaseSettled: pyusd.named.router && d.coinbase ? d.coinbase.settled === true : null,
      support: SUPPORT,
      guidance: pyusd.message,
    });
  }
  return ok({
    linkId: link.linkId,
    rozoPaymentId: rp,
    phase: phase || 'pending',
    settled: phase === 'settled',
    payinConfirmed: d.payin?.confirmed === true,
    coinbaseSettled: d.coinbase ? d.coinbase.settled === true : null,
    coinbaseStatus: str(d.coinbase?.status),
    routerState: str(d.routerState?.status),
    support: SUPPORT,
    guidance:
      phase === 'settled'
        ? 'Done: the Coinbase invoice is settled.'
        : phase === 'review'
          ? 'The payment needs manual review. Do NOT pay again; contact ROZO support.'
          : phase === 'paid'
            ? 'Payment received; settling the invoice. Do NOT pay again; poll again in about 30 seconds.'
            : 'No confirmed payment yet. If you already sent it, wait and poll again in about 30 seconds; do not pay again.',
  });
}

const linkUrlSchema = z
  .string()
  .max(512)
  .describe('Payment link: https://payments.coinbase.com/payment-links/pl_... or https://payments.coinbase.com/payment-sessions/paymentSession_...');

export function registerTools(server: McpServer, ctx: ToolContext): void {
  const now = ctx.now ?? (() => Date.now());
  const fetchFn: FetchLike = ctx.fetchFn ?? ((u, i) => fetch(u, i));

  server.registerTool(
    'supported_coins',
    {
      title: 'Supported coins',
      description:
        'Answers which cryptocurrencies and chains can pay an OpenRouter credit top-up or another AI service invoice through Rozo Checkout: ' +
        'USDC and USDT on Ethereum, BNB Chain, Polygon, Arbitrum and Solana; USDC on Base and Stellar; native ETH (Ethereum, Base, Arbitrum), BNB, POL and SOL; BTC over Lightning; USDT and TRX on TRON, USDT on TON; LTC, DOGE and BCH (Beta, OpenRouter invoices only). ' +
        'Returns each chain id, token symbol and token decimals (TRON and TON rows carry route "tron_ton_alpha", a beta flag and their fee wording; LTC, DOGE and BCH rows carry beta, openRouterOnly, refundAddressRequired and etaSeconds), plus webOnlyRoutes: coins served only on checkout.rozo.ai pages. ' +
        'Static list, needs no payment link and makes no network call; quote_invoice reports which of these a specific invoice accepts. ' +
        NATIVE_NOTE +
        ' ' +
        TRON_TON_NOTE,
      inputSchema: {},
      annotations: { title: 'Supported coins', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => ok({ supportedSources: ALL_SOURCES, webOnlyRoutes: WEB_ONLY_ROUTES, otherMethods: OTHER_METHODS, native: NATIVE_NOTE, tronTon: TRON_TON_NOTE, webOnly: WEB_ONLY_NOTE }),
  );

  server.registerTool(
    'quote_invoice',
    {
      title: 'Quote an AI service invoice',
      description:
        'Answers what a specific OpenRouter top-up or other AI service invoice charges, whether it can still be paid through Rozo Checkout, and which coins can pay it. ' +
        'Takes the payment link URL and returns the merchant, invoice amount, callerPays (the total USD charged: invoice plus the Rozo service fee; also callerPaysAtomicUsdc in 6-decimal units), ' +
        'the breakdown original (invoice face value), serviceFee and feeBps (fee rate in basis points, 100 = 1%), the link expiry, payability and supportedSources: the coins THIS invoice can be paid with. ' +
        'The exact amount to send in a given coin, which adds bridge and network fees, or the FX spread on a native coin, on top of callerPays, comes from create_deposit_order. Offer a native coin (ETH, BNB, POL, SOL, and the Beta LTC, DOGE, BCH) only when it appears in supportedSources. Creates nothing and moves no funds.',
      inputSchema: { url: linkUrlSchema },
      annotations: { title: 'Quote an AI service invoice', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ url }) => {
      try {
        const link = parseCoinbaseLink(url);
        const capP = readAlphaCapability(ctx.api);
        const quote = await ctx.api.quoteInvoice(link.url);
        const snap = quoteSnapshot(quote);
        const p = derivePayable(snap, now());
        const standard = offeredSources(quote?.supportedSources);
        const offered: SourceRow[] = withPyusd(standard, quote, snap.callerPays);
        const cap = await capP;
        const alphaRows = enabledAlphaRows(cap.pairs).filter((r) => !offered.some((o) => o.chainId === r.chainId));
        const tronTon = cap.pairs.length
          ? `Open for this invoice: ${alphaRows.map((r) => `${r.tokens.join(' and ')} on ${r.chain}${r.beta ? ' (Beta)' : ''}`).join('; ')}. ` +
            'create_deposit_order returns the exact amount and fees; the router can still refuse (capacity, limit, link expiry).'
          : cap.checked
            ? 'TRON and TON are not available right now; retry quote_invoice later or pay with another coin.'
            : 'TRON and TON availability could not be checked; they are omitted. Retry quote_invoice later.';
        return ok({
          payable: p.payable,
          ...(p.payable ? {} : { notPayable: { code: p.code, reason: p.reason } }),
          ...snap,
          linkId: snap.linkId ?? link.linkId,
          linkKind: link.kind,
          supportedSources: [...offered, ...alphaRows],
          tronTon,
          ...(offered !== standard ? { pyusd: PYUSD_NOTE } : {}),
          nativeMinUsd: quote?.nativeMinUsd && typeof quote.nativeMinUsd === 'object' ? quote.nativeMinUsd : null,
          // Live from MPP Router quote-invoice when it sends them, else the ORDER_CAP_USD fallback.
          nativeMaxUsd: liveNativeMaxUsd(quote, '8453', 'ETH') ?? NATIVE_MAX_USD,
          nativeMaxUsdPol: liveNativeMaxUsd(quote, '137', 'POL') ?? nativeMaxUsdFor('POL'),
          nativeMaxUsdBySource: quote?.nativeMaxUsd && typeof quote.nativeMaxUsd === 'object' ? quote.nativeMaxUsd : null,
          // Per-coin facts from MPP Router (eta_seconds, refund_address_required, beta, address_single_use), as sent.
          sourceMeta: quote?.sourceMeta && typeof quote.sourceMeta === 'object' ? quote.sourceMeta : null,
          next: p.payable ? 'Call create_deposit_order with this url and the coin you hold.' : null,
        });
      } catch (err) {
        return fromError(err);
      }
    },
  );

  server.registerTool(
    'create_deposit_order',
    {
      title: 'Create a deposit order',
      description:
        'Creates a one-time deposit order; you pay from your own wallet. Returns the deposit address (or Lightning invoice), the exact amount to send (also in base units with the token decimals), any required memo, the expiry and the rozoPaymentId. This server holds no keys and sends nothing. Send exactly the amount, on exactly that chain and token, before expiresAt. An unfunded order simply expires at no cost. ' +
        'For a native coin the result also carries quoteExpiresAt (the end of the price lock, which expiresAt equals): send the exact coin amount before it. ' +
        'For TRON or TON the result carries the receiving address, the exact amount, the TON comment when one is required, the fees and expiresAt, and no rozoPaymentId: track it with payment_status and the url. ' +
        NATIVE_NOTE +
        ' ' +
        TRON_TON_NOTE,
      inputSchema: {
        url: linkUrlSchema,
        chainId: z
          .enum(CHAIN_IDS)
          .describe(
            'Source chain id from supported_coins: "1" Ethereum, "56" BNB Chain, "137" Polygon, "42161" Arbitrum, "900" Solana, "8453" Base, "1500" Stellar, "lightning", "728126428" TRON, "1600" TON, "9001" Litecoin, "9003" Dogecoin, "9004" Bitcoin Cash.',
          ),
        tokenSymbol: z
          .string()
          .min(2)
          .max(8)
          .describe(
            'Token you will pay with: USDC, USDT, BTC (Lightning), the chain native coin ETH (1, 8453, 42161), BNB (56), POL (137), SOL (900), LTC (9001), DOGE (9003), BCH (9004), or USDT / TRX on TRON, USDT on TON.',
          ),
        refundAddress: z
          .string()
          .max(128)
          .optional()
          .describe(
            'Required for LTC, DOGE and BCH, refused for every other coin: the payer\'s own address on that coin\'s chain (Litecoin, Dogecoin or Bitcoin Cash). Any failed or unused coin is returned there. Ask the user for it; never invent one and never use an exchange deposit address.',
          ),
        email: z
          .string()
          .max(320)
          .optional()
          .describe(
            'Optional contact email so ROZO can reach the payer if the payment needs attention. Ask the user once if they are present; never required, omit it if they decline.',
          ),
      },
      annotations: { title: 'Create a deposit order', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ url, chainId, tokenSymbol, email: rawEmail, refundAddress: rawRefund }) => {
      try {
        const email = normalizeContactEmail(rawEmail);
        if (email === undefined) {
          return fail('INVALID_EMAIL', 'email must be a valid email address (name@example.com). It is optional: omit it to continue without one.');
        }
        const token = tokenSymbol.trim().toUpperCase();
        // PYUSD is accepted only when this invoice's quote lists it; otherwise it is as unsupported as any other token.
        const pyusd = isPyusdSource(chainId, token);
        let pyusdQuote: any = null;
        if (pyusd) {
          try {
            const q = await ctx.api.quoteInvoice(parseCoinbaseLink(url).url);
            if (pyusdListed(q, chainId, quoteSnapshot(q).callerPays)) pyusdQuote = q;
          } catch {
            pyusdQuote = null;
          }
        }
        if (!isSupportedSource(chainId, token) && !pyusdQuote) {
          return fail('UNSUPPORTED_SOURCE', `${token} on ${chainName(chainId) ?? chainId} is not supported.`, { supportedSources: ALL_SOURCES });
        }
        // LTC, DOGE, BCH: the payer's refund address is mandatory (MPP Router verifies its checksum).
        const needsRefund = refundAddressRequired(chainId, token);
        const refundAddress = typeof rawRefund === 'string' ? rawRefund.trim() : '';
        if (needsRefund) {
          if (!refundAddress) {
            return fail(
              'REFUND_ADDRESS_REQUIRED',
              `${token} on ${chainName(chainId)} needs refundAddress: the payer's own ${chainName(chainId)} address, where any failed or unused ${token} is returned. Ask the user for it; nothing was created.`,
            );
          }
          if (!/^[A-Za-z0-9:]{20,128}$/.test(refundAddress)) {
            return fail('INVALID_REFUND_ADDRESS', `refundAddress is not a ${chainName(chainId)} address. Nothing was created.`);
          }
          if (isBlacklisted(refundAddress)) {
            return fail('BLACKLIST_HIT', 'refundAddress matches a known compromised address. Use another address of the payer. Nothing was created.');
          }
        } else if (refundAddress) {
          return fail(
            'REFUND_ADDRESS_NOT_APPLICABLE',
            `refundAddress applies only to LTC, DOGE and BCH; ${token} on ${chainName(chainId) ?? chainId} takes none. Remove it and call again. Nothing was created.`,
          );
        }
        const link = parseCoinbaseLink(url);

        // TRON / TON: dedicated route, its own checks.
        const alpha = alphaRow(chainId);
        if (alpha) return await createAlphaOrder(ctx.api, now, link, alpha, token, Boolean(email));

        // 1. fresh quote + payability (same checks as the CLI)
        const quote = pyusdQuote ?? (await ctx.api.quoteInvoice(link.url));
        const snap = quoteSnapshot(quote);
        const p = derivePayable(snap, now());
        if (!p.payable) return fail(p.code!, pyusd ? PYUSD_LINK_OVER : p.reason!);

        // 1b. native coins: offered for this invoice, within the USD limits
        const native = isNativeSource(chainId, token);
        if (native) {
          const offered = withPyusd(offeredSources(quote?.supportedSources), quote, snap.callerPays);
          if (!isOffered(offered, chainId, token)) {
            return fail('NATIVE_NOT_OFFERED', `${token} on ${chainName(chainId)} is not offered for this invoice. Pick a coin from supportedSources.`, {
              supportedSources: offered,
            });
          }
          // The USD limits apply to callerPays (fee included), as on the backend.
          // callerPays missing: the backend stays the gate for the USD limits.
          const usd = snap.callerPays === null ? NaN : Number(snap.callerPays);
          // Live per-coin cap from the quote (MPP Router nativeMaxUsd), else the ORDER_CAP_USD fallback.
          const max = effectiveNativeMaxUsd(quote, chainId, token);
          if (Number.isFinite(usd) && usd > max) {
            const promise = `${token} takes OpenRouter invoices of up to ${capCreditsText(max)} (about ${capInvoiceText(max)})`;
            return fail('NATIVE_OVER_LIMIT', `This invoice is too large for ${token} ($${snap.callerPays} including the service fee); ${promise}. Pay with USDC or USDT.`);
          }
          const min = nativeMinUsd(quote, chainId, token);
          if (Number.isFinite(usd) && usd < min) {
            return fail('NATIVE_UNDER_MINIMUM', `${token} on ${chainName(chainId)} needs at least $${min}; this invoice is $${snap.callerPays} including the service fee. Pay with USDC or USDT.`);
          }
        }

        // 2. create (or reuse) the order through mpprouter
        // A failure is answered from the catch, with a result built here: no field of an upstream answer stands for one.
        let created: any;
        try {
          created = await ctx.api.createInvoice({
            url: link.url,
            chainId,
            tokenSymbol: token,
            quoteReceipt: typeof quote?.quoteReceipt === 'string' ? quote.quoteReceipt : null,
            src: ctx.src,
            email,
            ...(needsRefund ? { refundAddress } : {}),
          });
        } catch (err) {
          return pyusdFailure(pyusd, err) ?? fromError(err);
        }
        const mayBePyusd = pyusd || pyusdMark(created) !== null;
        let rozoPaymentId: string;
        try {
          rozoPaymentId = assertRozoPaymentId(created?.rozoPaymentId);
        } catch (err) {
          // Created, or not: without an id only the payment link can tell.
          return (mayBePyusd ? pyusdFailure(true, new UpstreamError('DEPOSIT_INCOMPLETE', '', null, created)) : null) ?? fromError(err);
        }

        // 3. authoritative deposit details
        let payment: any;
        try {
          payment = await ctx.api.getPayment(rozoPaymentId);
        } catch (err) {
          // The order exists; only its details are unread.
          return pyusdFailure(mayBePyusd, err, { rozoPaymentId }) ?? fromError(err);
        }
        const source = payment?.source ?? {};
        const status = str(payment?.status);
        const base = { rozoPaymentId, reused: Boolean(created?.reused), support: SUPPORT };

        // One reading of the clock for every check of this order.
        const at = now();
        // PYUSD on either side: one decision, and the details come from it alone.
        const order = pyusdDecision(payment, created, { chainId, token, callerPays: snap.callerPays, linkExpiryMs: p.expiryMs ?? null, floorMs: MIN_REMAINING_MS }, at, rozoPaymentId);
        if (order && !order.deposit) {
          return fail(order.code!, order.message, { ...(order.rozoPaymentId ? { rozoPaymentId: order.rozoPaymentId } : {}), support: SUPPORT });
        }
        const details = order?.deposit ?? null;

        if (fundsSeen(payment)) return fail('ORDER_ALREADY_FUNDED', FUNDS_SEEN_GUIDANCE, base);
        if (moneyDetected(source, status) || unsettledPayin(payment)) {
          return fail('ORDER_ALREADY_FUNDED', 'This link already has a funded or in-flight Rozo order. Do NOT pay again; check payment_status.', base);
        }
        if (status !== 'payment_unpaid') {
          return fail('ORDER_NOT_PAYABLE', `Order status is "${status ?? 'unknown'}", not payment_unpaid. Do not fund it.`, base);
        }
        const gotChain = String(source.chainId ?? '');
        const gotToken = String(source.tokenSymbol ?? '').toUpperCase();
        if (!details && (gotChain !== chainId || gotToken !== token)) {
          return fail(
            'REUSED_SOURCE_MISMATCH',
            `An unpaid order for this link already exists for ${gotToken || '?'} on ${chainName(gotChain) ?? (gotChain || '?')}. Pay that coin or wait for it to expire; sending ${token} on ${chainName(chainId)} would likely be lost.`,
            base,
          );
        }

        const lightning = chainId === 'lightning';
        const address = details ? details.address : str(source.receiverAddress, 128);
        const memo = str(source.receiverMemo, 128);
        const bolt11 = str(source.lnInvoice ?? payment?.lnInvoice, 4096);
        const amount = details ? details.amount : str(source.amount, 64);
        if (!amount || !(Number(amount) > 0)) return fail('DEPOSIT_INCOMPLETE', 'The order carries no positive deposit amount.', base);
        if (lightning && !bolt11) return fail('DEPOSIT_INCOMPLETE', 'The Lightning invoice is not ready yet. Retry in a few seconds.', base);
        if (!lightning && !address) return fail('DEPOSIT_INCOMPLETE', 'The order has no deposit address.', base);
        if (chainId === '1500' && !memo) return fail('DEPOSIT_INCOMPLETE', 'A Stellar deposit requires a memo, but none was returned.', base);
        if (isBlacklisted(address)) return fail('BLACKLIST_HIT', 'The deposit address matches a known compromised address. Do NOT send anything.', base);

        // 3b. amount in base units, with the token's on-chain decimals
        const decimals = lightning ? null : details ? PYUSD_DECIMALS : tokenDecimals(chainId, token);
        const amountBaseUnits = details ? details.amountBaseUnits : decimals === null ? null : toBaseUnits(amount, decimals);
        if (native && amountBaseUnits === null) {
          return fail('DEPOSIT_INCOMPLETE', `The order amount ${amount} cannot be expressed in ${token} base units. Do not fund it.`, base);
        }

        // 4. expiry floor on every clock: order, Coinbase link and, for a
        // native coin, the price lock (the order itself stays open longer).
        const intentExp = parseTime(payment?.expiresAt);
        if (intentExp === null) {
          return fail('EXPIRY_UNPARSABLE', 'The order expiry is missing or unparsable; refusing to hand out a deposit address.', base);
        }
        let quoteExp: number | null = null;
        if (native) {
          quoteExp = parseTime(payment?.quoteExpiresAt ?? created?.quoteExpiresAt);
          if (quoteExp === null) {
            return fail('EXPIRY_UNPARSABLE', 'This native order carries no quoteExpiresAt (price lock); refusing to hand out a deposit address.', base);
          }
          if (quoteExp - at < MIN_REMAINING_MS) {
            return fail(
              'QUOTE_EXPIRED',
              'The price lock on this native order has ended or has less than 10 minutes left. Do not fund it: a late payment is valued at the arrival price and may need manual review. Pay with USDC or USDT, or retry later for a fresh order.',
              { ...base, quoteExpiresAt: new Date(quoteExp).toISOString() },
            );
          }
        }
        const deadline = details ? details.deadlineMs : Math.min(intentExp, p.expiryMs ?? Infinity, quoteExp ?? Infinity);
        // With details the decision has checked the time, and a fresh link is never its advice.
        if (!details && (!Number.isFinite(deadline) || deadline - at < MIN_REMAINING_MS)) {
          return fail('NOT_ENOUGH_TIME', 'Less than 10 minutes remain on the order or the Coinbase link. Ask for a fresh link; do not fund this order.', base);
        }
        const deadlineIso = new Date(deadline).toISOString();

        return ok({
          ...base,
          paymentLink: str(created?.paymentLink, 512),
          merchant: snap.merchant,
          invoiceAmount: snap.invoiceAmount,
          fiat: snap.fiat,
          deposit: {
            chainId,
            chain: chainName(chainId),
            tokenSymbol: token,
            payTo: lightning ? bolt11 : address,
            receiverAddress: lightning ? null : address,
            memo,
            memoType: memo ? 'text' : null,
            lnInvoice: lightning ? bolt11 : null,
            amount,
            amountUnit: (details ? token : str(source.amountUnit)) ?? (lightning ? 'sats' : token),
            decimals,
            amountBaseUnits,
            native,
            exactOut: native || lightning,
            ...(details ? { tokenContract: PYUSD_CONTRACTS[chainId], etaSeconds: pyusdEta(quote, chainId), canTopUp: false } : {}),
            ...(needsRefund
              ? { beta: true, refundAddress, addressSingleUse: true, etaSeconds: ALL_SOURCES.find((s) => s.chainId === chainId)?.etaSeconds ?? null }
              : {}),
          },
          expiresAt: deadlineIso,
          ...(native ? { quoteExpiresAt: deadlineIso, priceLockedUntil: deadlineIso } : {}),
          // True only when the email went out with a NEW order: the router never
          // attaches one to a reused order. The address is never echoed.
          contactEmailProvided: Boolean(email) && !base.reused,
          instructions: [
            native
              ? `Send EXACTLY ${amount} ${token} (${amountBaseUnits} base units, ${decimals} decimals) on ${chainName(chainId)} to deposit.payTo, from your own wallet, before ${deadlineIso} (quoteExpiresAt). The price is locked only until then; do not send after it.`
              : 'Send EXACTLY deposit.amount of deposit.tokenSymbol on deposit.chain to deposit.payTo, from your own wallet.',
            memo ? 'Include the memo exactly as given (TEXT memo). Without it the funds will likely be lost.' : 'No memo is used for this deposit.',
            native
              ? 'This is a native coin order: the coin amount includes the service fee plus an FX spread. Pay it from the chain native balance, not a wrapped token.'
              : details
                ? `Send only PYUSD, token contract deposit.tokenContract, in one payment that arrives as exactly ${amount} PYUSD after any fee of the sending app. In PayPal, choose to send to an external wallet and check that it shows the network ${chainName(chainId)}; on another network the payment will not reach this order. PayPal shows its own limits and fees. Never send PYUSD to the address of a USDC or USDT order. PYUSD takes longer to confirm than USDC (deposit.etaSeconds). A wrong amount cannot be topped up: a person checks it.`
                : 'The amount can exceed the invoice: it includes bridge and network fees.',
            ...(details ? [PYUSD_LATE] : []),
            ...(needsRefund
              ? [
                  `Beta: this ${token} deposit address is single use. Send one payment only and never reuse it. If the conversion cannot complete, or part of the coin is not used, that ${token} is returned to the refund address ${refundAddress}. If you send from an exchange, make sure its withdrawal fee is not taken out of the amount.`,
                ]
              : []),
            'Then poll payment_status with rozoPaymentId. Never send a second time for the same order.',
            `If anything goes wrong, contact ROZO: ${SUPPORT.email}, X ${SUPPORT.x}, Discord ${SUPPORT.discord}.`,
          ],
        });
      } catch (err) {
        return fromError(err);
      }
    },
  );

  server.registerTool(
    'payment_status',
    {
      title: 'Payment status',
      description:
        'Check a Rozo order: whether the deposit arrived, bridging/payout progress, and whether the OpenRouter or other AI service invoice settled. ' +
        'Pass rozoPaymentId for orders that have one, or url (the payment link) for TRON / TON orders, which have none. Read-only.',
      inputSchema: {
        rozoPaymentId: z.string().max(64).optional().describe('Order UUID returned by create_deposit_order.'),
        url: linkUrlSchema.optional().describe('Payment link of a TRON / TON order (use instead of rozoPaymentId).'),
      },
      annotations: { title: 'Payment status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ rozoPaymentId, url }) => {
      try {
        if (url !== undefined && rozoPaymentId !== undefined) return fail('INVALID_INPUT', 'Pass either rozoPaymentId or url, not both.');
        if (url !== undefined) return await statusByLink(ctx.api, parseCoinbaseLink(url), now());
        const id = assertRozoPaymentId(rozoPaymentId);
        let payment: any;
        try {
          payment = await ctx.api.getPayment(id);
        } catch (err) {
          return pyusdFailure(false, err, { rozoPaymentId: id }) ?? fromError(err);
        }
        // A bridge order pays a wallet, not an invoice: the bridge rules decide, and they never ask for a top-up.
        // Never a PYUSD order: the bridge does not take that coin.
        const bothMarks = isBridgeOrder(payment) && !pyusdMark(payment);
        const marked = hasBridgeMark(payment);
        let router: any = null;
        try {
          if (!bothMarks) router = await ctx.api.invoiceStatus(id);
        } catch (err) {
          // An order known as PYUSD, or called so by the error, is not reported from one answer alone.
          const unread = pyusdFailure(pyusdMark(payment) !== null, err, { rozoPaymentId: id });
          if (unread) return unread;
          router = null;
        }
        // PYUSD on either answer: one decision gives the state and the text.
        const pyusd = pyusdDecision(payment, router, null, now(), id);
        // Facts are reported only from an answer that states the id of this order.
        if (pyusd && !pyusd.named.payment) payment = null;
        if (pyusd && !pyusd.named.router) router = null;
        const settled = router?.coinbase?.settled === true;
        // With one mark only, an invoice that the router saw paid still counts: the general answer below says so.
        const routerPaid = marked && !settled && router?.payin?.confirmed === true;
        const bridge = !pyusd && (bothMarks || (marked && !settled && !routerPaid)) ? bridgeState(payment, now()) : null;
        const source = payment?.source ?? {};
        const status = str(payment?.status);
        const unsettled = bridge ? null : unsettledPayin(payment);
        // Not positively another app's order (a blank appId says nothing): never ask for the missing amount.
        const noTopUp = unsettled?.kind === 'underpaid' && (marked || typeof payment?.appId !== 'string' || !payment.appId.trim());
        const bounced = isBounced(status);
        const seen = fundsSeen(payment);
        // A refunded order was paid, also when no pay-in is recorded on it.
        const refunded = status === 'payment_refunded';
        const funded = pyusd ? pyusd.moneyDetected : bridge ? bridgeMoneyDetected(payment) : bounced || refunded || seen || routerPaid || unsettled !== null || moneyDetected(source, status);
        return ok({
          rozoPaymentId: id,
          // PYUSD: `state` and `pyusdStage` say it; the raw words of other systems can read as paid or expired too early.
          status: pyusd ? null : status,
          ...(bridge ? { state: bridge.state } : {}),
          ...(pyusd ? { ...(pyusd.state ? { state: pyusd.state } : {}), pyusdStage: pyusd.stage, canTopUp: false } : {}),
          moneyDetected: funded,
          coinbaseSettled: router ? Boolean(settled) : null,
          coinbaseStatus: pyusd ? null : str(router?.coinbase?.status),
          routerState: pyusd ? null : str(typeof router?.routerState === 'string' ? router.routerState : router?.routerState?.status),
          expiresAt: str(payment?.expiresAt),
          // Native orders only: end of the price lock (the order stays open longer).
          quoteExpiresAt: str(payment?.quoteExpiresAt),
          payin: {
            chainId: str(source.chainId),
            tokenSymbol: str(source.tokenSymbol),
            expected: pyusd ? pyusd.amount : bridge?.state === 'started_unconfirmed' ? null : str(source.amount),
            amountUnit: str(source.amountUnit),
            received: str(source.amountReceived),
            txHash: str(source.txHash, 200),
            confirmedAt: str(source.confirmedAt),
            senderAddressMasked: mask(source.senderAddress),
          },
          // A bounced or refunded order is closed upstream, and funds already seen may cover the rest: never advertise a top-up then.
          ...(unsettled ? { unsettledPayin: bounced || refunded || seen || noTopUp || pyusd ? { ...unsettled, canTopUp: false } : unsettled } : {}),
          payout: { txHash: str(payment?.destination?.txHash, 200), confirmedAt: str(payment?.destination?.confirmedAt) },
          support: SUPPORT,
          guidance: bridge
            ? bridge.guidance
            : pyusd
            ? pyusd.message
            : settled
            ? (unsettled
              ? 'Done: the Coinbase invoice is settled. Nothing more to send, although this order itself received a different amount.'
              : 'Done: the Coinbase invoice is settled.') + (seen ? ' Do NOT pay again.' : '')
            : seen
              ? FUNDS_SEEN_GUIDANCE
            : bounced
              ? BOUNCED_GUIDANCE
            : refunded
              ? REFUNDED_GUIDANCE
            : unsettled
              ? (noTopUp ? underpaidNoTopUp(unsettled) : unsettledGuidance(unsettled))
            : funded
              ? 'Funds detected. Do NOT pay again; poll again in about 10 seconds.'
              : status === 'payment_expired'
                ? 'Expired unfunded. Nothing was lost; create a fresh order if needed.'
                : 'Awaiting deposit. Poll again in about 10 seconds.',
        });
      } catch (err) {
        return fromError(err);
      }
    },
  );

  server.registerTool(
    'payment_options',
    {
      title: 'Ways to pay a service with crypto',
      description:
        'Answers whether a service can be paid with the coin and chain the payer holds, then lists the ways to pay it: ROZO Checkout routes (no extra account needed, any listed coin and chain; the payer\'s coin first, otherwise display order) ' +
        'and the service\'s own direct methods where its public pages document them. Each option gives what the payer needs, its fee, minimum and maximum, a source URL and check date, and an estimated total when amount_usd is given. ' +
        'Options are not ranked; values no first-party page states are "unknown". service is any slug, name or domain from the ROZO Checkout directory (default "openrouter"). quote_invoice gives the exact ROZO amount for a real invoice.',
      inputSchema: {
        service: z.string().max(200).optional().describe('Service slug, name or domain from list_crypto_merchants; default "openrouter".'),
        coin: z.string().max(16).optional().describe('Coin the payer holds, e.g. "USDT" or "BTC".'),
        chain: z.string().max(40).optional().describe('Chain the coin is on, e.g. "tron", "solana" or "lightning".'),
        amount_usd: z.number().positive().max(1_000_000).optional().describe('For OpenRouter, USD value of credits wanted; for other services, the invoice amount in USD.'),
      },
      annotations: { title: 'Ways to pay a service with crypto', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ service, coin, chain, amount_usd }) => {
      const d = await loadDirectory(fetchFn, now);
      const match = resolveMerchant(d, service ?? 'openrouter');
      if (match.kind === 'ambiguous') {
        return fail('AMBIGUOUS_SERVICE', 'Several services in the ROZO Checkout directory match this name. Call again with one of the candidates.', { candidates: match.candidates });
      }
      const merchant = match.kind === 'none' ? undefined : match.merchant;
      if (!merchant) {
        return fail('UNKNOWN_SERVICE', `${NOT_FOUND_MESSAGE} Use list_crypto_merchants for the slugs.`);
      }
      return ok({ source: d.source, ...paymentOptions({ merchant, coin: coin?.trim() || undefined, chain: chain?.trim() || undefined, amountUsd: amount_usd }) });
    },
  );

  server.registerTool(
    'list_crypto_merchants',
    {
      title: 'List crypto merchants',
      description:
        'Lists the services in the public ROZO Checkout directory (checkout.rozo.ai/services) and how each is paid with crypto: payVia "this_server" (pay its payment link here) or "web_checkout" (pay on the web page). Optional category filter ("Model provider" or "other"). Reads checkout.rozo.ai/services.json; source says "live" or "snapshot" (bundled copy used when it is unreachable).',
      inputSchema: { category: z.string().max(64).optional().describe('Filter: "Model provider" or "other".') },
      annotations: { title: 'List crypto merchants', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ category }) => ok(listMerchants(await loadDirectory(fetchFn, now), category)),
  );

  server.registerTool(
    'find_crypto_merchant',
    {
      title: 'Find a crypto merchant',
      description:
        'Looks up one service by name, slug, alias or domain in the public ROZO Checkout directory and returns how it is paid with crypto. A partial name (3+ letters) matching exactly one service returns it with matchType "partial"; several matches return candidates. A service not in the directory may still work if it gives a crypto payment link; paste the link into quote_invoice to check. Reads checkout.rozo.ai/services.json; source says "live" or "snapshot".',
      inputSchema: { query: z.string().min(1).max(200).describe('Service name, slug or domain, e.g. "Porkbun" or "porkbun.com".') },
      annotations: { title: 'Find a crypto merchant', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ query }) => ok(findMerchant(await loadDirectory(fetchFn, now), query)),
  );
}
