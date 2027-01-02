/**
 * Bridge tools (optional MCP tools, off by default): bridge_supported, bridge_quote, bridge_create_order,
 * bridge_status. The payer sends USDC or USDT on one chain, the recipient gets an exact amount of USDC on another.
 *
 *   GET  {INTENTS}/payments/supported
 *   POST {INTENTS}/payments?dryrun=true                quote, stores nothing
 *   POST {INTENTS}/payments                            create, same body plus orderId
 *   GET  {INTENTS}/payments/{id}
 *   GET  {INTENTS}/payments/order/{appId}/{orderId}
 *   GET  https://horizon.stellar.org/accounts/{G...}   USDC trustline of a Stellar recipient
 *
 * Networks, tokens, limits, appId and safety rules are those of the rozo.ai chat's Scan & Pay
 * (rozo-checkout-agent docs/scan-pay.md, src/lib/scan-pay/). Fees are never in code: every amount comes from the
 * API and every response is checked against what was asked.
 *
 * One quote, one order. bridge_quote issues a quoteId that carries its expiry and a digest of the quoted values; the
 * upstream orderId is derived from it, and Intents allows one order per orderId. bridge_create_order looks that order
 * up first, so a repeated call returns the same order. The digest is unkeyed: it catches an accidental change between
 * quote and create, not a malicious caller, who could quote any address anyway. The user is protected by seeing the
 * destination, chain and amount and by paying from their own wallet.
 *
 * Intents has no field that binds the source amount of an exactOut order (source.amount is ignored), so the price can
 * still move between the last quote and the create. Such an order is never shown for payment and expires unpaid.
 *
 * Two limits of this server apply to quote and create, before anything is created: the route must be open
 * (bridge-routes.ts), and neither the amount to send (fee included) nor the amount received may be above BRIDGE_MAX_ORDER_USD.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { canonicalAddress, sameAddress, solanaBytes, type AddressFamily } from './address';
import { INTENTS_BASE, UpstreamError, rawRequest, type FetchLike, type RawResponse } from './api';
import { isBlacklisted } from './blacklist';
import type { BridgeRoute } from './bridge-routes';
import { withClientIp, type ClientForward } from './client-ip';
import { BRIDGE_APP_ID, BRIDGE_ORDER_PREFIX, bridgeState, isOtherOrder, parseExpiry } from './order-state';
import { SUPPORT } from './support';

export { BRIDGE_APP_ID, bridgeState };

export const HORIZON_BASE = 'https://horizon.stellar.org';
export const PAY_PAGE = 'https://invoice.rozo.ai/checkout?id=';

interface Chain {
  id: string;
  label: string;
  family: AddressFamily;
  usdc: string;
  usdt?: string;
  /** Decimals of its USDC and USDT where a payer would not expect them (6, and 7 on Stellar). */
  decimals?: number;
}

/** Canonical token contracts, the same table as Scan & Pay (config.ts NETS). */
export const BRIDGE_CHAINS = {
  base: { id: '8453', label: 'Base', family: 'evm', usdc: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' },
  solana: { id: '900', label: 'Solana', family: 'solana', usdc: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', usdt: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' },
  ethereum: { id: '1', label: 'Ethereum', family: 'evm', usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', usdt: '0xdac17f958d2ee523a2206206994597c13d831ec7' },
  arbitrum: { id: '42161', label: 'Arbitrum', family: 'evm', usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', usdt: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9' },
  bnb: { id: '56', label: 'BNB Chain', family: 'evm', usdc: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', usdt: '0x55d398326f99059ff775485246999027b3197955', decimals: 18 },
  polygon: { id: '137', label: 'Polygon', family: 'evm', usdc: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', usdt: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f' },
  hyperevm: { id: '999', label: 'HyperEVM', family: 'evm', usdc: '0xb88339cb7199b77e23db6e890353e22632ba630f' },
  stellar: { id: '1500', label: 'Stellar', family: 'stellar', usdc: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN' },
} as const satisfies Record<string, Chain>;
export type BridgeChain = keyof typeof BRIDGE_CHAINS;
const CHAIN_KEYS = Object.keys(BRIDGE_CHAINS) as [BridgeChain, ...BridgeChain[]];
const chainOf = (k: BridgeChain): Chain => BRIDGE_CHAINS[k];

/** Null and burn addresses. Token contracts of the table above are refused too; the API refuses more. */
const BURN = new Set([
  '0x0000000000000000000000000000000000000000',
  '0x000000000000000000000000000000000000dead',
  '11111111111111111111111111111111',
  '1nc1nerator11111111111111111111111111111111',
  'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
]);
const TOKEN_CONTRACTS = new Set(CHAIN_KEYS.flatMap((k) => [chainOf(k).usdc, chainOf(k).usdt ?? '']).filter(Boolean));

/** Money sent here is lost. The same rule for the recipient and for a deposit address. */
export function isBurnOrToken(family: AddressFamily, address: string): boolean {
  const key = family === 'evm' ? address.toLowerCase() : address;
  return BURN.has(key) || TOKEN_CONTRACTS.has(key);
}

/** The mint of wrapped SOL: a token contract like those of the table, but SOL has no address there. */
const WRAPPED_SOL = 'So11111111111111111111111111111111111111112';
/** isBurnOrToken and the wrapped SOL mint. Use this one before money can be sent to an address. */
export const isLostDestination = (family: AddressFamily, address: string): boolean => isBurnOrToken(family, address) || address === WRAPPED_SOL;
const LOST_DESTINATION = 'destinationAddress is a burn address or a token contract, not a wallet. Money sent there is lost.';

/** What the recipient can get, in micro USDC (Scan & Pay SCAN_MIN_MICROS, SCAN_MAX_MICROS): 0.01 to 10,000. */
export const BRIDGE_MIN_MICROS = 10_000n;
export const BRIDGE_MAX_MICROS = 10_000_000_000n;
/** A quote can be ordered for this long (Scan & Pay SCAN_QUOTE_TTL_MS). */
export const BRIDGE_QUOTE_TTL_MS = 5 * 60_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const QUOTE_ID_RE = /^bq1_([0-9a-z]{8,9})_([0-9a-f]{32})_([0-9a-f]{32})$/;

const NO_MEMO = 'No memo is sent to the recipient. If the recipient is an exchange that needs a memo, do not continue.';
const DESTINATION_LIMIT =
  'The server refuses malformed, known compromised and burn addresses and the USDC and USDT contracts it uses, nothing more: the user must double check the destination; a wrong address cannot be recovered.';
const CHECK_ADDRESSES =
  'Before confirming, the user compares the recipient address character by character with the one they were given; before paying, the deposit address in their wallet with the one returned.';
const MANUAL_HANDLING = `Underpayment, a payment in the wrong asset and refunds are handled manually by support (${SUPPORT.email}).`;
const DO_NOT_REPEAT = 'Do NOT pay and do not create another order for this request.';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function ok(payload: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

function fail(code: string, message: string, extra: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ error: { code, message }, ...extra }, null, 2) }], isError: true };
}

/** A refusal with a fixed text. Upstream messages are never put in one. */
class BridgeError extends Error {
  constructor(public code: string, message: string, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

function fromError(err: unknown): ToolResult {
  if (err instanceof BridgeError) return fail(err.code, err.message, err.extra);
  return fail('INTERNAL', 'Unexpected error.');
}

function str(v: unknown, max = 128): string | null {
  return typeof v === 'string' && v ? v.slice(0, max) : typeof v === 'number' ? String(v) : null;
}

const obj = (v: unknown): Record<string, any> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {});

// ---------------------------------------------------------------- amounts

/** Micro units of a plain decimal; null for anything else, more than 6 significant decimals included. */
export function toMicros(v: unknown): bigint | null {
  const m = typeof v === 'string' ? /^(\d{1,12})(?:\.(\d{1,18}))?$/.exec(v) : null;
  if (!m) return null;
  const frac = (m[2] ?? '').replace(/0+$/, '');
  return frac.length > 6 ? null : BigInt(m[1]!) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

export function fromMicros(m: bigint): string {
  const frac = (m % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${m / 1_000_000n}${frac ? `.${frac}` : ''}`;
}

// ---------------------------------------------------------------- limits of this server

/** The one instruction for an order this server does not offer for payment, in bridge_create_order and bridge_status. */
const DO_NOT_PAY = `cannot be paid through this server; do not pay it. If it was already paid, do not pay again and contact ${SUPPORT.email} with the rozoPaymentId.`;
const DEAD_ORDER = `${DO_NOT_PAY} If it was not paid, request a new quote within the routes and limits of bridge_supported.`;
/** bridge_status with only an order id: it has nothing to compare the order with. */
const NOT_COMPARED =
  'Do not pay on the basis of this answer: with only the rozoPaymentId it cannot be checked that the recipient, amount and price of this order are the ones the user confirmed. bridge_status with the quoteId compares them.';
const SEE_AGAIN = 'If nothing was sent, call bridge_create_order with the same quoteId and values to see the deposit instruction again, and pay only if it returns one.';
/** Also true when a create is refused for a quote that has such an order. */
const NOTHING_CREATED = `This call created nothing. An order already made for this request ${DEAD_ORDER}`;
/** For a refusal that leaves no order behind. The payer may still have paid something for the same request. */
const START_OVER = `If a payment for this request was already sent, do not pay again and contact ${SUPPORT.email}. If nothing was sent, quote again and ask the user to confirm the new quote.`;
const NOT_CONFIGURED = 'The bridge is not configured on this server: BRIDGE_MAX_ORDER_USD is missing or invalid. Trying again does not help; a new quote is needed once the server is configured.';

/**
 * BRIDGE_MAX_ORDER_USD in micro units: a plain decimal string from BRIDGE_MIN_MICROS to BRIDGE_MAX_MICROS. There
 * is no default: null means nothing can be quoted or ordered. One USDC or USDT counts as one USD.
 */
export function parseOrderCap(v: unknown): bigint | null {
  const cap = typeof v === 'string' ? toMicros(v.trim()) : null;
  return cap !== null && cap >= BRIDGE_MIN_MICROS && cap <= BRIDGE_MAX_MICROS ? cap : null;
}

function requireCap(cap: bigint | null): bigint {
  if (cap === null) {
    throw new BridgeError('BRIDGE_NOT_CONFIGURED', `${NOT_CONFIGURED} This call created nothing. An order already made for this request ${DO_NOT_PAY}`);
  }
  return cap;
}

function requireWithinCap(micros: bigint, cap: bigint, what: string): void {
  if (micros > cap) {
    throw new BridgeError('ABOVE_ORDER_LIMIT', `${what} is above the limit of ${fromMicros(cap)} USD per order, fee included. ${NOTHING_CREATED}`, { maxAmount: fromMicros(cap) });
  }
}

type Routes = readonly BridgeRoute[];

const routeText = (routes: Routes): string =>
  routes.map((r) => `${chainOf(r.from).label} ${r.fromToken === chainOf(r.from).usdt ? 'USDT' : 'USDC'} to ${chainOf(r.to).label} USDC`).join('; ') || 'none';

const limitText = (cap: bigint | null): string =>
  cap === null
    ? 'The limit per order is in bridge_supported.'
    : `Limit: ${fromMicros(cap)} USDC per order, counted on the amount the user pays, fee included; when a fee applies, the most that can arrive is slightly less.`;

/** The public terms of the bridge, for the server instructions. */
export const bridgeTerms = (maxOrderUsd: unknown, routes: Routes): string =>
  `Routes: ${routeText(routes)}; nothing else. ${limitText(parseOrderCap(maxOrderUsd))} ${CHECK_ADDRESSES} ${MANUAL_HANDLING}`;

const isListed = (p: Plan, routes: Routes): boolean =>
  routes.some((r) => r.from === p.from && r.fromToken === sourceContract(p) && r.to === p.to && r.toToken === chainOf(p.to).usdc);

function requireRoute(p: Plan, routes: Routes): void {
  if (!isListed(p, routes)) {
    throw new BridgeError('UNSUPPORTED_ROUTE', `${p.token} on ${chainOf(p.from).label} to USDC on ${chainOf(p.to).label} is not available. Available routes: ${routeText(routes)}. ${NOTHING_CREATED}`);
  }
}

/** The payment an order is for, as the order itself states it; null when a part of it cannot be read. */
function planOfOrder(o: Record<string, any>): Plan | null {
  const src = obj(o.source);
  const dst = obj(o.destination);
  const from = CHAIN_KEYS.find((k) => chainOf(k).id === chainIdOf(src));
  const to = CHAIN_KEYS.find((k) => chainOf(k).id === chainIdOf(dst));
  const amount = toMicros(dst.amount);
  const token = src.tokenSymbol;
  if (!from || !to || amount === null || typeof dst.receiverAddress !== 'string') return null;
  if (token !== 'USDC' && !(token === 'USDT' && chainOf(from).usdt)) return null;
  const { family } = chainOf(to);
  const address = canonicalAddress(family, family === 'evm' ? dst.receiverAddress.toLowerCase() : dst.receiverAddress);
  return address ? { to, address, amount, from, token } : null;
}

/**
 * Could bridge_create_order show this unpaid order again? Anything unreadable is a no. With the quoteId the order is
 * compared with the values that were quoted, the recipient address included; without it that cannot be told.
 */
async function isOffered(o: Record<string, any>, cap: bigint | null, routes: Routes, quoteId: string | undefined): Promise<boolean> {
  const p = planOfOrder(o);
  const price = p && priceOf(o, p);
  if (!p || !price || obj(o.source).receiverAddressContract || cap === null || p.amount > cap || price.send > cap || !isListed(p, routes)) return false;
  if (quoteId === undefined) return true;
  const parts = QUOTE_ID_RE.exec(quoteId);
  return parts !== null && (await quoteDigest(p, price.send, parts[1]!, parts[2]!)) === parts[3];
}

// ---------------------------------------------------------------- the confirmed payment

interface Plan {
  to: BridgeChain;
  address: string;
  amount: bigint;
  from: BridgeChain;
  token: 'USDC' | 'USDT';
}

interface PlanInput {
  destinationChain: BridgeChain;
  destinationAddress: string;
  amount: string;
  sourceChain: BridgeChain;
  sourceToken: 'USDC' | 'USDT';
  destinationToken?: string;
}

/** All input checks. Runs before any network call. */
function planFrom(i: PlanInput, cap: bigint, routes: Routes): Plan {
  if (i.destinationToken !== undefined && i.destinationToken.trim().toUpperCase() !== 'USDC') {
    throw new BridgeError('UNSUPPORTED_PAYOUT_TOKEN', 'The recipient can only get USDC. No other payout token is offered. Ask the user whether USDC is fine.');
  }
  const to = chainOf(i.destinationChain);
  const raw = i.destinationAddress.trim();
  // Before the format check too, so a compromised address is always named as one.
  if (isBlacklisted(raw)) throw new BridgeError('BLACKLIST_HIT', 'destinationAddress matches a known compromised address. Do not fund it.');
  const address = canonicalAddress(to.family, raw);
  if (!address) {
    throw new BridgeError(
      'BAD_DESTINATION_ADDRESS',
      `destinationAddress is not a valid ${to.label} wallet address. Ask the user to copy it again from the recipient; never correct it yourself.`,
    );
  }
  if (isBurnOrToken(to.family, address)) {
    throw new BridgeError('BAD_DESTINATION_ADDRESS', LOST_DESTINATION);
  }
  const amount = toMicros(i.amount.trim());
  if (amount === null || amount < BRIDGE_MIN_MICROS || amount > BRIDGE_MAX_MICROS) {
    throw new BridgeError(
      'BAD_AMOUNT',
      `amount must be a plain number from ${fromMicros(BRIDGE_MIN_MICROS)} to ${fromMicros(cap)} USDC with at most 6 decimals, such as "5" or "12.50". The amount to send, fee included, must not be above ${fromMicros(cap)} either.`,
    );
  }
  if (i.sourceToken === 'USDT' && !chainOf(i.sourceChain).usdt) {
    throw new BridgeError('UNSUPPORTED_SOURCE', `USDT on ${chainOf(i.sourceChain).label} cannot be used to pay. See bridge_supported.`);
  }
  const p: Plan = { to: i.destinationChain, address, amount, from: i.sourceChain, token: i.sourceToken };
  requireRoute(p, routes);
  // After the route, so that a closed route to Solana is answered as one, whatever the address.
  if (isLostDestination(to.family, address)) throw new BridgeError('BAD_DESTINATION_ADDRESS', LOST_DESTINATION);
  requireWithinCap(p.amount, cap, 'The amount the recipient gets');
  return p;
}

/** A token as the API names it: on Stellar "SYMBOL:issuer". */
export const tokenRef = (c: Chain, address: string, symbol: string): string => (c.family === 'stellar' ? `${symbol}:${address}` : address);
const sourceContract = (p: Plan): string => (p.token === 'USDC' ? chainOf(p.from).usdc : chainOf(p.from).usdt!);

/** The request body. Quote and create send the same fields; the create adds orderId. */
function requestBody(p: Plan, orderId?: string) {
  const to = chainOf(p.to);
  const from = chainOf(p.from);
  return {
    appId: BRIDGE_APP_ID,
    type: 'exactOut',
    ...(orderId ? { orderId } : {}),
    display: { title: 'Payment', currency: 'USD' },
    source: { chainId: Number(from.id), tokenSymbol: p.token, tokenAddress: tokenRef(from, sourceContract(p), p.token) },
    destination: { chainId: Number(to.id), receiverAddress: p.address, tokenSymbol: 'USDC', tokenAddress: tokenRef(to, to.usdc, 'USDC'), amount: fromMicros(p.amount) },
  };
}

interface Price {
  send: bigint;
  fee: bigint;
  eta: { min: number; max: number } | null;
}

const statedToken = (c: Chain, stated: unknown, address: string, symbol: string): boolean =>
  stated === null || stated === undefined || sameAddress(c.family, stated, address) || (c.family === 'stellar' && stated === tokenRef(c, address, symbol));

/** The API gives a chain id as a string or a number. */
const chainIdOf = (v: Record<string, any>): string | null => (typeof v.chainId === 'string' || typeof v.chainId === 'number' ? String(v.chainId) : null);

/** Reads the price of a quote or order that is exactly the plan; null on any difference. */
function priceOf(body: unknown, p: Plan): Price | null {
  const d = obj(body);
  const src = obj(d.source);
  const dst = obj(d.destination);
  const from = chainOf(p.from);
  const to = chainOf(p.to);
  if (d.type !== 'exactOut' || d.appId !== BRIDGE_APP_ID) return null;
  if (chainIdOf(src) !== from.id || src.tokenSymbol !== p.token || !statedToken(from, src.tokenAddress, sourceContract(p), p.token)) return null;
  if (chainIdOf(dst) !== to.id || dst.tokenSymbol !== 'USDC' || !statedToken(to, dst.tokenAddress, to.usdc, 'USDC')) return null;
  if (!sameAddress(to.family, dst.receiverAddress, p.address) || (dst.receiverMemo ?? null) !== null) return null;
  const send = toMicros(src.amount);
  const fee = toMicros(src.fee);
  if (send === null || fee === null || toMicros(dst.amount) !== p.amount || send !== p.amount + fee) return null;
  const { min, max } = obj(obj(d.quote).etaSeconds);
  const etaOk = Number.isInteger(min) && Number.isInteger(max) && min >= 1 && max <= 86_400 && min <= max;
  return { send, fee, eta: etaOk ? { min, max } : null };
}

// ---------------------------------------------------------------- quote ids

async function sha256Hex(text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function quoteDigest(p: Plan, send: bigint, expires: string, nonce: string): Promise<string> {
  const address = chainOf(p.to).family === 'evm' ? p.address.toLowerCase() : p.address;
  return (await sha256Hex(JSON.stringify(['rozo-mcp-bridge-quote:v1', p.to, address, String(p.amount), p.from, p.token, String(send), expires, nonce]))).slice(0, 32);
}

async function newQuoteId(p: Plan, send: bigint, expiresMs: number): Promise<string> {
  const expires = expiresMs.toString(36);
  const nonce = crypto.randomUUID().replace(/-/g, '');
  return `bq1_${expires}_${nonce}_${await quoteDigest(p, send, expires, nonce)}`;
}

/** Is the time to create an order from this quote over? An order it made before has its own expiry. */
function quoteExpired(quoteId: string, nowMs: number): boolean {
  const parts = QUOTE_ID_RE.exec(quoteId);
  return parts === null || parseInt(parts[1]!, 36) <= nowMs;
}

/** The one upstream orderId of a quote. */
export async function bridgeOrderId(quoteId: string): Promise<string> {
  return BRIDGE_ORDER_PREFIX + (await sha256Hex(`rozo-mcp-bridge-order:v1\n${quoteId}`)).slice(0, 40);
}

// ---------------------------------------------------------------- upstream

const RATE_LIMITED = 'Too many requests from this network right now. Wait a minute, then try again.';
const UNAVAILABLE = 'The ROZO bridge is not available right now. Try again in a minute.';

/** A refused call, as a fixed text. */
function refusal(res: RawResponse): BridgeError {
  const code = obj(obj(res.json).error).code;
  const extra = { httpStatus: res.status };
  if (res.status === 429) return new BridgeError('RATE_LIMITED', RATE_LIMITED, extra);
  if (code === 'amountTooLow') return new BridgeError('AMOUNT_TOO_LOW', 'This amount is below the minimum for this route. Ask the user for a larger amount.', extra);
  if (res.status === 403 || code === 'invalidDestination') return new BridgeError('DESTINATION_REFUSED', 'ROZO cannot send to this address.', extra);
  if (res.status >= 400 && res.status < 500) return new BridgeError('REQUEST_REFUSED', 'ROZO refused this route or amount. Check bridge_supported, then quote again.', extra);
  return new BridgeError('BRIDGE_UNAVAILABLE', UNAVAILABLE, extra);
}

/** One call; null when there is no answer (timeout, unreachable). Redirects are never followed. */
async function callOrNull(f: FetchLike, method: 'GET' | 'POST', url: string, body?: unknown): Promise<RawResponse | null> {
  try {
    return await rawRequest(f, method, url, body, {}, { redirect: 'manual' });
  } catch (err) {
    if (err instanceof UpstreamError) return null;
    throw err;
  }
}

async function readQuote(f: FetchLike, p: Plan): Promise<Price> {
  const res = await callOrNull(f, 'POST', `${INTENTS_BASE}/payments?dryrun=true`, requestBody(p));
  if (!res) throw new BridgeError('BRIDGE_UNAVAILABLE', UNAVAILABLE);
  if (res.status !== 200) throw refusal(res);
  const price = res.json?.status === 'dryrun' && res.json.id === null ? priceOf(res.json, p) : null;
  if (!price) throw new BridgeError('QUOTE_MISMATCH', 'The quote that came back does not match the request, so it is not shown. Try again in a minute.');
  return price;
}

/** An order by id or orderId; 'none' when there is none, null when that cannot be told. */
async function readOrder(f: FetchLike, by: { id: string } | { orderId: string }): Promise<Record<string, any> | 'none' | null> {
  const path = 'id' in by ? by.id : `order/${BRIDGE_APP_ID}/${by.orderId}`;
  const res = await callOrNull(f, 'GET', `${INTENTS_BASE}/payments/${path}`);
  if (res?.status === 429) throw new BridgeError('RATE_LIMITED', `${RATE_LIMITED} Do not pay again meanwhile.`, { httpStatus: 429 });
  if (res?.status === 404 && obj(obj(res.json).error).code === 'paymentNotFound') return 'none';
  const o = obj(res?.json);
  if (res?.status !== 200 || typeof o.id !== 'string' || !UUID_RE.test(o.id)) return null;
  if ('id' in by ? o.id !== by.id : o.orderId !== by.orderId) return null;
  return o;
}

/** Stroops of a Horizon balance field (always 7 decimals), or null. */
function stroops(v: unknown): bigint | null {
  return typeof v === 'string' && /^\d{1,12}\.\d{7}$/.test(v) ? BigInt(v.replace('.', '')) : null;
}

/** Can this Stellar account receive this much USDC now? Unknown is not a yes. */
async function requireTrustline(f: FetchLike, account: string, micros: bigint): Promise<void> {
  const res = await callOrNull(f, 'GET', `${HORIZON_BASE}/accounts/${account}`);
  const balances: Record<string, any>[] | null =
    res?.status === 200 && res.json?.account_id === account && Array.isArray(res.json.balances) ? res.json.balances.map(obj) : null;
  const unknown = () => new BridgeError('TRUSTLINE_UNKNOWN', 'It could not be checked whether this Stellar account can receive USDC. No order was created. Try again in a minute.');
  if (res?.status !== 404 && !balances) throw unknown();
  const line = balances?.find((b) => b.asset_code === 'USDC' && b.asset_issuer === BRIDGE_CHAINS.stellar.usdc);
  if (!line || line.is_authorized !== true) {
    throw new BridgeError('NO_USDC_TRUSTLINE', 'This Stellar account cannot receive USDC yet: it needs an authorized USDC trustline. The recipient must add one first. No order was created.');
  }
  const [limit, balance, buying] = [stroops(line.limit), stroops(line.balance), stroops(line.buying_liabilities)];
  if (limit === null || balance === null || buying === null) throw unknown();
  if (limit - balance - buying < micros * 10n) {
    throw new BridgeError('TRUSTLINE_LIMIT', 'The USDC trustline of this Stellar account has no room for this amount. The recipient must raise its limit first. No order was created.');
  }
}

// ---------------------------------------------------------------- order state

type MemoType = 'text' | 'id' | 'hash' | 'return';

/**
 * The deposit memo exactly as the API gave it, null when there is none, 'unusable' when it cannot be sent as it is.
 * The API names no memo type for its Stellar deposits; Rozo's own payers sign those as text, so that is the default.
 */
export function depositMemo(family: AddressFamily, src: Record<string, any>): { memo: string; type: MemoType | null } | null | 'unusable' {
  const memo: unknown = src.receiverMemo;
  if (memo === undefined || memo === null || memo === '') return family === 'stellar' ? 'unusable' : null;
  // An EVM token transfer cannot carry a memo. Invisible characters and outer spaces get lost when copied.
  if (family === 'evm' || typeof memo !== 'string' || memo !== memo.trim() || /(?! )[\p{C}\p{Z}]/u.test(memo)) return 'unusable';
  if (family !== 'stellar') return { memo, type: null };
  // A type field that is present must be a string: String(['id']) would read as a valid type.
  const rawType: unknown = src.receiverMemoType;
  if (rawType !== undefined && rawType !== null && typeof rawType !== 'string') return 'unusable';
  const type = (rawType ?? 'text').toLowerCase().replace(/^memo_/, '');
  const usable =
    type === 'text' ? new TextEncoder().encode(memo).length <= 28
    : type === 'id' ? /^(0|[1-9]\d{0,19})$/.test(memo) && BigInt(memo) < 2n ** 64n
    : type === 'hash' || type === 'return' ? /^[0-9a-f]{64}$/i.test(memo)
    : false;
  return usable ? { memo, type: type as MemoType } : 'unusable';
}

/** An order that is not what the user confirmed: the same code and advice in bridge_create_order and bridge_status. */
function orderMismatch(o: Record<string, any>, nowMs: number, extra: Record<string, unknown>): ToolResult {
  // Once money may have arrived, or the order is over, the advice is that of its state.
  const { state, guidance } = bridgeState(o, nowMs);
  const advice = state === 'awaiting_payment' ? `This order ${DEAD_ORDER}` : `Do NOT pay it. ${guidance}`;
  return fail('ORDER_MISMATCH', `The order does not match what the user confirmed. ${advice}`, extra);
}

/** The deposit instruction of an order that is exactly the confirmed payment and can still be paid. */
function orderResult(o: Record<string, any>, p: Plan, send: bigint, quoteId: string, replayed: boolean, nowMs: number): ToolResult {
  const base = { rozoPaymentId: o.id as string, quoteId, replayed, support: SUPPORT };
  const price = priceOf(o, p);
  const src = obj(o.source);
  if (!price || src.receiverAddressContract) return orderMismatch(o, nowMs, base);
  const { state, guidance } = bridgeState(o, nowMs);
  if (state !== 'awaiting_payment') return fail('ORDER_NOT_PAYABLE', `This quote already has an order and it cannot be paid now. ${guidance}`, { ...base, state });
  if (price.send !== send) {
    return fail(
      'PRICE_CHANGED',
      'The price changed while the order was being created, so it is not what the user confirmed. Do NOT pay this order. If it was already paid, do not pay again; check bridge_status with this quoteId. If it was not paid, it expires and costs nothing: quote again and ask the user to confirm the new quote.',
      // No order id: it can be turned into a pay page link.
      { quoteId },
    );
  }
  const from = chainOf(p.from);
  const to = chainOf(p.to);
  const address = str(src.receiverAddress);
  const memoOf = depositMemo(from.family, src);
  const expiresMs = parseExpiry(o.expiresAt);
  // A Solana deposit address may be a program derived one; a Stellar one is shared, so it is useless without its memo.
  const valid = address && (from.family === 'solana' ? solanaBytes(address) : canonicalAddress(from.family, address));
  if (!valid || !Number.isFinite(expiresMs) || memoOf === 'unusable') {
    return fail('DEPOSIT_INCOMPLETE', `The order carries no complete and usable deposit instruction. Do not pay it. ${DO_NOT_REPEAT}`, base);
  }
  if (isBlacklisted(address)) return fail('BLACKLIST_HIT', 'The deposit address matches a known compromised address. Do NOT send anything.', base);
  if (isLostDestination(from.family, address)) return fail('BAD_DEPOSIT_ADDRESS', `The deposit address is a burn address or a token contract. Do NOT send anything. ${DO_NOT_REPEAT}`, base);
  const memo = memoOf?.memo ?? null;
  const memoType = memoOf?.type ?? null;
  const amount = fromMicros(send);
  const expiresAt = new Date(expiresMs).toISOString();
  return ok({
    ...base,
    state,
    deposit: { chain: from.label, chainId: from.id, token: p.token, tokenAddress: sourceContract(p), address, amount, memo, ...(memoType ? { memoType } : {}), expiresAt },
    recipient: { chain: to.label, chainId: to.id, token: 'USDC', address: p.address, amount: fromMicros(p.amount) },
    fee: { token: p.token, amount: fromMicros(price.fee), includedInDeposit: true },
    payPage: PAY_PAGE + o.id,
    instructions: [
      // A payment that was just sent may not be visible upstream yet.
      ...(replayed ? ['If you already sent this payment, do NOT send again; check bridge_status.'] : []),
      `Pay ONCE, from the user's own wallet, before ${expiresAt}: either on payPage, or by sending EXACTLY ${amount} ${p.token} on ${from.label} to deposit.address${memo ? ` with deposit.memo${memoType ? ` as a memo of type ${memoType}` : ''}` : ''}. Never both.`,
      ...(memo ? ['The memo is required: a payment without it is not matched to this order.'] : []),
      ...(from.decimals ? [`${p.token} on ${from.label} has ${from.decimals} decimals: a transfer built by hand must use ${from.decimals}.`] : []),
      'Another chain, another token or a second payment needs manual handling. This server never holds keys or funds.',
      'Then poll bridge_status with rozoPaymentId.',
    ],
  });
}

// ---------------------------------------------------------------- tools

const planSchema = {
  destinationChain: z.enum(CHAIN_KEYS).describe('Chain where the recipient gets USDC. An EVM address does not tell the chain: ask the user.'),
  destinationAddress: z.string().max(80).describe('The recipient\'s wallet address on destinationChain, exactly as the user gave it.'),
  amount: z.string().max(24).describe('USDC the recipient gets, exactly, as a decimal string such as "5" or "12.50". Limits: see bridge_supported.'),
  sourceChain: z.enum(CHAIN_KEYS).describe('Chain the user pays from.'),
  sourceToken: z.enum(['USDC', 'USDT']).describe('Token the user pays with. USDT only where bridge_supported lists it.'),
  destinationToken: z.string().max(16).optional().describe('Token the recipient gets: only "USDC" (the default). If the user asked for another token, pass it: it is refused.'),
};

export function registerBridgeTools(server: McpServer, ctx: { fetchFn: FetchLike; now?: () => number; forward?: ClientForward; maxOrderUsd?: unknown; routes: Routes }): void {
  const f = withClientIp(ctx.fetchFn, ctx.forward ?? null);
  const now = ctx.now ?? (() => Date.now());
  const orderCap = parseOrderCap(ctx.maxOrderUsd);
  const open = ctx.routes;

  server.registerTool(
    'bridge_supported',
    {
      title: 'Supported bridge routes',
      description:
        'Which chains and tokens can I bridge from, and on which chains can the recipient get USDC? Live list of routes; any other pair is refused. ' +
        `Routes of this server: ${routeText(open)}. ` +
        `Also returns the amount limits. ${limitText(orderCap)} Read-only, creates nothing.`,
      inputSchema: {},
      annotations: { title: 'Supported bridge routes', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const cap = requireCap(orderCap);
        const res = await callOrNull(f, 'GET', `${INTENTS_BASE}/payments/supported`);
        if (!res) throw new BridgeError('BRIDGE_UNAVAILABLE', UNAVAILABLE);
        if (res.status !== 200) throw refusal(res);
        if (!Array.isArray(res.json?.data)) throw new BridgeError('BRIDGE_UNAVAILABLE', UNAVAILABLE);
        const rows: Record<string, any>[] = res.json.data.map(obj);
        const live = (k: BridgeChain, token: string, field: 'providers' | 'destinationProviders') =>
          rows.some((r) => chainIdOf(r) === chainOf(k).id && r.tokenSymbol === token && Array.isArray(r[field]) && r[field].length > 0);
        const row = (k: BridgeChain) => ({ chain: k, name: chainOf(k).label, chainId: chainOf(k).id });
        const routes = open.map((r) => ({ from: r.from, token: r.fromToken === chainOf(r.from).usdt ? ('USDT' as const) : ('USDC' as const), to: r.to }))
          .filter((r) => live(r.from, r.token, 'providers') && live(r.to, 'USDC', 'destinationProviders'));
        return ok({
          routes: routes.map((r) => ({ sourceChain: r.from, sourceToken: r.token, destinationChain: r.to, destinationToken: 'USDC' })),
          sources: CHAIN_KEYS.map((k) => ({ ...row(k), tokens: (['USDC', 'USDT'] as const).filter((t) => routes.some((r) => r.from === k && r.token === t)) })).filter((r) => r.tokens.length > 0),
          destinations: CHAIN_KEYS.filter((k) => routes.some((r) => r.to === k)).map((k) => ({ ...row(k), tokens: ['USDC'] })),
          limits: { minAmount: fromMicros(BRIDGE_MIN_MICROS), maxAmount: fromMicros(cap), unit: 'USDC received', maxSendAmount: fromMicros(cap), maxSendIncludesFee: true },
          notes: `Fees come only from bridge_quote. A Stellar recipient needs a USDC trustline. ${NO_MEMO}`,
        });
      } catch (err) {
        return fromError(err);
      }
    },
  );

  server.registerTool(
    'bridge_quote',
    {
      title: 'Quote a bridge payment',
      description:
        'What do I have to send so that this address gets exactly this much USDC on that chain? Returns the amount to send, the fee inside it, and a quoteId valid for 5 minutes. ' +
        `Routes: ${routeText(open)}. Any other route is refused. ${limitText(orderCap)} ` +
        'Read-only: no order, no deposit address. Show the whole quote to the user before bridge_create_order. ' +
        `${DESTINATION_LIMIT} ${CHECK_ADDRESSES}`,
      inputSchema: planSchema,
      annotations: { title: 'Quote a bridge payment', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const cap = requireCap(orderCap);
        const p = planFrom(input, cap, open);
        if (p.to === 'stellar') await requireTrustline(f, p.address, p.amount);
        const price = await readQuote(f, p);
        requireWithinCap(price.send, cap, `The amount to send (${fromMicros(price.send)} ${p.token})`);
        const expiresMs = now() + BRIDGE_QUOTE_TTL_MS;
        return ok({
          quoteId: await newQuoteId(p, price.send, expiresMs),
          expiresAt: new Date(expiresMs).toISOString(),
          send: { chain: chainOf(p.from).label, chainId: chainOf(p.from).id, token: p.token, amount: fromMicros(price.send) },
          fee: { token: p.token, amount: fromMicros(price.fee), includedInSend: true },
          recipient: { chain: chainOf(p.to).label, chainId: chainOf(p.to).id, token: 'USDC', address: p.address, amount: fromMicros(p.amount) },
          etaSeconds: price.eta,
          next:
            'Show the user the full destination address, chain, amount, the amount to send and the fee, and ask them to confirm. ' +
            'Only after an explicit yes call bridge_create_order with the same inputs, sendAmount = send.amount and this quoteId, before expiresAt. ' +
            `A transfer cannot be undone.${p.to === 'stellar' ? ` ${NO_MEMO}` : ''}`,
        });
      } catch (err) {
        return fromError(err);
      }
    },
  );

  server.registerTool(
    'bridge_create_order',
    {
      title: 'Create a bridge order (after user confirmation)',
      description:
        'Turn a confirmed bridge_quote into one payable order. Call this ONLY after showing the quote to the user and getting their explicit confirmation of the destination address, chain and amount. ' +
        'Create only one order per user request. Returns the deposit address, the exact amount, the memo if any, the expiry, rozoPaymentId and a hosted pay page. ' +
        'The user pays once from their own wallet; this server never holds keys or funds, and an unpaid order expires at no cost. ' +
        'Never retry on a timeout or an unknown outcome, and never take a new quote then, without first checking bridge_status with the same quoteId. One quoteId can only ever make one order. ' +
        'quoteId only catches accidental changes since the quote; it does not prove that the user confirmed anything. ' +
        `${DESTINATION_LIMIT} ${CHECK_ADDRESSES} ${limitText(orderCap)} ${MANUAL_HANDLING}`,
      inputSchema: {
        ...planSchema,
        sendAmount: z.string().max(24).describe('send.amount of the quote the user confirmed.'),
        quoteId: z.string().max(128).describe('quoteId of that same quote.'),
      },
      annotations: { title: 'Create a bridge order', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ sendAmount, quoteId: rawQuoteId, ...input }) => {
      try {
        const cap = requireCap(orderCap);
        const p = planFrom(input, cap, open);
        const quoteId = rawQuoteId.trim();
        const parts = QUOTE_ID_RE.exec(quoteId);
        if (!parts) return fail('BAD_QUOTE_ID', 'quoteId must be the value returned by bridge_quote. Nothing was created.');
        const send = toMicros(sendAmount.trim());
        if (send === null || (await quoteDigest(p, send, parts[1]!, parts[2]!)) !== parts[3]) {
          return fail('QUOTE_CHANGED', `These values are not the ones of this quote. Nothing was created. Use exactly the quoted values, or start over. ${START_OVER}`);
        }
        // Every order shown below has exactly this send amount (orderResult), so this bounds all of them.
        requireWithinCap(send, cap, `The amount to send (${fromMicros(send)} ${p.token})`);
        const orderId = await bridgeOrderId(quoteId);
        const statusUnavailable = () =>
          fail('STATUS_UNAVAILABLE', 'This quote already has an order, but its status is not available right now. Do not pay and do not take a new quote; check bridge_status with the same quoteId in a minute.', { quoteId });

        // The order of this quote may exist already (repeated call, lost answer): it is returned, also past the quote time.
        const existing = await readOrder(f, { orderId });
        if (existing === null) return fail('BRIDGE_UNAVAILABLE', `${UNAVAILABLE} This call created nothing. Keep the same quoteId and check bridge_status with it first.`, { quoteId });
        if (existing !== 'none') {
          const shown = orderResult(existing, p, send, quoteId, true, now());
          if (shown.isError || p.to !== 'stellar') return shown;
          try {
            await requireTrustline(f, p.address, p.amount);
          } catch (err) {
            if (!(err instanceof BridgeError)) throw err;
            return fail(err.code, 'This quote already has an unpaid order, but the recipient cannot be confirmed as able to receive this USDC now. Do NOT pay it. Check the USDC trustline and its limit, then call this again with the same quoteId.', { rozoPaymentId: existing.id, quoteId });
          }
          // The payment may have arrived during that wait: decide on a fresh read, with nothing awaited after it.
          const latest = await readOrder(f, { orderId });
          if (latest === null || latest === 'none') return statusUnavailable();
          return orderResult(latest, p, send, quoteId, true, now());
        }

        const expired = () => quoteExpired(quoteId, now());
        const refuseExpired = () => fail('QUOTE_EXPIRED', `This quote has expired and has no order. Nothing was created, so there is nothing to pay. ${START_OVER}`);
        if (expired()) return refuseExpired();
        const [fresh] = await Promise.all([readQuote(f, p), p.to === 'stellar' ? requireTrustline(f, p.address, p.amount) : null]);
        // Again: a slow answer must not carry an expired quote through.
        if (expired()) return refuseExpired();
        if (fresh.send !== send) return fail('PRICE_CHANGED', `The price has changed since this quote. Nothing was created, so there is nothing to pay. ${START_OVER}`);

        const res = await callOrNull(f, 'POST', `${INTENTS_BASE}/payments`, requestBody(p, orderId));
        if ((res?.status === 200 || res?.status === 201) && typeof res.json?.id === 'string' && UUID_RE.test(res.json.id) && res.json.orderId === orderId) {
          if (res.status === 201) return orderResult(res.json, p, send, quoteId, false, now());
          // 200 is a snapshot of an order that existed already: it may be paid by now, so only a fresh read decides.
          const current = await readOrder(f, { id: res.json.id }).catch(() => null);
          if (current === null || current === 'none' || current.orderId !== orderId) return statusUnavailable();
          return orderResult(current, p, send, quoteId, true, now());
        }
        // A clear refusal created nothing. Everything else is settled by one read, never by a second create.
        if (res && [400, 401, 403, 404, 422, 429].includes(res.status)) throw refusal(res);
        const made = await readOrder(f, { orderId }).catch(() => null);
        if (made !== null && made !== 'none') return orderResult(made, p, send, quoteId, true, now());
        return fail(
          'OUTCOME_UNKNOWN',
          'It is not known whether the order was created. Do not pay anything and do not take a new quote. Wait about 30 seconds, then call bridge_status with this quoteId.',
          { quoteId, httpStatus: res?.status ?? null, support: SUPPORT },
        );
      } catch (err) {
        return fromError(err);
      }
    },
  );

  server.registerTool(
    'bridge_status',
    {
      title: 'Bridge order status',
      description:
        'Did my bridge payment arrive, and has the recipient been paid? Pass rozoPaymentId, or quoteId when bridge_create_order gave no clear answer. ' +
        'Only for orders made with bridge_create_order; use payment_status for others. Read-only. ' +
        MANUAL_HANDLING,
      inputSchema: {
        rozoPaymentId: z.string().max(64).optional().describe('rozoPaymentId from bridge_create_order.'),
        quoteId: z.string().max(128).optional().describe('quoteId from bridge_quote (use instead of rozoPaymentId).'),
      },
      annotations: { title: 'Bridge order status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ rozoPaymentId, quoteId: rawQuoteId }) => {
      try {
        if ((rozoPaymentId === undefined) === (rawQuoteId === undefined)) return fail('INVALID_INPUT', 'Pass either rozoPaymentId or quoteId.');
        const id = rozoPaymentId?.trim().toLowerCase();
        const quoteId = rawQuoteId?.trim();
        if (id !== undefined && !UUID_RE.test(id)) return fail('BAD_ROZO_PAYMENT_ID', 'rozoPaymentId must be a UUID.');
        if (quoteId !== undefined && !QUOTE_ID_RE.test(quoteId)) return fail('BAD_QUOTE_ID', 'quoteId must be the value returned by bridge_quote.');
        const o = await readOrder(f, id !== undefined ? { id } : { orderId: await bridgeOrderId(quoteId!) });
        if (o === null) return fail('STATUS_UNAVAILABLE', 'The order status is not available right now. Do not pay again; retry in a minute.');
        if (o === 'none') {
          if (quoteId !== undefined && quoteExpired(quoteId, now())) {
            return fail('NO_ORDER', `This quote has no order and has expired, so it cannot make one any more. If bridge_create_order was called less than 30 seconds ago, check once more. ${START_OVER}`);
          }
          return quoteId !== undefined
            ? fail('NO_ORDER', 'This quote has no order. If bridge_create_order was called less than 30 seconds ago, check once more. After that it is safe to call it again with the SAME quoteId and values: one quoteId can only make one order.')
            : fail('ORDER_NOT_FOUND', 'No order has this rozoPaymentId. Check the id. Do not pay again.');
        }
        // An orderId of bridge_create_order under another app: that tool refuses this order, so this one does too.
        if (isOtherOrder(o) && typeof o.orderId === 'string' && o.orderId.startsWith(BRIDGE_ORDER_PREFIX)) {
          return orderMismatch(o, now(), { rozoPaymentId: o.id, ...(quoteId !== undefined ? { quoteId } : {}), support: SUPPORT });
        }
        // Other orders have other rules (some allow a top-up), so nothing of them is shown or advised here.
        if (isOtherOrder(o)) return fail('NOT_A_BRIDGE_ORDER', 'This is not a bridge order created here. Use payment_status.');
        // An order that lost its appId or orderId stays under the strict bridge rules.
        const src = obj(o.source);
        const dst = obj(o.destination);
        const { state, guidance } = bridgeState(o, now());
        const offered = state === 'awaiting_payment' && (await isOffered(o, orderCap, open, quoteId));
        const refund = str(o.refundStatus, 32);
        // Nothing to pay from: a second payment is the risk in this state.
        const hideAmounts = state === 'started_unconfirmed';
        return ok({
          rozoPaymentId: o.id,
          status: str(o.status, 40),
          state,
          expiresAt: str(o.expiresAt, 40),
          payin: { chainId: str(src.chainId, 16), token: str(src.tokenSymbol, 16), expected: hideAmounts ? null : str(src.amount, 40), received: str(src.amountReceived, 40), txHash: str(src.txHash) },
          payout: { chainId: str(dst.chainId, 16), token: str(dst.tokenSymbol, 16), amount: hideAmounts ? null : str(dst.amount, 40), txHash: str(dst.txHash) },
          ...(refund && refund !== 'none' ? { refund: { status: refund, txHash: str(o.refundTxHash) } } : {}),
          guidance:
            state !== 'awaiting_payment'
              ? guidance
              : !offered
                ? `This order ${orderCap === null ? `${DO_NOT_PAY} ${NOT_CONFIGURED}` : DEAD_ORDER}`
                : quoteId !== undefined
                  ? `${guidance} ${SEE_AGAIN}`
                  : `${NOT_COMPARED} If bridge_create_order answered PRICE_CHANGED or ORDER_MISMATCH for this order, it ${DEAD_ORDER} Otherwise: ${guidance} ${SEE_AGAIN}`,
          support: SUPPORT,
        });
      } catch (err) {
        return fromError(err);
      }
    },
  );
}
