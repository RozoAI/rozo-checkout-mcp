/**
 * Gift card tools (optional MCP tools), behind two flags; wrangler.toml says which are on:
 * - EXPOSE_GIFT_TOOLS: gift_catalog_search, gift_product_detail. Read only,
 *   and no text names the other tools;
 * - EXPOSE_GIFT_ORDER_TOOLS, only together with the first: gift_quote (each
 *   payable quote reserves a supplier invoice), gift_create_order,
 *   gift_order_status, gift_list_orders;
 * - EXPOSE_GIFT_STELLAR, only together with both: USDC on Stellar as one more
 *   way to pay (see OFFERED_WITH_STELLAR). Off: Stellar is refused.
 *
 * Contract (rozo-mpprouter gift purchase API v1, https://apiserver.mpprouter.dev):
 *
 *   GET  /v1/catalog?query=&country=&limit=&cursor=   anonymous when the catalog is public, else buyer credential
 *   GET  /v1/catalog/{product_id}          same
 *   POST /v1/quotes   { product_id, package_id | face_amount, source: { chainId, tokenSymbol } }
 *        face_amount (decimal string) only for products whose detail has a `range`
 *        source.stellarWallet: true is always sent for USDC on Stellar: a shared G address plus a text memo
 *   POST /v1/orders   { quote_id, payment_method: "wallet", delivery: { channel: "chat" } }
 *        Idempotency-Key: ^[A-Za-z0-9_-]{8,128}$ (required)
 *   GET  /v1/orders, GET /v1/orders/{order_id}
 *   Authorization: Bearer gb_live_<43 chars>   (revocable buyer delegation credential)
 *   Errors: JSON { error: CODE, reason?, message?, fields?, allowed? }. While the API is
 *   dark the Worker answers its ordinary text 404 (no JSON error code).
 *
 * Credential rule: the delegation credential comes ONLY from the MCP
 * connection's headers ("X-Rozo-Gift-Buyer-Token", preferred, or
 * "Authorization: Bearer gb_live_..."). It is never a tool argument, never
 * stored, logged or echoed, and is sent only to the pinned Router origin.
 *
 * No tool here can claim or reveal a card code: codes appear only on the
 * owner's Passkey claim page. Results are built from an allowlist of the
 * documented response fields (see "Response views"): unknown fields and
 * free-text messages are dropped. Card material keys and credential shapes are
 * also scrubbed (see scrub) as a second layer.
 *
 * The web-session EdDSA JWS is deliberately not accepted: it is minted by the
 * Rozo backend for one request (method, path, body hash, idempotency key,
 * one-time jti, at most 60 s), so an MCP connection cannot hold one.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import type { FetchLike } from './api';
import { SUPPORT } from './support';
import { canonicalAddress, sameAddress, solanaBytes, type AddressFamily } from './address';
import { CREDENTIAL_RE as AC_CREDENTIAL_RE } from './agent-checkout';
import { isBlacklisted } from './blacklist';
import { BRIDGE_CHAINS, isBurnOrToken, tokenRef } from './bridge';
import { sha256Hex } from './sha256';
import { STELLAR_HUB_SHA256 } from './stellar-hub';
import { CLIENT_LABEL } from './version';

export const GIFT_ORIGIN = 'https://apiserver.mpprouter.dev';
export const GIFT_TOKEN_HEADER = 'x-rozo-gift-buyer-token';
const ALLOWED_PATHS = /^\/v1\/(?:catalog(?:\/[^/]+)?|quotes|orders(?:\/[^/]+)?)$/;
const TIMEOUT_MS = 20_000;

const TOKEN_RE = /^gb_live_[A-Za-z0-9_-]{43}$/;
const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{8,128}$/;
/** Refused anywhere in an idempotency key (case-insensitive) so a misplaced credential is never sent or echoed. */
const KEY_LOOKS_LIKE_CREDENTIAL = /(?:gb|ak|ac)_/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The Router's own product id rule. */
const PRODUCT_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
/** The Router's face_amount format: a plain decimal, at most 9 integer digits and 2 decimals. */
const FACE_RE = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;
const CURSOR_HELP = 'cursor must be the next_cursor of the previous page, unchanged. Leave it out for the first page.';
/** The Router's query characters. */
const QUERY_RE = /^[\p{L}\p{N} ._'&-]*$/u;
interface OfferedToken { address: string; decimals: number }
interface OfferedChain { name: string; family: AddressFamily; tokens: Readonly<Record<string, OfferedToken>> }
/** The marker of a coin without a contract. */
const NATIVE = 'native';
const stables = (c: { usdc: string; usdt?: string }, decimals: number): Record<string, OfferedToken> => ({
  USDC: { address: c.usdc, decimals }, ...(c.usdt ? { USDT: { address: c.usdt, decimals } } : {}),
});
/**
 * Everything a gift can be paid with here: per chain, each token with its one
 * accepted address and its decimals. The one table for both directions: gift_quote accepts only
 * these pairs, and an instruction that matches no row is not shown. The
 * product's purchase_schema says which are open. Listed whole only in the terms
 * (payableWith), never in a schema or a refusal.
 *
 * Contracts: BRIDGE_CHAINS (bridge.ts), the canonical table of this repo. SOL:
 * the Router's gift orders name it "native" (purchase-api.ts solanaDecimals).
 * Decimals: the token decimals of coins.ts (USDC and USDT have 18 on BNB Chain).
 * Left out, because no accepted address is known here: ETH, BNB and POL (the
 * Router sends the zero address for them), TRON, Arc and Celo.
 */
const OFFERED: ReadonlyMap<string, OfferedChain> = new Map<string, OfferedChain>([
  ['1', { name: 'Ethereum', family: 'evm', tokens: stables(BRIDGE_CHAINS.ethereum, 6) }],
  ['56', { name: 'BNB Chain', family: 'evm', tokens: stables(BRIDGE_CHAINS.bnb, 18) }],
  ['137', { name: 'Polygon', family: 'evm', tokens: stables(BRIDGE_CHAINS.polygon, 6) }],
  ['8453', { name: 'Base', family: 'evm', tokens: stables(BRIDGE_CHAINS.base, 6) }],
  ['42161', { name: 'Arbitrum', family: 'evm', tokens: stables(BRIDGE_CHAINS.arbitrum, 6) }],
  ['900', { name: 'Solana', family: 'solana', tokens: { ...stables(BRIDGE_CHAINS.solana, 6), SOL: { address: NATIVE, decimals: 9 } } }],
]);
const STELLAR = BRIDGE_CHAINS.stellar.id;
/**
 * OFFERED plus USDC on Stellar (EXPOSE_GIFT_STELLAR), never XLM. The Router has three ways to receive it; only the mode
 * `stellarWallet: true` is used here: a shared G address and a required text memo of 8 digits (see stellarInstruction).
 */
const OFFERED_WITH_STELLAR: ReadonlyMap<string, OfferedChain> = new Map<string, OfferedChain>([
  ...OFFERED,
  [STELLAR, { name: BRIDGE_CHAINS.stellar.label, family: 'stellar', tokens: { USDC: { address: BRIDGE_CHAINS.stellar.usdc, decimals: 7 } } }],
]);
type Chains = ReadonlyMap<string, OfferedChain>;
const offersToken = (chains: Chains, chainId: unknown, token: unknown): boolean =>
  typeof chainId === 'string' && typeof token === 'string' && Object.hasOwn(chains.get(chainId)?.tokens ?? {}, token);
/**
 * Other sources of the Router, refused by name:
 * - Lightning: an invoice carries its own amount and expiry, which are not decoded here;
 * - Stellar (unless EXPOSE_GIFT_STELLAR is on) and TON: the instruction does not say whether its address belongs to one order or is shared and needs a memo;
 * - Zcash: offered by the Router only on a beta request;
 * - TRON, Arc and Celo: no token contract is recorded in this repo to check an instruction against.
 */
const NOT_OFFERED: ReadonlyMap<string, string> = new Map([
  ['lightning', 'over Lightning'], ['1500', 'on Stellar'], ['1600', 'on TON'], ['9133', 'on Zcash'], ['728126428', 'on TRON'], ['5042', 'on Arc'], ['42220', 'on Celo'],
]);
/** Why a payment source cannot be quoted here, or null when it is in the table. */
function sourceRefusal(chains: Chains, chainId: string, token: string): string | null {
  if (offersToken(chains, chainId, token)) return null;
  const chain = chains.get(chainId);
  const how = chain ? `with ${token} on ${chain.name}` : NOT_OFFERED.get(chainId.trim().toLowerCase());
  return how ? `Paying gift cards ${how} is not available through this connector yet; choose another supported coin or buy on the Rozo website. Nothing was sent.` : CHAIN_HELP;
}
const CHAIN_HELP = 'chainId must be one of the source chain ids listed in the purchase_schema of gift_product_detail.';
const PRODUCT_ID_HELP = 'product_id must be 1 to 128 lowercase letters, digits, dashes and underscores, as returned by gift_catalog_search, for example "netflix-usa".';
/** The Router's catalog cursor: a page offset as a string (purchase-api.ts openCatalogList). */
const CURSOR_RE = /^(?:0|[1-9]\d{0,4})$/;

/** Keys that carry card material or secrets; removed from every result at any depth. */
const SECRET_KEYS = new Set(['pin', 'card_code', 'claim_code', 'redemption_code', 'ack_token', 'secret']);

export type GiftCredential = { state: 'ok'; value: string } | { state: 'missing' } | { state: 'malformed' };

/**
 * The buyer delegation credential from an incoming MCP request. The dedicated
 * header wins; otherwise "Authorization: Bearer gb_...". ak_ (x402) and ac_
 * (Agent Checkout) bearers are left to their own readers and are never read here.
 */
export function giftCredentialFromRequest(request: Request): GiftCredential {
  const dedicated = request.headers.get(GIFT_TOKEN_HEADER);
  // Present but empty is malformed too: it must not fall back to another credential.
  if (dedicated !== null) {
    const v = dedicated.trim().replace(/^Bearer\s+/i, '');
    return TOKEN_RE.test(v) ? { state: 'ok', value: v } : { state: 'malformed' };
  }
  const m = /^Bearer\s+(\S.*?)\s*$/i.exec(request.headers.get('authorization') ?? '');
  const token = m?.[1] ?? '';
  if (!token.startsWith('gb_')) return { state: 'missing' };
  return TOKEN_RE.test(token) ? { state: 'ok', value: token } : { state: 'malformed' };
}

type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
};

/** Strip control characters and anything that looks like a credential. */
function clean(v: unknown): string {
  return String(v ?? '')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(CREDENTIAL_SHAPES, (m) => `${m.slice(0, 2)}_<redacted>`);
}

/**
 * Server JSON for the agent: field names and values unchanged, except that
 * card material is dropped and credential-looking strings are masked.
 *
 * Dropped at any depth: the SECRET_KEYS and any `delivery` key. A key named
 * `code` is dropped only next to a secret key (for example { code, pin }) or
 * anywhere under a `claim` key; elsewhere (error codes, product or currency
 * codes) it is kept.
 */
export function scrub(v: unknown, depth = 0, underClaim = false): unknown {
  if (depth > 12) return null;
  if (typeof v === 'string') return maskCredentials(v);
  if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1, underClaim));
  if (v && typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>);
    const hasSecret = entries.some(([k]) => SECRET_KEYS.has(k.toLowerCase()));
    const out: Record<string, unknown> = {};
    for (const [k, x] of entries) {
      const key = k.toLowerCase();
      if (SECRET_KEYS.has(key) || key === 'delivery') continue;
      if (key === 'code' && (hasSecret || underClaim)) continue;
      out[k] = scrub(x, depth + 1, underClaim || key === 'claim');
    }
    return out;
  }
  return v;
}

/** The one answer for refused arguments. It never repeats a name or a value of the call. */
export const GIFT_ARGUMENTS_REFUSED =
  'Nothing was sent: the call has an argument this tool does not take, or an argument that looks like a credential. ' +
  'A credential must never be pasted into the chat or a tool argument; it is set only as a header on this MCP connector. ' +
  'If one was pasted, tell the user to treat it as exposed: revoke it now and create a new one.';

/**
 * A credential (see CREDENTIAL_ARGUMENT) in a tool argument: any string or key, at any
 * depth and in any letter case, also when split by spaces or invisible characters.
 */
export function holdsCredential(v: unknown): boolean {
  if (typeof v === 'string') return CREDENTIAL_ARGUMENT.test(v);
  if (Array.isArray(v)) return v.some(holdsCredential);
  return !!v && typeof v === 'object' && Object.entries(v).some(([k, x]) => holdsCredential(k) || holdsCredential(x));
}

/** The schema parser drops a property named "__proto__" without an error, at any depth. */
const hasDroppedName = (v: unknown): boolean =>
  !!v && typeof v === 'object' && (Object.hasOwn(v, '__proto__') || Object.values(v).some(hasDroppedName));

/** True when the arguments, as sent, are exactly parameters of the tool and hold no credential. */
function argumentsAllowed(shape: z.ZodRawShape, args: unknown): boolean {
  if (args === undefined) return true; // the schema names what is missing
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  return Object.keys(args).every((k) => Object.hasOwn(shape, k)) && !hasDroppedName(args) && !holdsCredential(args);
}

/**
 * Checks every call of the tools in `shapes` (tool name -> its parameters) on
 * its raw arguments, before the SDK parses them: a parser can drop or rewrite
 * what it does not know, so nothing after it can tell what the caller sent.
 * Shared with the x402 tools. Call after server.connect(transport).
 */
export function guardArguments(transport: Transport, shapes: ReadonlyMap<string, z.ZodRawShape>, refusal: () => Omit<ToolResult, 'structuredContent'>): void {
  const next = transport.onmessage;
  transport.onmessage = (message, extra) => {
    const call = message as { id?: string | number; method?: string; params?: { name?: unknown; arguments?: unknown } };
    const shape = call.method === 'tools/call' ? shapes.get(String(call.params?.name)) : undefined;
    if (shape && call.id !== undefined && !argumentsAllowed(shape, call.params?.arguments)) {
      void transport.send({ jsonrpc: '2.0', id: call.id, result: refusal() });
      return;
    }
    next?.(message, extra);
  };
}

/** A string argument of at most `max` characters. */
const arg = (max: number, help?: string) => z.string(help).max(max, help);

/** An anchored validation pattern -> its unanchored body, so masking uses exactly the issued shape. */
const body = (re: RegExp) => re.source.replace(/^\^/, '').replace(/\$$/, '');

/**
 * Credential shapes, strict enough that an id such as steak_house_usa passes
 * unchanged in both directions (search result -> quote argument):
 * - gb_live_ (TOKEN_RE) and ac_live_ / ac_test_ (agent-checkout CREDENTIAL_RE)
 *   with their issued 43 characters;
 * - the x402 agent key ak_ with at least AK_MIN characters. x402 KEY_RE
 *   accepts 8, which ordinary ids would also match.
 * All of them anywhere, also glued to other characters. An id with 20 or more
 * such characters after "ak_" therefore counts as a credential too.
 */
const AK_MIN = 20;

/** Results: the whole credential, written without gaps. */
const CREDENTIAL_SHAPES = new RegExp(
  `${body(TOKEN_RE)}|${body(AC_CREDENTIAL_RE)}|ak_[A-Za-z0-9_-]{${AK_MIN},}`,
  'gi',
);

/**
 * Arguments: the same shapes, also when `gap` characters split the credential.
 * For ak_ the gap excludes spaces, or ordinary words after "ak_" would count
 * as its body.
 */
const split = (prefix: string, length: number, gap: string) => `${[...prefix].join(gap)}(?:${gap}[A-Za-z0-9_-]){${length}}`;
const INVISIBLE = '[\\p{Cc}\\p{Cf}]*';
const GAP = '[\\p{Cc}\\p{Cf}\\s]*';
const CREDENTIAL_ARGUMENT = new RegExp(
  `${['gb_live_', 'ac_live_', 'ac_test_'].map((p) => split(p, 43, GAP)).join('|')}|${split('ak_', AK_MIN, INVISIBLE)}`,
  'iu',
);

/** Mask credential-shaped substrings without truncating (summaries can be long). */
export function maskCredentials(text: string): string {
  return text.replace(CREDENTIAL_SHAPES, (m) => `${m.slice(0, 2)}_<redacted>`);
}

/**
 * Output boundary: every result (success or error, summary and payload) goes
 * through credential masking and the card-material strip, so nothing echoed
 * from the input or the Router can carry a credential.
 */
export function result(summary: string, payload: Record<string, unknown>, isError = false): ToolResult {
  const safe = scrub(payload) as Record<string, unknown>;
  return {
    content: [
      { type: 'text', text: maskCredentials(summary) },
      { type: 'text', text: JSON.stringify(safe, null, 2) },
    ],
    structuredContent: safe,
    ...(isError ? { isError: true } : {}),
  };
}

function fail(code: string, message: string, extra: Record<string, unknown> = {}): ToolResult {
  return result(`${code}: ${message}`, { error: { code, message }, ...extra }, true);
}

const orList = (xs: string[]): string => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} or ${xs.at(-1)}` : xs.join(''));
/** Every pair of the table in words, chain by chain. */
const payableWith = (chains: Chains): string => [...chains.values()].map((c) => `${orList(Object.keys(c.tokens))} on ${c.name}`).join('; ');
const CLAIM_BY_BUYER = 'The agent never receives the card code: the buyer claims it on https://gift.rozo.ai with their Passkey.';
const MANUAL_HANDLING = `A payment that is too low, too high, late or in the wrong asset is handled manually by support (${SUPPORT.email}); this server makes no automatic refund.`;
/** What a payer on Stellar has to know. Said only while EXPOSE_GIFT_STELLAR is on. */
const STELLAR_TERMS =
  'Paying with USDC on Stellar: the text memo of the payment instruction is required, and a payment without it or with a wrong one may need manual handling. ' +
  "Pay only from the user's own Stellar account (an address that starts with G), not from a contract wallet (C...) or an exchange. Pay only once; there is no automatic refund. ";
/** The public terms of buying, for the server instructions. withBridge: the bridge tools are registered too, with Stellar to Base open; withStellar: USDC on Stellar is taken too. */
export const giftOrderTerms = (withBridge: boolean, withStellar: boolean): string =>
  `Payable with at most: ${payableWith(withStellar ? OFFERED_WITH_STELLAR : OFFERED)}; the product's purchase_schema says which are open. ${withStellar ? 'XLM' : 'Stellar'}, TON, TRON, Lightning and native ETH, BNB and POL are not offered for gift cards here. ` +
  (withStellar ? STELLAR_TERMS : '') +
  (!withBridge ? ''
    : withStellar ? 'A user with USDC on Stellar can pay with it directly, or first bridge it to their own Base wallet with the bridge tools and quote the gift card after it has arrived. '
    : 'A user with USDC on Stellar can first bridge it to their own Base wallet with the bridge tools, and quote the gift card after it has arrived. ') +
  `Limits apply per buyer and per day. ${MANUAL_HANDLING} ${CLAIM_BY_BUYER} `;
/** Where the user creates and revokes the buyer credential. */
const CONNECT_AGENT_URL = 'https://rozo.ai/connect-agent';
/** How to connect, for the server instructions. */
export const GIFT_CONNECT_HELP =
  `The gift card tools need a buyer credential, sent as the request header X-Rozo-Gift-Buyer-Token: the user creates it at ${CONNECT_AGENT_URL}, signed in with a Rozo Wallet Passkey, and sets it on the connection, so the MCP client must support custom request headers or a bearer token. ` +
  'It is never a tool argument; never ask the user to paste it into the chat. Without it they answer with these setup steps. ';
const credentialHelp = (scope: string): string =>
  `This tool needs your Rozo gift buyer credential (gb_live_...). Open ${CONNECT_AGENT_URL}, sign in with Rozo Wallet (Passkey) and create one in the "Connect an agent" panel, ` +
  'then set it on this MCP connector as header "X-Rozo-Gift-Buyer-Token: gb_live_..." (or "Authorization: Bearer gb_live_..."); the MCP client must support custom request headers or a bearer token. ' +
  'It is shown once and must never be pasted into the chat or a tool argument. It works until its 30 days are over or it is revoked on that page; signing out of rozo.ai or signing in with another wallet does not stop it. ' +
  scope +
  'The web session token itself cannot be used here: it is signed for one single request and expires within 60 seconds.';
export const CREDENTIAL_REQUIRED = credentialHelp('It can quote, order and read orders, but never claim: the buyer claims card codes on https://gift.rozo.ai with their Passkey. ');
/** The same help while only the catalog tools are registered. */
const CATALOG_CREDENTIAL_REQUIRED = credentialHelp('Through this connector it is used only to read the gift card catalog. ');
export const MALFORMED =
  'The gift buyer credential configured on this MCP connection is malformed (it starts with gb_live_ followed by 43 characters). ' +
  'Only a delegation credential (gb_live_...) works here: the Rozo web session token is signed for one single request and expires within ' +
  '60 seconds, so it cannot be configured on an MCP connection. ' +
  `Ask the user to create a credential at ${CONNECT_AGENT_URL} and check the connector configuration. ` +
  'Never paste it into the chat.';
export const NOT_AVAILABLE =
  'Gift purchases are unavailable through this MCP connection. Check availability in Rozo chat at https://rozo.ai/chat?beta=wallet.';

const ERROR_MESSAGES: Record<string, string> = {
  UNAUTHENTICATED: 'The gift buyer credential is missing, invalid, expired or revoked. ', // + the credential help
  NOT_FOUND: 'Not found, or not visible to this buyer.',
  INPUT_REQUIRED: 'Missing or invalid input; see fields (and allowed values when given).',
  UNSUPPORTED_SOURCE: 'This payment source (chainId and tokenSymbol) is not supported for this product; see allowed.',
  IDEMPOTENCY_CONFLICT:
    'This idempotency_key was already used with a different order body. If the user confirmed a different quote, that is a new confirmation and needs its own new key.',
  QUOTE_ALREADY_ORDERED: 'This quote already has an order. Check the existing orders instead of ordering again.',
  REQUOTE_REQUIRED: 'This quote can no longer be ordered (see reason). Get a new quote and ask the user to confirm it again.',
  ORDER_LIMIT_REACHED: 'The order limit for this buyer has been reached.',
  DELEGATION_QUOTA_REACHED: 'Gift card purchases through connected assistants have reached today\'s limit, which resets at 00:00 UTC. The user can also buy on the Rozo website.',
  RATE_LIMITED: 'Too many requests.',
  PURCHASE_PAUSED: 'New gift card purchases are paused (see reason). Existing orders keep their status and claim.',
};

/** PURCHASE_PAUSED reason: this channel has no daily quota configured, so it is closed for everyone. */
const DELEGATION_CLOSED = 'delegation_quota_unconfigured';
const DELEGATION_CLOSED_MESSAGE =
  'Gift card purchases through connected assistants are not open right now. The user can buy on the Rozo website.';

/** INPUT_REQUIRED reasons of a quote -> what to change. */
const INPUT_REASONS: Record<string, string> = {
  format: 'face_amount must be a plain positive decimal with at most 2 decimals (whole numbers for currencies without decimals).',
  below_min: 'face_amount is below the minimum for this product; see allowed.',
  above_max: 'face_amount is above the maximum for this product; see allowed.',
  off_grid: 'face_amount is not on this product\'s step, counted from x-step-origin of its purchase schema, or from min when it names none. Read gift_product_detail again; see allowed.',
  no_range: 'This product does not take a custom amount; choose one of the allowed face amounts or a package_id from gift_product_detail.',
  send_exactly_one: 'Send exactly one of package_id and face_amount.',
};

/** The message for a mapped Router error: always a fixed text from here. The Router's own `message` is never shown. */
function errorMessage(kind: Kind, code: string, info: Record<string, any>, help: string): string {
  const reason: string = info.reason ?? '';
  if (code === 'UNAUTHENTICATED') return ERROR_MESSAGES.UNAUTHENTICATED + (kind === 'create' ? CREATE_UNAUTHENTICATED : '') + help;
  // Not in the catalog-only setup, where the order tools it names do not exist.
  if (code === 'REQUOTE_REQUIRED' && reason === 'quote_not_payable' && help !== CATALOG_CREDENTIAL_REQUIRED) return ERROR_MESSAGES.REQUOTE_REQUIRED + CHECK_ORDERS_FIRST;
  if (code === 'PURCHASE_PAUSED' && reason === DELEGATION_CLOSED) return DELEGATION_CLOSED_MESSAGE;
  if (code === 'INPUT_REQUIRED') {
    if (Object.hasOwn(INPUT_REASONS, reason)) return INPUT_REASONS[reason]!;
    // Custom amounts switched off: the Router does not know face_amount and asks for the package.
    if (!reason && !info.allowed && info.fields?.length === 1 && info.fields[0] === 'package_id') {
      return 'A package_id is required: custom amounts are not accepted right now. Choose a package from gift_product_detail.';
    }
  }
  return ERROR_MESSAGES[code] ?? `The gift purchase API refused the request (${code}).`;
}

const UNKNOWN_CREATE =
  'The outcome is UNKNOWN: the order may already exist. Do not pay anything, do not request a new quote and do not start another order. ' +
  'To find out, call gift_create_order again with the SAME quote_id and the SAME idempotency_key (never a new key; an order that exists is returned, not created twice), ' +
  'or check gift_list_orders and then gift_order_status.';
const UNKNOWN_QUOTE =
  'The outcome is UNKNOWN: no quote can be shown, but a supplier invoice may have been reserved and counts toward the limits. Nothing was ordered and nothing may be paid. ' +
  'Do not try other amounts or coins to get around this. Ask for the same quote at most once more, after a minute.';
/** Added to a refused credential on an order POST: a credential can end while the call runs, so an order may exist. */
const CREATE_UNAUTHENTICATED =
  'If this credential worked before, the order may exist all the same: do not pay anything, and check gift_list_orders and then gift_order_status with a working credential before ordering again. ';
/** Added to REQUOTE_REQUIRED quote_not_payable: the supplier invoice behind the quote may already belong to an order (for example of a quote with another coin). */
const CHECK_ORDERS_FIRST = ' Check gift_list_orders and then gift_order_status first: this gift may already have an order.';
const ORDER_MISMATCH =
  'The answer is not for the requested order, so nothing from it is shown and nothing may be paid. Do not order again: check gift_list_orders later, or contact Rozo support.';
/** The Router answered with an order other than the requested one. */
class OrderMismatch extends Error {}
const PRODUCT_MISMATCH =
  'The answer is not for the requested product, so nothing from it is shown. Check the product_id with gift_catalog_search and try again later.';
/** The Router answered with a product other than the requested one. */
class ProductMismatch extends Error {}
const PRODUCT_INCOMPLETE =
  'The gift catalog answered without complete purchase details for this product (amounts, currency or payment sources), so nothing from it is shown. ' +
  'Do not tell the user that it can be bought or is in stock. Check again later.';
/** The Router's product detail lacks a part a purchase needs (see hasPurchaseDetails). */
class ProductIncomplete extends Error {}
const UNKNOWN_READ = 'The gift purchase API could not be reached or gave an answer that could not be read. Check again later.';

interface GiftResponse {
  status: number;
  json: any;
  retryAfter: number | null;
}

class GiftUnreachable extends Error {}

/**
 * Every Router call goes here: pinned https origin and path, redirects refused
 * (fetch would forward the Authorization header), shared timeout.
 */
async function giftCall(
  fetchFn: FetchLike,
  method: 'GET' | 'POST',
  path: string,
  credential: string | null,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<GiftResponse> {
  const u = new URL(path, GIFT_ORIGIN);
  if (u.origin !== GIFT_ORIGIN || !ALLOWED_PATHS.test(u.pathname) || u.username || u.password) {
    throw new Error('gift url not on the pinned origin');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res: Response;
  let text: string;
  try {
    res = await fetchFn(u.toString(), {
      method,
      headers: {
        accept: 'application/json',
        'user-agent': CLIENT_LABEL,
        'x-rozo-client': CLIENT_LABEL,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        ...extraHeaders,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      // workerd rejects redirect: 'error', which would fail every call; 'manual' returns the 3xx, refused below.
      redirect: 'manual',
    });
    text = await res.text();
  } catch {
    throw new GiftUnreachable('gift upstream request failed');
  } finally {
    clearTimeout(timer);
  }
  if (res.status >= 300 && res.status < 400) throw new GiftUnreachable('redirect refused');
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  const ra = (res.headers.get('retry-after') ?? '').trim();
  return { status: res.status, json, retryAfter: /^\d{1,9}$/.test(ra) ? Number(ra) : null };
}

type Kind = 'read' | 'quote' | 'create';
const unknownText = (kind: Kind): string => (kind === 'create' ? UNKNOWN_CREATE : kind === 'quote' ? UNKNOWN_QUOTE : UNKNOWN_READ);

/** Map a non-2xx Router response to a structured tool error that keeps the server code and fields. */
function fromResponse(kind: Kind, res: GiftResponse, extra: Record<string, unknown> = {}, help = CREDENTIAL_REQUIRED, chains: Chains = OFFERED): ToolResult {
  const info = errorView(res.json, chains);
  const serverCode: string | null = info.error ?? null;
  if (res.status === 404 && !serverCode) return fail('GIFT_NOT_AVAILABLE', NOT_AVAILABLE, { ...extra, httpStatus: 404 });
  const code = serverCode ?? (res.status === 429 ? 'RATE_LIMITED' : null);
  const more: Record<string, unknown> = { ...extra, httpStatus: res.status };
  for (const k of ['reason', 'fields', 'allowed'] as const) if (info[k] !== undefined) more[k] = info[k];
  if (res.status === 429) more.retry_after = res.retryAfter;
  if (!code || (res.status >= 500 && code !== 'PURCHASE_PAUSED')) {
    // Undocumented failure: for an order POST the order may have been recorded.
    return fail('OUTCOME_UNKNOWN', unknownText(kind), { ...more, ...(code ? { cause: code } : {}) });
  }
  const wait = res.status !== 429 ? '' : res.retryAfter !== null ? ` Wait ${res.retryAfter} seconds before trying again.` : ' Wait before trying again.';
  return fail(code, errorMessage(kind, code, info, help) + wait, more);
}

function fromThrown(kind: Kind, extra: Record<string, unknown> = {}): ToolResult {
  return fail('OUTCOME_UNKNOWN', unknownText(kind), extra);
}

/** A value of a response view, complete ("?" when it was dropped). Never cut here: the views bound every length. */
function s(v: unknown): string {
  return typeof v === 'string' || typeof v === 'number' ? clean(v) : '?';
}

function money(m: any): string {
  return m && typeof m === 'object' ? `${s(m.amount)} ${s(m.currency)}` : '?';
}

function chainLabel(id: unknown): string {
  const k = s(id);
  const chain = OFFERED_WITH_STELLAR.get(k);
  return chain ? `${chain.name} (chainId ${k})` : `chainId ${k}`;
}

/** How a network fee is described: added on top of the total, nothing added (Stellar, see amountFitsTotal), or, when the paying chain is not known, the amount alone. */
type FeeSide = 'added' | 'none' | 'unknown';
/** The Router's fees, with its own amounts; nothing is added up here. */
function feeText(x: any, side: FeeSide): string {
  return (
    (x?.service_fee ? `; service_fee ${money(x.service_fee)} (included in total)` : '') +
    (x?.network_fee && side !== 'none' ? `; network_fee ${money(x.network_fee)}${side === 'added' ? ' (added on the paying side, not in total)' : ''}` : '')
  );
}

// ---- Response views: only documented fields with the documented shape are kept ----

/** Returns the value to keep, or undefined to drop the field. */
type Shape = (v: unknown) => unknown;
const match = (re: RegExp): Shape => (v) => (typeof v === 'string' && re.test(v) ? v : undefined);
const oneOf = (...values: unknown[]): Shape => (v) => (values.includes(v) ? v : undefined);
const orNull = (shape: Shape): Shape => (v) => (v === null ? null : shape(v));
const count: Shape = (v) => (Number.isSafeInteger(v) && (v as number) >= 0 ? v : undefined);
const label = (max: number): Shape => (v) => (typeof v === 'string' && v.length <= max && !/\p{Cc}/u.test(v) ? v : undefined);
const list = (shape: Shape): Shape => (v) => (Array.isArray(v) ? v.map(shape).filter((x) => x !== undefined) : undefined);
const fields = (shapes: Record<string, Shape>) => (v: unknown): Record<string, any> | undefined => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, any> = {};
  for (const [k, shape] of Object.entries(shapes)) {
    const x = Object.hasOwn(v, k) ? shape((v as Record<string, unknown>)[k]) : undefined;
    if (x !== undefined) out[k] = x;
  }
  return out;
};

/** The Router's plain decimal: at most 30 integer digits and 18 decimals, no exponent, always a string. */
const DECIMAL_RE = /^(?:0|[1-9]\d{0,29})(?:\.\d{1,18})?$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const CHAIN_RE = /^\d{1,12}$/;
const SYMBOL_RE = /^[A-Za-z0-9]{1,16}$/;
/** A UTC time that exists: Date.parse alone turns 2026-02-30 into March 2, so the calendar fields must survive a round trip. */
const time: Shape = (v) => {
  if (typeof v !== 'string' || !ISO_RE.test(v)) return undefined;
  const ms = Date.parse(v);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 19) === v.slice(0, 19) ? v : undefined;
};
const decimal = match(DECIMAL_RE), face = match(FACE_RE), symbol = match(SYMBOL_RE);
const uuid = match(UUID_RE), productId = match(PRODUCT_RE), packageId = label(256);
/** Reason codes are fixed words, for example quote_expired; digits are refused so nothing code-like passes. */
const reasonCode = match(/^[a-z]+(?:_[a-z]+)*$/);
const amountFields = fields({ amount: orNull(decimal), currency: symbol, bps: count });
/** An amount that is present but unusable stays visible as {}, so amountsComplete refuses it instead of missing it. */
const amountOf: Shape = (v) => amountFields(v) ?? {};
/** Every amount the user has to confirm is there and exact. Optional ones count only when the Router sent them. */
const amountsComplete = (x: any): boolean =>
  ['face', 'total', 'service_fee'].every((k) => x[k]) &&
  ['face', 'supplier', 'total', 'service_fee', 'network_fee', 'source_estimate'].every((k) => x[k] === undefined || (typeof x[k].amount === 'string' && typeof x[k].currency === 'string'));
/** A chain this server offers as a payment source. */
const sourceChain = (chains: Chains): Shape => (v) => (typeof v === 'string' && chains.has(v) ? v : undefined);
const sourceOf = (chains: Chains) => fields({ chainId: sourceChain(chains), tokenSymbol: symbol });
/** A pair of the table or nothing. */
const pairOf = (chains: Chains): Shape => (v) => {
  const p = sourceOf(chains)(v);
  return offersToken(chains, p?.chainId, p?.tokenSymbol) ? p : undefined;
};
/** The pairs of a product. Without the mode, which is not shown, the ones of USDC on Stellar are the same: it is listed once. */
const pairsOf = (chains: Chains): Shape => (v) =>
  (list(pairOf(chains))(v) as { chainId: string; tokenSymbol: string }[] | undefined)?.filter(
    (p, i, all) => p.chainId !== STELLAR || all.findIndex((x) => x.chainId === STELLAR && x.tokenSymbol === p.tokenSymbol) === i,
  );
const rangeOf = fields({ min: face, max: face, step: face, currency: symbol });

const CATALOG_ITEM = {
  product_id: productId, brand: label(200), category: oneOf('gift_card'), country: match(/^[A-Z]{2}$/), face_currency: match(/^[A-Z]{3}$/),
  inventory_status: oneOf('available', 'sold_out', 'unknown'), observed_at: orNull(time), purchase_status: oneOf('buyable', 'browse_only'),
};
const catalogView = fields({ items: list(fields(CATALOG_ITEM)), total: count, next_cursor: orNull(match(CURSOR_RE)) });
/** A catalog item has every field the Router always sends (all but observed_at), each readable. */
const itemComplete = (i: any): boolean => Object.keys(CATALOG_ITEM).every((k) => k === 'observed_at' || (typeof i[k] === 'string' && i[k].trim() !== ''));
/**
 * One page of a search. undefined (an unreadable answer) without `items` or with any incomplete item: neither "no
 * products" nor a partial list. The cursor is a page offset, so one that is not ahead of the page asked for would repeat pages;
 * it is dropped.
 */
function searchView(raw: any, sentCursor: string | undefined): Record<string, any> | undefined {
  const out = catalogView(raw);
  if (!out?.items || out.items.length !== raw.items.length || !out.items.every(itemComplete)) return undefined;
  if (typeof out.next_cursor === 'string' && Number(out.next_cursor) <= Number(sentCursor ?? '0')) delete out.next_cursor;
  return out;
}
const typeWord = oneOf('object', 'string');
const names = list(match(/^[A-Za-z][A-Za-z_-]{0,63}$/));
const detailView = (chains: Chains) => fields({
  ...CATALOG_ITEM,
  packages: list(fields({ package_id: packageId, face_amount: face })),
  range: rangeOf,
  // The JSON Schema of a quote request, without its free-text descriptions.
  purchase_schema: fields({
    type: typeWord, required: names, additionalProperties: oneOf(false), oneOf: list(fields({ required: names })),
    properties: fields({
      product_id: fields({ const: productId }),
      package_id: fields({ type: typeWord, enum: list(packageId) }),
      face_amount: fields({ type: typeWord, 'x-minimum': face, 'x-maximum': face, 'x-step': face, 'x-step-origin': face }),
      source: fields({
        type: typeWord, required: names, additionalProperties: oneOf(false),
        properties: fields({ chainId: fields({ type: typeWord, enum: list(sourceChain(chains)) }), tokenSymbol: fields({ type: typeWord }) }),
        'x-allowed-pairs': pairsOf(chains),
      }),
    }),
  }),
});
/** The detail of the product asked for. undefined (an unreadable answer) when a field the Router always sends is missing or unusable. */
function requestedProduct(raw: any, id: string, chains: Chains): Record<string, any> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (raw.product_id !== id) throw new ProductMismatch();
  const d = detailView(chains)(raw);
  const complete =
    d && itemComplete(d) && Object.keys(d.purchase_schema ?? {}).length > 0 &&
    d.packages?.length === raw.packages?.length && d.packages?.every((p: any) => p.package_id?.trim() && p.face_amount);
  return complete ? d : undefined;
}
/** A range with exact positive min, max and step, min not above max. */
function rangeUsable(r: any): boolean {
  const min = hundredths(r?.min), max = hundredths(r?.max);
  return !!min && !!max && !!hundredths(r.step) && min <= max;
}
/**
 * Whether a detail that requestedProduct accepted also says how to buy, as the Router's catalogDetail always does:
 * the schema names this product, exactly the listed packages, the range when there is one (never one without the
 * other) and the payment sources. Empty lists are valid answers (sold out, unknown stock): see notForSale.
 * Sources are read from `raw`, because the view drops the ones not offered here.
 */
function hasPurchaseDetails(raw: any, d: Record<string, any>): boolean {
  const props = d.purchase_schema.properties, rawProps = raw.purchase_schema.properties;
  if (props?.product_id?.const !== d.product_id) return false;
  const ids: string[] = d.packages.map((p: any) => p.package_id);
  const listed = props.package_id?.enum;
  if (listed?.length !== ids.length || rawProps.package_id.enum.length !== ids.length) return false;
  // Same length, no id twice and every id listed: the two sets are equal.
  if (new Set(ids).size !== ids.length || !ids.every((id) => listed.includes(id)) || !d.packages.every((p: any) => hundredths(p.face_amount))) return false;
  const r = d.range, f = props.face_amount;
  const rangeMatches =
    raw.range === undefined ? rawProps.face_amount === undefined
    : rangeUsable(r) && r.currency === d.face_currency && f?.['x-minimum'] === r.min && f['x-maximum'] === r.max && f['x-step'] === r.step;
  if (!rangeMatches) return false;
  const chains = rawProps.source?.properties?.chainId?.enum, pairs = rawProps.source?.['x-allowed-pairs'];
  return (
    Array.isArray(chains) && Array.isArray(pairs) &&
    pairs.every((p) => typeof p?.chainId === 'string' && p.chainId !== '' && chains.includes(p.chainId) && symbol(p.tokenSymbol) !== undefined)
  );
}
const quoteFields = (chains: Chains) => fields({
  quote_id: orNull(uuid), status: oneOf('payable', 'indicative'), reason: reasonCode, product_id: productId, package_id: orNull(packageId), amount_type: oneOf('custom'),
  face: amountOf, supplier: amountOf, service_fee: amountOf, network_fee: amountOf, total: amountOf, source: sourceOf(chains), source_estimate: amountOf, expires_at: orNull(time),
});
interface QuoteChoice { product_id: string; package_id?: string; face_amount?: string; source: { chainId: string; tokenSymbol: string; stellarWallet?: true } }
/**
 * Whether a quote is not clearly the answer to this request. Raw values, so an unreadable one counts. product_id,
 * and package_id for a package, must be there; without a source or face the quote is refused as incomplete later.
 */
function differs(raw: any, asked: QuoteChoice): boolean {
  const other = (v: unknown, want: string) => v !== undefined && v !== want;
  if (raw.product_id !== asked.product_id || other(raw.source?.chainId, asked.source.chainId)) return true;
  if (raw.source?.tokenSymbol !== undefined && String(raw.source.tokenSymbol).toUpperCase() !== asked.source.tokenSymbol.toUpperCase()) return true;
  // Another way to receive on Stellar (an address of its own, a contract) cannot be paid with what is shown here.
  if (asked.source.stellarWallet && (raw.source?.stellarWallet !== true || Object.hasOwn(raw.source, 'intent'))) return true;
  if (asked.package_id !== undefined) return raw.package_id !== asked.package_id || raw.amount_type === 'custom';
  // A custom amount equal to a package may come back as that package, so the value decides.
  const amount = raw.face?.amount;
  return amount !== undefined && hundredths(amount) !== hundredths(asked.face_amount);
}
/** Above zero and a whole number of 10^-7, the smallest unit on Stellar. */
function payableOnStellar(amount: unknown): boolean {
  const v = atto(amount);
  return v !== null && v > 0n && v % 10n ** 11n === 0n;
}
/**
 * A payable quote loses its quote_id when it cannot be confirmed: its id,
 * source or any amount is not exact, or expires_at is missing, invalid or not
 * ahead of nowMs. On Stellar the total is the amount to send, so it has to be payable there.
 * An answer for another choice than `asked` shows nothing of it.
 */
function quoteView(raw: unknown, nowMs: number, asked: QuoteChoice, chains: Chains): Record<string, any> | undefined {
  const q = quoteFields(chains)(raw);
  // Neither payable nor indicative: an unreadable answer, and an invoice may have been reserved.
  if (!q?.status) return undefined;
  if (differs(raw, asked)) return { status: 'not_orderable', reason: 'quote_mismatch', quote_id: null };
  if (q.status !== 'payable') return { ...q, quote_id: null };
  const complete = q.quote_id && q.source?.chainId && q.source.tokenSymbol && q.supplier && amountsComplete(q) && (!asked.source.stellarWallet || payableOnStellar(q.total.amount));
  const expires = typeof q.expires_at === 'string' ? Date.parse(q.expires_at) : NaN;
  // gift_create_order gets the confirmed total as a number only, and an order total is in USDC: so is the quote's.
  const reason = !complete ? 'amount_not_exact' : q.total?.currency !== 'USDC' ? 'total_not_usdc' : Number.isNaN(expires) ? 'expires_at_invalid' : expires <= nowMs ? 'expired' : null;
  return reason ? { ...q, status: 'not_orderable', reason, quote_id: null } : q;
}
/** Every order field except next_action, which has its own rules (see orderView). */
const orderFields = fields({
  order_id: uuid, product_id: productId, brand: label(200), country: match(/^[A-Z]{2}$/), package_id: orNull(packageId), amount_type: oneOf('custom'),
  face: amountOf, total: amountOf, service_fee: amountOf, network_fee: amountOf, paid: amountOf,
  payment_status: oneOf('awaiting_funds', 'received', 'review_required', 'expired'), payment_detected: oneOf(true, false),
  payout: fields({ status: oneOf('none', 'started', 'completed'), tx_hash: match(/^0x[0-9a-fA-F]{64}$/) }),
  supplier_settlement: fields({ status: oneOf('none', 'paying', 'paid', 'unknown') }),
  fulfillment_status: oneOf('pending', 'processing', 'ready_to_claim', 'completed', 'review_required'),
  case_reason: match(/^[A-Z]+(?:_[A-Z]+)*(?::(?:HTTP_\d{1,3}|[A-Z]+(?:_[A-Z]+)*))?$/), created_at: time, updated_at: time,
});
const allowedSources = (v: unknown, chains: Chains): Record<string, unknown> | undefined => {
  // UNSUPPORTED_SOURCE: a map of chainId -> token symbols.
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const kept = Object.entries(v).filter(([, x]) => Array.isArray(x)).map(([k, x]) => [k, (x as unknown[]).filter((t) => offersToken(chains, k, t))] as const).filter(([, x]) => x.length);
  return kept.length ? Object.fromEntries(kept) : undefined;
};
const allowedInputs = fields({ product_id: list(productId), package_id: list(packageId), face_amount: list(face), range: rangeOf });
/** The Router lists at most this many orders and has no further pages. */
const LIST_MAX = 20;
const STORED_LIST = 'These are stored states and can be out of date: this list alone never shows that an order is unpaid or that a new order is safe. Call gift_order_status before the user pays or orders again.';
/** Added to a repeated create, unless its next_action already says so. */
const STORED_ORDER = ' This is the stored state and may be out of date: call gift_order_status with this order_id for the live state before the user pays, orders again or contacts support.';
const NO_ORDERS =
  'No gift card orders are listed. This alone does not show that a new order is safe: after a gift_create_order with an unknown outcome, repeat that same call with the same quote_id and idempotency_key.';
const ERROR_CODES = [...Object.keys(ERROR_MESSAGES), 'DELEGATION_LIMIT_REACHED', 'JSON_REQUIRED', 'BODY_TOO_LARGE', 'HTTPS_REQUIRED'];
const errorFields = fields({ error: oneOf(...ERROR_CODES), reason: reasonCode, fields: names });
function errorView(json: any, chains: Chains): Record<string, any> {
  const out = errorFields(json) ?? {};
  const allowed = out.error === 'UNSUPPORTED_SOURCE' ? allowedSources(json.allowed, chains) : allowedInputs(json?.allowed);
  if (allowed && Object.keys(allowed).length) out.allowed = allowed;
  return out;
}

/**
 * A payment value exactly as the Router sent it, never cut. null when it is not a string, is empty
 * or would be altered by output cleaning: such a value is never shown.
 */
function exact(v: unknown): string | null {
  return typeof v === 'string' && v !== '' && !/\s/.test(v) && clean(v) === v ? v : null;
}

/** The payment fields this server understands. Any other one may matter for the payment, so its presence blocks it. */
const PAYMENT_KEYS = new Set(['rozoPaymentId', 'chainId', 'tokenSymbol', 'tokenAddress', 'amount', 'receiverAddress', 'memo', 'decimals']);
/** The mint of wrapped SOL: a token contract like those of BRIDGE_CHAINS, but SOL has no address in the table. */
const WRAPPED_SOL = 'So11111111111111111111111111111111111111112';
/**
 * A valid address (on Solana any 32 bytes: a deposit address need not be a wallet on the curve) that is
 * not a burn address or a token contract, of this chain or another one: money sent there is lost.
 */
const validDestination = (family: OfferedChain['family'], a: string): boolean =>
  !isBurnOrToken(family, a) && a !== WRAPPED_SOL && (family === 'solana' ? solanaBytes(a) : canonicalAddress(family, a)) !== null;
/** The table row of an instruction, or null. EVM addresses without letter case; on Stellar the issuer, also written "USDC:<issuer>"; a native coin only with the Router's marker "native". */
function tokenRow(chain: OfferedChain, p: any): OfferedToken | null {
  if (!Object.hasOwn(chain.tokens, p.tokenSymbol)) return null;
  const row = chain.tokens[p.tokenSymbol]!;
  const same =
    sameAddress(chain.family, p.tokenAddress, row.address) ||
    (chain.family === 'stellar' && p.tokenAddress === tokenRef(BRIDGE_CHAINS.stellar, row.address, p.tokenSymbol));
  return same ? row : null;
}

/** An exact decimal (DECIMAL_RE) as a whole number of 10^-18, or null. No floats. */
function atto(v: unknown): bigint | null {
  if (decimal(v) === undefined) return null;
  const [whole, frac = ''] = (v as string).split('.');
  return BigInt(whole + frac.padEnd(18, '0'));
}
/**
 * How far a stablecoin amount may be above the order total: this percentage, plus this many whole tokens but never more than
 * the total itself. An engineering guard, not a Router rule. It is above any network and bridge fee known here (at most 0.10
 * plus a fraction of a percent) and bounds the amount to 2.1 times a total up to 10, and to 10% plus 10 above a larger one.
 */
const PAY_MAX_EXTRA_PERCENT = 10n;
const PAY_MAX_EXTRA_FLAT = 10n;
/**
 * Whether the amount to send can belong to the order. The Router prices a stablecoin 1:1 and adds the network and
 * bridge fee on the paying side, so the amount is the order total or somewhat more, up to
 * PAY_MAX_EXTRA_PERCENT and min(PAY_MAX_EXTRA_FLAT, total) on top. SOL has no stated price to compare with; the user confirms that amount.
 * On Stellar it has to be exactly the total, the only amount the user has confirmed: the quote names no other amount to send.
 */
function amountFitsTotal(family: AddressFamily, row: OfferedToken, amount: unknown, total: any): boolean {
  if (row.address === NATIVE) return true;
  const send = atto(amount), settles = total?.currency === 'USDC' ? atto(total.amount) : null;
  if (send === null || settles === null) return false;
  if (family === 'stellar') return send === settles;
  const flat = PAY_MAX_EXTRA_FLAT * 10n ** 18n;
  return send >= settles && send <= settles + (settles * PAY_MAX_EXTRA_PERCENT) / 100n + (settles < flat ? settles : flat);
}

const STELLAR_MEMO_RE = /^[0-9]{8}$/;
/**
 * Whether an instruction is the one Stellar mode offered here: marked stellarWallet, the memo a string of 8 digits (never
 * a number, which would lose leading zeros) and the address exactly the known shared one. The whole address is
 * compared: there are fake ones with the same last characters.
 */
const stellarInstruction = (p: any): boolean =>
  p.stellarWallet === true && typeof p.memo === 'string' && STELLAR_MEMO_RE.test(p.memo) && sha256Hex(p.receiverAddress) === STELLAR_HUB_SHA256;

/** The validated payment instruction, or why it is not shown: some part is missing, unknown, not exact or not payable. */
function paymentOf(na: any, total: unknown, chains: Chains): { payment: Record<string, unknown> } | { reason: string } {
  const invalid = { reason: 'instruction_invalid' };
  const p = na?.payment;
  if (!p || typeof p !== 'object' || Array.isArray(p) || time(na.pay_by) === undefined) return invalid;
  const stellar = p.chainId === STELLAR;
  if (Object.keys(p).some((k) => !PAYMENT_KEYS.has(k) && !(stellar && k === 'stellarWallet'))) return invalid;
  // A JSON number may already have lost digits in parsing, so only a decimal string is an exact amount.
  if (decimal(p.amount) === undefined || !/[1-9]/.test(p.amount)) return invalid;
  if (symbol(p.tokenSymbol) === undefined) return invalid;
  const chain = chains.get(p.chainId);
  if (!chain) return invalid;
  if (exact(p.rozoPaymentId) === null || exact(p.receiverAddress) === null) return invalid;
  // The Router always sends tokenAddress ("native" for SOL). An empty one matches no row: see tokenRow.
  if (p.tokenAddress !== '' && exact(p.tokenAddress) === null) return invalid;
  // By presence, not truthiness: the memo "0" is a memo.
  if (Object.hasOwn(p, 'memo') && exact(p.memo) === null) return invalid;
  if (Object.hasOwn(p, 'decimals') && count(p.decimals) === undefined) return invalid;
  if (isBlacklisted(p.receiverAddress)) return { reason: 'blocked_destination' };
  if (!validDestination(chain.family, p.receiverAddress)) return { reason: 'bad_destination' };
  if (stellar && !stellarInstruction(p)) return invalid;
  const row = tokenRow(chain, p);
  if (!row) return { reason: 'token_not_recognised' };
  // The Router sends decimals only for some tokens; the row's value is the one that counts.
  if (Object.hasOwn(p, 'decimals') && p.decimals !== row.decimals) return { reason: 'decimals_mismatch' };
  // More decimals than the token has, trailing zeros included: not an amount of this token.
  if ((p.amount.split('.')[1] ?? '').length > row.decimals) return { reason: 'amount_precision' };
  if (!amountFitsTotal(chain.family, row, p.amount, total)) return { reason: 'amount_unexpected' };
  return { payment: { ...p, ...(stellar ? { memoType: 'text' } : {}) } };
}

/**
 * Chains whose deposit address can be shared, so that only a memo (Stellar) or
 * comment (TON) tells the payment apart. The Router also gives some orders
 * their own address and then sends no memo, but its instruction does not say
 * which case it is, so one without a memo is not shown. TON is not offered,
 * Stellar only with EXPOSE_GIFT_STELLAR.
 */
const MEMO_CHAINS: ReadonlySet<string> = new Set(['1500', '1600']);
const memoMissing = (p: any): boolean => MEMO_CHAINS.has(String(p?.chainId)) && (p.memo === undefined || p.memo === null || p.memo === '');

/** Why an order must not be paid now, or null when it is in the Router's awaiting-payment state. */
function notPayable(o: any): string | null {
  if (o.payment_detected !== undefined && o.payment_detected !== false) return 'payment_detected';
  if (o.payment_status === 'received' || Object.hasOwn(o, 'paid')) return 'payment_received';
  if (o.payment_status === 'review_required' || o.fulfillment_status === 'review_required') return 'under_review';
  if (o.payment_status === 'expired') return 'expired';
  const waiting =
    o.payment_status === 'awaiting_funds' && o.fulfillment_status === 'pending' && o.payout?.status === 'none' && o.supplier_settlement?.status === 'none';
  return waiting ? null : 'not_awaiting_payment';
}

/** The Router accepts a payment only when it is confirmed before pay_by; a later one needs manual review. So none is started in the last minutes (an engineering guard, not a Router rule). */
const PAY_MARGIN_MS = 2 * 60_000;
/**
 * next_action as shown to the agent. The only place a payment instruction can
 * pass: the order has an id and awaits payment, none was detected, pay_by is
 * more than PAY_MARGIN_MS ahead of nowMs, its chain and token are in `chains`, and every field is valid.
 * Otherwise a `pay` action becomes { type: "do_not_pay", reason } with no
 * payable field, in the structured result as well as in the summary.
 *
 * confirmed: what the caller says the user confirmed. Without it, or when the product, total, chain or token of the order
 * differs, there is no instruction either. For a stored order (a list, a repeated create) see storedOrderView, which
 * never lets a `pay` through.
 */
function nextActionView(o: any, nowMs: number, confirmed: Confirmed | null, chains: Chains): Record<string, unknown> | undefined {
  const na = o.next_action;
  if (na?.type === 'pay') {
    const chainId = na.payment?.chainId;
    const reason =
      (uuid(o.order_id) === undefined ? 'order_id_missing' : null) ??
      notPayable(o) ??
      (time(na.pay_by) !== undefined && Date.parse(na.pay_by) <= nowMs ? 'expired'
      : time(na.pay_by) !== undefined && Date.parse(na.pay_by) <= nowMs + PAY_MARGIN_MS ? 'window_closing'
      : typeof chainId === 'string' && !chains.has(chainId) ? 'chain_not_offered_here'
      : memoMissing(na.payment) ? 'memo_missing'
      : amountsComplete(orderFields(o)) ? null
      : 'instruction_invalid');
    // The text of this reason lets the user pay elsewhere, so an order that is not the confirmed one says that instead.
    const other = reason === 'chain_not_offered_here' && confirmed ? confirmationReason(orderFields(o), o, confirmed) : null;
    if (other) return { type: 'do_not_pay', reason: other };
    const checked = reason ? { reason } : paymentOf(na, o.total, chains);
    if (!('payment' in checked)) return { type: 'do_not_pay', reason: checked.reason };
    if (!confirmed) return { type: 'do_not_pay', reason: 'confirmation_missing', pass: [...CONFIRMED_ARGS] };
    const differs = confirmationReason(orderFields(o), o, confirmed);
    if (differs) return { type: 'do_not_pay', reason: differs };
    return { type: 'pay', payment: checked.payment, pay_by: na.pay_by };
  }
  if (na?.type === 'open_owner_claim_page') {
    const url = typeof na.url === 'string' && /^https:\/\/gift\.rozo\.ai\/claim-pk\/[0-9a-f-]{36}$/.test(na.url) && na.url.endsWith(`/${o.order_id}`) ? na.url : undefined;
    return { type: na.type, ...(url ? { url } : {}) };
  }
  return fields({ type: oneOf('claim_with_guest_session', 'wait', 'requote', 'contact_support', 'none'), poll_after_seconds: count })(na);
}

/** An order that will ask for a payment later: the Router still prepares its instruction. */
const notOpenYet = (o: any): boolean => o.next_action?.type === 'wait' && o.payment_status === 'awaiting_funds' && o.payment_detected !== true;
/** An order the Router answered for just now: a new one (201), or one read by its id. */
function orderView(raw: unknown, nowMs: number, confirmed: Confirmed | null, chains: Chains): Record<string, any> | undefined {
  const out = orderFields(raw);
  if (!out) return undefined;
  const next = nextActionView(raw, nowMs, confirmed, chains);
  // Not open for payment yet: the product and total can be compared already, the source once there is an instruction.
  const differs = confirmed && notOpenYet({ ...out, next_action: next }) ? confirmationReason(out, raw, confirmed) : null;
  if (differs) return { ...out, next_action: { type: 'do_not_pay', reason: differs } };
  return next ? { ...out, next_action: next } : out;
}
/** Reasons that rest on the stored state, or whose text lets the user pay elsewhere: a stored order may be paid already. */
const STATE_REASONS: ReadonlySet<unknown> = new Set(['expired', 'window_closing', 'not_awaiting_payment', 'chain_not_offered_here', 'confirmation_missing']);
/**
 * An order as the Router stored it (a list, a repeated create), without a new look for a payment: it may have been
 * paid since. So it is never shown as unpaid or expired, nor with a payment instruction or the advice to quote again:
 * payment_status is then "not_refreshed" and next_action sends the caller to gift_order_status. Nor is it shown as
 * ready to claim, because it may have been claimed since. What a stored order says about a payment that was seen, a
 * review or a finished order stays as it is.
 */
function storedOrderView(raw: unknown, nowMs: number, chains: Chains): Record<string, any> | undefined {
  const o = orderView(raw, nowMs, null, chains);
  if (!o) return undefined;
  const seen = o.payment_status === 'received' || o.payment_status === 'review_required' || o.payment_detected === true || Object.hasOwn(o, 'paid');
  if (o.payment_status !== 'received' && o.payment_status !== 'review_required') o.payment_status = 'not_refreshed';
  if (o.fulfillment_status === 'ready_to_claim') o.fulfillment_status = 'not_refreshed';
  if (o.payment_detected === false) delete o.payment_detected;
  const next = o.next_action, type = next?.type;
  const keep =
    type === 'do_not_pay' ? !STATE_REASONS.has(next.reason)
    : type === 'contact_support' || (seen && (type === 'wait' || type === 'none'));
  return keep ? o : { ...o, next_action: { type: 'read_order_status' } };
}
/** One order fetched by its id: an answer for any other order, or without an id, is refused as a whole. */
function requestedOrder(raw: unknown, id: string, nowMs: number, confirmed: Confirmed | null, chains: Chains): Record<string, any> | undefined {
  const o = orderView(raw, nowMs, confirmed, chains);
  if (o && o.order_id?.toLowerCase() !== id.toLowerCase()) throw new OrderMismatch();
  return o;
}
/** undefined (an unreadable answer) without a list or with an entry that has no order id, which the Router always sends: never "no orders", which could lead to a second purchase. */
function ordersView(raw: any, nowMs: number, chains: Chains): Record<string, any> | undefined {
  if (!Array.isArray(raw?.orders)) return undefined;
  const orders = raw.orders.map((o: unknown) => storedOrderView(o, nowMs, chains));
  return orders.some((o: any) => !o?.order_id) ? undefined : { orders };
}
/** What the user confirmed: the values of the payable quote, repeated in gift_create_order and gift_order_status. */
interface Confirmed { product_id: string; total: string; chainId: string; tokenSymbol: string }
const CONFIRMED_ARGS = ['product_id', 'total', 'chainId', 'tokenSymbol'] as const;
/** The confirmed values of a call, or null unless all four are there. */
function confirmedOf(args: { product_id?: string; total?: string; chainId?: string | number; tokenSymbol?: string }): Confirmed | null {
  const { product_id, total, chainId, tokenSymbol } = args;
  if (product_id === undefined || total === undefined || chainId === undefined || tokenSymbol === undefined) return null;
  return { product_id: product_id.trim(), total: total.trim(), chainId: String(chainId), tokenSymbol: tokenSymbol.toUpperCase() };
}
/** Whether an order (view, and raw for its instruction) is the confirmed one. The order itself does not name its quote. */
function asConfirmed(o: any, raw: any, c: Confirmed): boolean {
  const p = raw?.next_action?.type === 'pay' ? raw.next_action.payment : undefined;
  return (
    o.product_id === c.product_id && o.total?.currency === 'USDC' && atto(o.total.amount) !== null && atto(o.total.amount) === atto(c.total) &&
    (p === undefined || (p?.chainId === c.chainId && p.tokenSymbol === c.tokenSymbol))
  );
}
/** Why an order is not the confirmed one, or null when it is. Without a product or total there is nothing to compare: the answer is incomplete. */
const confirmationReason = (o: any, raw: any, c: Confirmed): string | null =>
  asConfirmed(o, raw, c) ? null : o.product_id && o.total?.amount ? 'not_as_confirmed' : 'instruction_invalid';

/**
 * The fee side of a raw order. Only its payment instruction names the paying chain; an order without one does not say
 * it, and the chain the caller names proves nothing. While Stellar is not taken, every order is paid on another chain.
 */
function feeSideOf(raw: any, stellarTaken: boolean): FeeSide {
  if (!stellarTaken) return 'added';
  const chainId = raw?.next_action?.payment?.chainId;
  return chainId === undefined || chainId === null ? 'unknown' : String(chainId) === STELLAR ? 'none' : 'added';
}
/** One-paragraph summary of an order, from orderView output only (never from a raw Router order). side: see feeSideOf. */
function summarizeOrder(o: any, side: FeeSide): string {
  const head =
    `Order ${s(o?.order_id)} (${s(o?.brand)} ${choiceText(o)}, face ${money(o?.face)}, total ${money(o?.total)}${feeText(o, side)}): ` +
    `payment_status ${s(o?.payment_status)}; payout ${s(o?.payout?.status)}; supplier_settlement ${s(o?.supplier_settlement?.status)}; ` +
    `fulfillment_status ${s(o?.fulfillment_status)}.`;
  if (o?.payment_detected === true) return `${head} ${PAYMENT_SEEN}`;
  return `${head} ${nextActionText(o?.next_action)}${notOpenYet(o) ? NOT_OPEN_YET : ''}`;
}

/**
 * payment_detected: a payment was seen and is still confirming. Not the shared
 * FUNDS_SEEN_GUIDANCE: that one is for money on an earlier address and sends
 * the user to support, while this is the normal wait of an order.
 */
const PAYMENT_SEEN =
  'Next: funds were already seen for this order and are being confirmed. Do NOT pay again and do not create a replacement order; check again later with gift_order_status.';
const NOT_OPEN_YET =
  ' The payment instruction is not ready, so its network and coin are not checked yet. For it, call gift_order_status with this order_id and the product_id, total, chainId and tokenSymbol of the quote the user confirmed.';
const ASK_SUPPORT = `if it stays like this, contact Rozo support (${SUPPORT.email}) with the order_id.`;
/** Reasons of a do_not_pay action (see nextActionView). */
const DO_NOT_PAY: Record<string, string> = {
  payment_detected: PAYMENT_SEEN,
  payment_received: 'Next: do NOT pay. A payment for this order was already received; check again later with gift_order_status.',
  under_review: `Next: do NOT pay. This order needs manual review; contact Rozo support (${SUPPORT.email}) with the order_id.`,
  expired: `Next: do NOT pay. The payment window of this order has passed. If nothing was sent, get a new quote with gift_quote; if a payment was sent, contact Rozo support (${SUPPORT.email}) with the order_id.`,
  chain_not_offered_here:
    `Next: do NOT pay from here. If you already sent a payment for this order, do not pay again; check the order on the page where it was created, or contact Rozo support (${SUPPORT.email}) with the order_id. ` +
    'This order is paid on a network this connector does not offer, so its payment details are not shown. Only if nothing was sent can the user pay it on the page where they created it; check gift_order_status afterwards.',
  order_id_missing: 'Next: do NOT pay. This order came without a valid order id, so a payment could not be followed. Check gift_list_orders again later, or contact Rozo support.',
  token_not_recognised: `Next: do NOT pay. The token of this instruction is not one this connector recognises on that network. The user can check the order on the page where they created it, or contact Rozo support (${SUPPORT.email}) with the order_id.`,
  bad_destination: `Next: do NOT pay. The payment address is not a valid address on its network, or it is a token contract or burn address, where the money would be lost. Do NOT send anything; contact Rozo support (${SUPPORT.email}) with the order_id.`,
  blocked_destination: `Next: do NOT pay. The payment address matches a known compromised address. Do NOT send anything; contact Rozo support (${SUPPORT.email}) with the order_id.`,
  decimals_mismatch: `Next: do NOT pay. The instruction states other decimals than this token has, so its amount cannot be trusted. Contact Rozo support (${SUPPORT.email}) with the order_id.`,
  amount_precision: `Next: do NOT pay. The amount has more decimals than the token, so a wallet could not send it exactly. Contact Rozo support (${SUPPORT.email}) with the order_id.`,
  amount_unexpected: `Next: do NOT pay. The amount to send does not fit the total of this order. Do NOT send anything; contact Rozo support (${SUPPORT.email}) with the order_id.`,
  window_closing: `Next: do NOT pay. The payment window is about to close, and a payment that is confirmed too late is not applied automatically. If nothing was sent, wait until this order has expired and get a new quote with gift_quote; if a payment was sent, do not pay again and check gift_order_status.`,
  not_as_confirmed:
    'Next: do NOT pay. The product, total or payment source of this order is not the one given as confirmed by the user; perhaps another quote_id was used. Do not create another order now. ' +
    'Tell the user what this order is for. Never try other values to make the instruction appear: only if the user says that they want this order, and names its product, total, network and coin, call gift_order_status with those.',
  confirmation_missing:
    'Next: do NOT pay yet. The payment instruction is shown only when it can be compared with what the user confirmed. Call gift_order_status again with this order_id and product_id, total, chainId and tokenSymbol (total is total.amount of the quote). ' +
    'Take them from the quote the user confirmed, not from this answer; if you do not have them, ask the user. If a payment was already sent, do NOT pay again.',
  memo_missing:
    `Next: do NOT pay. Payments on this network can need a memo or comment, and the instruction came without one, so a payment might not be credited. The user can check this order on the Rozo gift page, or contact Rozo support (${SUPPORT.email}) with the order_id.`,
  not_awaiting_payment: `Next: do NOT pay. This order is not waiting for a payment. Check gift_order_status again; ${ASK_SUPPORT}`,
  instruction_invalid: `Next: do NOT pay. The payment instruction is incomplete or cannot be shown exactly here. Check gift_order_status again; ${ASK_SUPPORT}`,
};

function nextActionText(na: any): string {
  const type = na?.type;
  if (type === 'do_not_pay') return DO_NOT_PAY[na.reason] ?? DO_NOT_PAY.instruction_invalid!;
  if (type === 'pay') {
    const p = na.payment;
    return (
      `Next: pay exactly ${p.amount} ${p.tokenSymbol} on ${chainLabel(p.chainId)} (token ${p.tokenAddress}) ` +
      `to ${p.receiverAddress}${p.memo !== undefined ? ` with ${p.memoType === 'text' ? 'the text ' : ''}memo ${p.memo}` : ''} by ${na.pay_by}, once, from the user's own wallet. ` +
      `${p.amount} ${p.tokenSymbol} is the full amount to send (${p.chainId === STELLAR ? 'exactly the total above, no fee is added to it' : 'fees included; total above is only what the order settles'}): get the user's confirmation of this amount before they pay. ` +
      'Use only this server-returned instruction. The payment must be confirmed on the network before that time, so send it well ahead. ' +
      `If it was already sent, do NOT pay again: it can take a few minutes to show here.${p.tokenAddress === NATIVE ? ' This coin has no fixed price: if the amount is clearly more than the estimate of the quote, do not pay and ask the user.' : ''}` +
      (p.chainId === STELLAR ? ` ${STELLAR_TERMS}Copy the memo exactly, with its leading zeros.` : '')
    );
  }
  if (type === 'read_order_status') {
    return 'Next: this is the stored order; it does not show whether it was paid since. Before the user pays or orders again, call gift_order_status with this order_id for the live state; for a payment instruction it also needs the product_id, total, chainId and tokenSymbol the user confirmed. If the user has already sent a payment, do NOT pay again. Whether the card can be claimed also comes only from gift_order_status; claiming is done by the original buyer on the Rozo claim page.';
  }
  if (type === 'open_owner_claim_page') {
    return (
      `Next: the card is ready to claim ${na.url ? `at ${na.url}` : 'on the Rozo gift page'} . Only the original buyer can claim it there, with their Passkey. ` +
      'This tool cannot claim or reveal the card code.'
    );
  }
  if (type === 'wait') {
    const after = typeof na.poll_after_seconds === 'number' ? ` in about ${na.poll_after_seconds} seconds` : ' later';
    return `Next: wait; check again${after} with gift_order_status. There is nothing to pay now.`;
  }
  if (type === 'requote') return `Next: do NOT pay this order any more. If a payment was sent for it, do not pay again and do not buy a replacement; contact Rozo support (${SUPPORT.email}) with the order_id. Only if nothing was sent, get a new quote with gift_quote and ask the user to confirm it again.`;
  if (type === 'contact_support') return `Next: this order needs manual review; contact Rozo support (${SUPPORT.email}) with the order_id. Do not pay again.`;
  if (type === 'none') return 'Next: nothing to do.';
  return 'Next: check again later with gift_order_status; do not assume it was paid.';
}

/** The chosen package, or "custom amount" (the Router then sends package_id null, amount_type "custom"). */
function choiceText(x: any): string {
  return x?.amount_type === 'custom' ? 'custom amount' : s(x?.package_id);
}

/** A face amount as whole hundredths (no floats), or null when it is not in the Router's format. */
function hundredths(v: unknown): bigint | null {
  if (typeof v !== 'string' || !FACE_RE.test(v)) return null;
  const [whole, frac = ''] = v.split('.');
  return BigInt(whole + frac.padEnd(2, '0'));
}

/** Whole hundredths as the Router writes them: "25", "25.5". */
const fromHundredths = (v: bigint): string => `${v / 100n}.${String(v % 100n).padStart(2, '0')}`.replace(/\.?0+$/, '');

/** The amounts that can be ordered next to v: from the range (origin + n * step, inside min and max) and from the packages. */
function nearestAmounts(v: bigint, grid: { min: bigint; max: bigint; step: bigint; origin: bigint }, packages: bigint[]): { below?: bigint; above?: bigint } {
  const { min, max, step, origin } = grid;
  const over = (x: bigint) => (((x - origin) % step) + step) % step;
  const low = v < max ? v : max, high = v > min ? v : min;
  const down = low - over(low), up = high + (step - over(high)) % step;
  const valid = [...(down >= min ? [down] : []), ...(up <= max ? [up] : []), ...packages];
  const below = valid.filter((x) => x <= v), above = valid.filter((x) => x >= v);
  const pick = (xs: bigint[], better: (a: bigint, b: bigint) => boolean) => (xs.length ? xs.reduce((x, y) => (better(y, x) ? y : x)) : undefined);
  return { below: pick(below, (x, y) => x > y), above: pick(above, (x, y) => x < y) };
}

/** Whether the purchase schema names a step origin (or a face_amount) that cannot be read. Raw, because the view drops it. */
function originUnreadable(raw: any): boolean {
  const f = raw?.purchase_schema?.properties?.face_amount;
  if (f === undefined) return false;
  if (!f || typeof f !== 'object' || Array.isArray(f)) return true;
  return Object.hasOwn(f, 'x-step-origin') && face(f['x-step-origin']) === undefined;
}
const ORIGIN_UNREADABLE = 'The step of the custom amounts of this product could not be read, so this amount cannot be confirmed. No quote was requested. Choose a listed package, or try again later.';

/**
 * Refuse a custom amount that the product detail (from requestedProduct) does
 * not confirm. null = go on: equal to a package face amount (the Router sells
 * that package), or inside the range and on its step. The step counts from
 * x-step-origin of the purchase schema, or from min when it names none; one
 * that cannot be read (badOrigin) refuses the amount.
 */
function outsideRange(face: string, detail: any, badOrigin: boolean): ToolResult | null {
  const range = detail.range;
  const v = hundredths(face);
  const packages: bigint[] = detail.packages.map((p: any) => hundredths(p.face_amount));
  if (v !== null && packages.includes(v)) return null;
  if (v === null || !rangeUsable(range)) {
    return fail('BAD_VALUE', `${INPUT_REASONS.no_range} No quote was requested.`, { allowed: { face_amount: detail.packages.map((p: any) => p.face_amount) } });
  }
  if (badOrigin) return fail('PRODUCT_INCOMPLETE', ORIGIN_UNREADABLE);
  const min = hundredths(range.min)!, max = hundredths(range.max)!, step = hundredths(range.step)!;
  const origin = hundredths(detail.purchase_schema.properties?.face_amount?.['x-step-origin']) ?? min;
  const { below, above } = nearestAmounts(v, { min, max, step, origin }, packages);
  if (below === v) return null;
  const nearest = [below, above].filter((x) => x !== undefined).map(fromHundredths);
  return fail(
    'BAD_VALUE',
    `face_amount must be ${rangeText(range)}, counted from ${fromHundredths(origin)}. ` +
      `${nearest.length ? `Nearest valid amounts: ${nearest.join(' and ')} ${s(range.currency)}. ` : ''}No quote was requested. Let the user choose; do not change the amount for them.`,
    { range, nearest },
  );
}

function rangeText(r: any): string {
  return `from ${s(r?.min)} to ${s(r?.max)} ${s(r?.currency)} in steps of ${s(r?.step)}`;
}

/**
 * The range of custom amounts that can be ordered, or null when there is none or its step cannot be read. It is the range as
 * sent, unless x-step-origin puts min off the step: then from the first to the last amount on the step.
 */
function orderableRange(d: any, raw: any): Record<string, any> | null {
  const r = d.range;
  if (!r || originUnreadable(raw)) return null;
  const min = hundredths(r.min)!, max = hundredths(r.max)!, step = hundredths(r.step)!;
  const origin = hundredths(d.purchase_schema.properties.face_amount?.['x-step-origin']) ?? min;
  const over = (x: bigint) => (((x - origin) % step) + step) % step;
  if (over(min) === 0n) return r;
  const first = min + step - over(min), last = max - over(max);
  return first <= last ? { ...r, min: fromHundredths(first), max: fromHundredths(last) } : null;
}

/** Said with every quote answer that cannot be read or confirmed: the quote may exist at the Router all the same. */
const INVOICE_MAYBE = 'A supplier invoice may already be reserved for it and counts toward the limits, so ask for the same quote at most once more, after a minute; do not try other amounts or coins to get around this. The user can also buy on the Rozo website.';

/** stellar: the quote was asked for USDC on Stellar. The answer may leave its source out, so it does not decide. */
function summarizeQuote(q: any, stellar: boolean): string {
  const base = `Quote for ${s(q?.product_id)} ${choiceText(q)}: face ${money(q?.face)}, total ${money(q?.total)}${feeText(q, stellar ? 'none' : 'added')}${q?.source_estimate && !stellar ? `; estimated amount to send ${money(q.source_estimate)}` : ''}; source ${s(q?.source?.tokenSymbol)} on ${chainLabel(q?.source?.chainId)}.`;
  if (q?.status === 'not_orderable' && q.reason === 'quote_mismatch') {
    return 'The answer is not clearly a quote for what was asked, so do NOT ask the user to confirm it and do not order it. ' + INVOICE_MAYBE;
  }
  if (q?.status === 'not_orderable' && q.reason === 'expired') {
    return `Quote for ${s(q.product_id)}: it has already expired, so do NOT ask the user to confirm it and do not order it. Only if the user still wants to buy, request a new one: ${INVOICE_MAYBE}`;
  }
  if (q?.status === 'not_orderable' && q.reason === 'total_not_usdc') {
    return `Quote for ${s(q.product_id)}: its total is not in USDC, so do NOT ask the user to confirm it and do not order it. ${INVOICE_MAYBE}`;
  }
  if (q?.status === 'not_orderable') {
    return `Quote for ${s(q.product_id)}: it cannot be shown exactly here, so do NOT ask the user to confirm it and do not order it. ${INVOICE_MAYBE}`;
  }
  if (q?.status === 'payable') {
    return (
      `${base} Payable quote_id ${s(q?.quote_id)}, expires at ${s(q?.expires_at)}. ` +
      'Show these amounts and every fee to the user and get explicit confirmation before calling gift_create_order. ' +
      (stellar
        ? `The amount to send is exactly total; no fee is added to it. If the order asks for any other amount, no payment instruction is shown: do not pay then, and contact Rozo support (${SUPPORT.email}). ${STELLAR_TERMS.trimEnd()}`
        : 'total is not the amount to send: the exact source amount (with network and bridge fee) appears in next_action.payment.amount after the order is created; show it to the user before they pay.')
    );
  }
  const next =
    q?.reason === 'order_limit_reached'
      ? ' This buyer has too many open quotes or orders. gift_list_orders shows the existing orders, not open quotes. Try again later; do not ask for more quotes now, and do not order an earlier quote instead unless the user now asks for exactly that one.'
      : ' Do not repeat the quote right away.';
  return `${base} Indicative only (status ${s(q?.status)}${q?.reason ? `, reason ${s(q.reason)}` : ''}): it cannot be ordered.${next}`;
}

/**
 * What the Router says about stock, and no more: inventory_status is a reading taken at observed_at (it can be hours
 * old), while purchase_status only says whether the Router sells the product at all, also when it is sold out.
 */
function stockText(i: any): string {
  const at = i.observed_at ? ` at ${s(i.observed_at)}` : ' (time not given)';
  return i.inventory_status === 'available' ? `in stock when last checked${at}` : i.inventory_status === 'sold_out' ? `sold out when last checked${at}` : 'stock unknown';
}

/** orderable: false when a detail shows that nothing can be ordered now, so the line does not say "buyable". */
function catalogLine(i: any, orderable = true): string {
  const status =
    i.purchase_status !== 'buyable' ? `browse_only, not purchasable now, ${stockText(i)}`
    : i.inventory_status === 'available' ? `${orderable ? 'buyable, ' : ''}${stockText(i)}`
    : i.inventory_status === 'sold_out' ? `${stockText(i)}, cannot be bought now`
    : `${stockText(i)}, not confirmed as available`;
  return `${s(i.brand)} (${s(i.product_id)}, ${s(i.country)}, ${s(i.face_currency)}, ${status})`;
}

/** Why a product (from requestedProduct, with hasPurchaseDetails) must not be offered to the user now, or null. */
function notForSale(d: any, raw: any): string | null {
  if (d.purchase_status !== 'buyable') return 'Not purchasable now: the Router only lists this product.';
  if (d.inventory_status === 'sold_out') return 'Not purchasable now: it is sold out. Do not offer it; check again later.';
  if (d.inventory_status !== 'available') return 'Its stock is unknown: do not say that it is available or sold out, and do not offer it; check again later.';
  if (!d.packages.length && !orderableRange(d, raw)) return 'Not purchasable now: no package or amount can be chosen. Do not offer it; check again later.';
  if (!raw.purchase_schema.properties.source['x-allowed-pairs'].length) return 'Not purchasable now: no payment source is open. Do not offer it; check again later.';
  return null;
}

/** Tool name -> its parameters. The registered schemas and the argument guard both come from here. */
const CATALOG_SHAPES = {
  gift_catalog_search: {
    query: arg(64).optional().describe('Brand or product words, for example "netflix" or "openai".'),
    country: arg(2).optional().describe('ISO 3166-1 alpha-2 country, for example "US".'),
    limit: z.number().int().min(1).max(100).optional().describe('Page size, 1 to 100 (default 50).'),
    cursor: arg(5, CURSOR_HELP).optional().describe('next_cursor of the previous page, with the same query, country and limit.'),
  },
  gift_product_detail: {
    product_id: arg(128).describe('product_id from gift_catalog_search, for example "netflix-usa".'),
  },
};
const CHAIN_ARG = z.union([z.string().refine((v) => NOT_OFFERED.has(v.trim().toLowerCase()) || CHAIN_RE.test(v), CHAIN_HELP), z.number().int()], CHAIN_HELP);
const TOKEN_ARG = arg(16).regex(SYMBOL_RE, 'tokenSymbol must be 1 to 16 letters and digits, for example "USDC".');
const ORDER_SHAPES = {
  gift_quote: {
    product_id: arg(128).describe('For example "netflix-usa".'),
    package_id: arg(256).optional().describe('package_id from gift_product_detail, for example "netflix-usa<&>30". Send either this or face_amount, not both.'),
    face_amount: arg(20, 'face_amount must be a decimal string such as "25" or "25.50", not a number.')
      .optional()
      .describe('Custom card value in the card currency, as a decimal string with at most 2 decimals, for example "25" or "25.50". Only when gift_product_detail shows a range (min, max, step). Send instead of package_id.'),
    chainId: CHAIN_ARG.describe('Source chain id as listed in purchase_schema, for example "8453" (Base) or "42161" (Arbitrum).'),
    tokenSymbol: TOKEN_ARG.describe('Source token, for example "USDC".'),
  },
  gift_create_order: {
    quote_id: arg(64).describe('quote_id of a payable quote from gift_quote.'),
    product_id: arg(128).describe('product_id of that quote, as the user confirmed it.'),
    total: arg(60).describe('total.amount of that quote, as the user confirmed it, for example "30.5".'),
    chainId: CHAIN_ARG.describe('source.chainId of that quote.'),
    tokenSymbol: TOKEN_ARG.describe('source.tokenSymbol of that quote.'),
    idempotency_key: arg(128).describe('One UUID per purchase confirmation (8 to 128 chars of A-Z a-z 0-9 _ -, never containing gb_, ak_ or ac_). Reuse it unchanged on retries.'),
  },
  gift_order_status: {
    order_id: arg(64).describe('order_id from gift_create_order or gift_list_orders.'),
    product_id: arg(128).optional().describe('product_id of the quote the user confirmed. Send it with total, chainId and tokenSymbol to get the payment instruction of an unpaid order; without all four there is none.'),
    total: arg(60).optional().describe('total.amount of the quote the user confirmed, for example "30.5".'),
    chainId: CHAIN_ARG.optional().describe('source.chainId of the quote the user confirmed.'),
    tokenSymbol: TOKEN_ARG.optional().describe('source.tokenSymbol of the quote the user confirmed.'),
  },
  gift_list_orders: {},
};

/** The argument guard of the gift tools that are registered; see guardArguments. */
export function guardGiftArguments(transport: Transport, orders: boolean): void {
  const shapes = new Map<string, z.ZodRawShape>(Object.entries({ ...CATALOG_SHAPES, ...(orders ? ORDER_SHAPES : {}) }));
  guardArguments(transport, shapes, () => fail('GIFT_ARGUMENTS_REFUSED', GIFT_ARGUMENTS_REFUSED));
}

export interface GiftContext {
  fetchFn: FetchLike;
  credential: GiftCredential;
  now?: () => number;
  /** Also register the quote and order tools (EXPOSE_GIFT_ORDER_TOOLS). */
  orders?: boolean;
  /** Also take USDC on Stellar (EXPOSE_GIFT_STELLAR). Has no effect without `orders`. */
  stellar?: boolean;
}

export function registerGiftTools(server: McpServer, ctx: GiftContext): void {
  const now = ctx.now ?? (() => Date.now());
  const orders = ctx.orders === true;
  const stellar = orders && ctx.stellar === true;
  const chains = stellar ? OFFERED_WITH_STELLAR : OFFERED;
  /** Said by the catalog tools when nothing can be bought here. */
  const BUY_ON_WEBSITE = 'Buying is not available through this connector; to buy, the user can continue on the Rozo website.';
  /** Said by both catalog tools: what the two status fields mean. */
  const STATUS_HELP =
    'inventory_status is the stock when last checked (observed_at) and can change: "available", "sold_out", or "unknown" (not known: never call such an item available). ' +
    'purchase_status is not stock: "buyable" only means the product is open for sale, even while sold out or unknown; "browse_only" means not purchasable now. ' +
    'Tell the user an item can be bought only when it is "buyable" and "available".';
  const CATALOG_ACCESS = `Uses the buyer credential set on the MCP connection as header X-Rozo-Gift-Buyer-Token (created at ${CONNECT_AGENT_URL}); without one it works only while the catalog is public.`;
  const optionalCred = (): { cred: string | null } | ToolResult => {
    if (ctx.credential.state === 'malformed') return fail('GIFT_CREDENTIAL_MALFORMED', MALFORMED);
    return { cred: ctx.credential.state === 'ok' ? ctx.credential.value : null };
  };
  const requiredCred = (): string | ToolResult => {
    if (ctx.credential.state === 'ok') return ctx.credential.value;
    return ctx.credential.state === 'malformed' ? fail('GIFT_CREDENTIAL_MALFORMED', MALFORMED) : fail('GIFT_CREDENTIAL_REQUIRED', CREDENTIAL_REQUIRED);
  };

  /** The only way a gift tool is registered: with a closed schema. guardGiftArguments has checked the raw arguments before. */
  const tool = ((name: string, config: any, handler: any) =>
    (server.registerTool as any).call(server, name, { ...config, inputSchema: z.strictObject(config.inputSchema) }, handler)) as unknown as typeof server.registerTool;

  /** A read (or quote) call: 2xx JSON object -> summary + the documented server fields. */
  async function read(path: string, cred: string | null, view: (raw: unknown) => Record<string, any> | undefined, summarize: (j: any, raw: any) => string, method: 'GET' | 'POST' = 'GET', body?: unknown): Promise<ToolResult> {
    const kind: Kind = method === 'POST' ? 'quote' : 'read';
    try {
      const res = await giftCall(ctx.fetchFn, method, path, cred, body);
      if (res.status < 200 || res.status >= 300) {
        const help = orders ? CREDENTIAL_REQUIRED : CATALOG_CREDENTIAL_REQUIRED;
        const out = fromResponse(kind, res, {}, help, chains);
        if (!cred && res.status === 401) {
          return fail('GIFT_CREDENTIAL_REQUIRED', 'The gift catalog is not public right now. ' + help, { httpStatus: 401 });
        }
        return out;
      }
      const payload = view(res.json);
      if (!payload) return fail('OUTCOME_UNKNOWN', unknownText(kind), { httpStatus: res.status, cause: 'HTTP_BAD_JSON' });
      return result(summarize(payload, res.json), payload);
    } catch (e) {
      if (e instanceof ProductIncomplete) return fail('PRODUCT_INCOMPLETE', PRODUCT_INCOMPLETE);
      if (e instanceof ProductMismatch) return fail('PRODUCT_MISMATCH', PRODUCT_MISMATCH);
      return e instanceof OrderMismatch ? fail('ORDER_MISMATCH', ORDER_MISMATCH) : fromThrown(kind);
    }
  }

  tool(
    'gift_catalog_search',
    {
      title: 'Search gift cards',
      description:
        'Search gift cards from the catalog, for example Netflix or OpenAI/ChatGPT in the US. Availability comes only from this result; do not assume a brand is sold. Read only. ' +
        'Pass country: most products are listed only for a given country. Results come in pages (50 by default): when next_cursor is not null, repeat the same search with it as cursor, or narrow with query. ' +
        `${CATALOG_ACCESS} ` +
        STATUS_HELP + (orders ? '' : ` ${BUY_ON_WEBSITE}`),
      inputSchema: CATALOG_SHAPES.gift_catalog_search,
      annotations: { title: 'Search gift cards', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ query, country, limit, cursor }) => {
      const gate = optionalCred();
      if ('content' in gate) return gate;
      const qs = new URLSearchParams();
      if (query && !QUERY_RE.test(query)) return fail('BAD_VALUE', 'query may contain only letters, digits, spaces and . _ - \' &.');
      if (query && query.trim()) qs.set('query', query.trim());
      if (country && country.trim()) {
        const c = country.trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(c)) return fail('BAD_VALUE', 'country must be a two-letter code such as "US".');
        qs.set('country', c);
      }
      if (limit !== undefined) qs.set('limit', String(limit));
      if (cursor !== undefined) {
        if (!CURSOR_RE.test(cursor)) return fail('BAD_VALUE', CURSOR_HELP);
        qs.set('cursor', cursor);
      }
      const q = qs.toString();
      return read(`/v1/catalog${q ? `?${q}` : ''}`, gate.cred, (raw) => searchView(raw, cursor), (j, raw) => {
        const items: any[] = j.items;
        const of = typeof j.total === 'number' ? ` of ${j.total}` : '';
        const more = j.next_cursor
          ? ` More products: repeat this search with cursor "${j.next_cursor}".`
          : raw.next_cursor !== null && raw.next_cursor !== undefined ? ' More products exist: narrow the search.' : '';
        return items.length
          ? `${items.length}${of} gift card product(s): ${items.map((i: any) => catalogLine(i)).join('; ')}. Use gift_product_detail for packages.${more}`
          : `No gift card products ${cursor ? 'on this page' : 'match'}.`;
      });
    },
  );

  tool(
    'gift_product_detail',
    {
      title: 'Gift card packages',
      description:
        'Packages (face amounts) as last read from the supplier, the custom amount range when the product has one, and the purchase schema (accepted package_id values and payment sources) of one gift card product. ' +
        `${STATUS_HELP} Without a package or a range there is nothing to buy. ` +
        `Use this${orders ? ', not gift_quote,' : ''} to browse and compare face amounts. ${CATALOG_ACCESS} Read only.${orders ? '' : ` ${BUY_ON_WEBSITE}`}`,
      inputSchema: CATALOG_SHAPES.gift_product_detail,
      annotations: { title: 'Gift card packages', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ product_id }) => {
      const gate = optionalCred();
      if ('content' in gate) return gate;
      const id = product_id.trim();
      if (!PRODUCT_RE.test(id)) return fail('BAD_VALUE', PRODUCT_ID_HELP);
      return read(`/v1/catalog/${encodeURIComponent(id)}`, gate.cred, (raw) => {
        const d = requestedProduct(raw, id, chains);
        if (d && !hasPurchaseDetails(raw, d)) throw new ProductIncomplete();
        return d;
      }, (j, raw) => {
        const pk: any[] = j.packages;
        const custom = orderableRange(j, raw), blocked = notForSale(j, raw);
        const payableHere = j.purchase_schema.properties.source['x-allowed-pairs'].length > 0;
        return (
          `${catalogLine(j, blocked === null)}. Packages: ${pk.map((p: any) => `${s(p?.package_id)} (face ${s(p?.face_amount)} ${s(j.face_currency)})`).join(', ') || 'none'}. ` +
          (custom ? `Custom face_amount ${rangeText(custom)}. ` : j.range ? 'No custom face_amount can be ordered now. ' : '') +
          (blocked ??
            (!orders ? BUY_ON_WEBSITE
            : payableHere ? 'Use purchase_schema for accepted payment sources, then gift_quote.'
            : 'None of its payment sources is offered through this connector; the user can buy on the Rozo website.'))
        );
      });
    },
  );

  if (!orders) return;

  /**
   * A new order on Stellar as the Router has it on record. The address is shared, so the memo decides whose payment it is:
   * it is shown only from a read of this very order. When that read fails, the order is returned without an instruction.
   */
  async function readBack(created: Record<string, any>, quoteId: string, cred: string, confirmed: Confirmed): Promise<Record<string, any>> {
    try {
      const res = await giftCall(ctx.fetchFn, 'GET', `/v1/orders/${encodeURIComponent(created.order_id.toLowerCase())}`, cred);
      const sameQuote = !Object.hasOwn(res.json ?? {}, 'quote_id') || res.json.quote_id === quoteId;
      const order = res.status === 200 && sameQuote ? requestedOrder(res.json, created.order_id, now(), confirmed, chains) : undefined;
      if (order) return order;
    } catch {
      // The order exists, so this is not an unknown outcome.
    }
    return { ...created, next_action: { type: 'read_order_status' } };
  }

  tool(
    'gift_quote',
    {
      title: 'Quote a gift card',
      description:
        'Price one package, or one custom face_amount, for one payment source (chainId and tokenSymbol, see the product purchase_schema). Needs the buyer credential on the MCP connection. ' +
        'Each payable quote reserves a real supplier invoice and counts toward daily limits: request exactly one quote, only after the user has chosen the product, amount and payment source. ' +
        'Never quote speculatively or to compare prices; browse with gift_product_detail. ' +
        `Payable with at most: ${payableWith(chains)}. ${stellar ? STELLAR_TERMS : ''}` +
        'status "payable" returns a quote_id that can be ordered before expires_at, after the user confirms the amounts. ' +
        'status "indicative" is a price estimate only and cannot be ordered. Nothing is paid by this call.',
      inputSchema: ORDER_SHAPES.gift_quote,
      annotations: { title: 'Quote a gift card', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ product_id, package_id, face_amount, chainId, tokenSymbol }) => {
      const cred = requiredCred();
      if (typeof cred !== 'string') return cred;
      const id = product_id.trim();
      if (!PRODUCT_RE.test(id)) return fail('BAD_VALUE', PRODUCT_ID_HELP);
      // Exactly one by presence; an empty string counts as sent and is then an invalid value.
      if ((package_id === undefined) === (face_amount === undefined)) return fail('BAD_VALUE', INPUT_REASONS.send_exactly_one!);
      const pkg = package_id?.trim();
      const token = tokenSymbol.toUpperCase();
      const refusal = sourceRefusal(chains, String(chainId), token);
      if (refusal) return fail('BAD_VALUE', refusal);
      if (pkg !== undefined && /[\p{Cc}\p{Cf}]/u.test(pkg)) return fail('BAD_VALUE', 'package_id must be exactly as returned by gift_product_detail.');
      if (pkg === '') return fail('BAD_VALUE', 'package_id must not be empty; use a package_id from gift_product_detail.');
      const face = face_amount;
      if (face !== undefined) {
        if (!hundredths(face)) return fail('BAD_VALUE', INPUT_REASONS.format!);
        // Confirm the product and amount first: a quote reserves a supplier invoice, so without an answer none is requested.
        let badOrigin = false, blocked: string | null = null;
        const detail = await read(`/v1/catalog/${encodeURIComponent(id)}`, cred, (raw) => {
          badOrigin = originUnreadable(raw);
          const d = requestedProduct(raw, id, chains);
          // The same check as gift_product_detail: what it refuses to show is not quoted either.
          if (d && !hasPurchaseDetails(raw, d)) throw new ProductIncomplete();
          blocked = d ? notForSale(d, raw) : null;
          return d;
        }, () => '');
        if (detail.isError) return detail;
        const refused = outsideRange(face, detail.structuredContent, badOrigin);
        if (refused) return refused;
        // What gift_product_detail says not to offer is not quoted either.
        if (blocked) return fail('NOT_FOR_SALE', `${blocked} No quote was requested.`);
      }
      const body: QuoteChoice = { product_id: id, ...(face !== undefined ? { face_amount: face } : { package_id: pkg }), source: { chainId: String(chainId), tokenSymbol: token, ...(String(chainId) === STELLAR ? { stellarWallet: true as const } : {}) } };
      return read('/v1/quotes', cred, (raw) => quoteView(raw, now(), body, chains), (q) => summarizeQuote(q, body.source.stellarWallet === true), 'POST', body);
    },
  );

  tool(
    'gift_create_order',
    {
      title: 'Order a gift card (after user confirmation)',
      description:
        'Create the order for a PAYABLE quote. Call this ONLY after the user has seen the payable quote amounts and explicitly confirmed the purchase. ' +
        'An indicative quote cannot be ordered. Needs the buyer credential on the MCP connection. ' +
        'idempotency_key is required: generate one new UUID per purchase confirmation and reuse exactly the same key (and quote_id) on any retry of that confirmation; ' +
        'never retry with a different key. product_id, total, chainId and tokenSymbol repeat what the user confirmed; an order that differs is not shown for payment. ' +
        'If the outcome is unknown, do not pay and do not start another purchase: repeat this same call or check gift_list_orders. The result holds the payment instruction (next_action.payment); a next_action of type do_not_pay means the order must not be paid. If it is still wait, the instruction comes later from gift_order_status, called with the same product_id, total, chainId and tokenSymbol. The user pays it once from their own wallet. ' +
        'The card code is never returned here; when ready, only the original buyer claims it on the owner claim page with their Passkey. ' +
        (stellar ? STELLAR_TERMS : '') + MANUAL_HANDLING,
      inputSchema: ORDER_SHAPES.gift_create_order,
      annotations: { title: 'Order a gift card', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ quote_id, product_id, total, chainId, tokenSymbol, idempotency_key }) => {
      const cred = requiredCred();
      if (typeof cred !== 'string') return cred;
      const qid = quote_id.trim();
      if (!UUID_RE.test(qid)) return fail('BAD_VALUE', 'quote_id must be the UUID of a payable quote from gift_quote. An indicative quote cannot be ordered.');
      if (!IDEMPOTENCY_RE.test(idempotency_key)) {
        return fail('BAD_VALUE', 'idempotency_key must be 8 to 128 chars of A-Z a-z 0-9 _ - (for example a UUID).');
      }
      if (KEY_LOOKS_LIKE_CREDENTIAL.test(idempotency_key)) {
        // Not echoed: the value may be a credential pasted into the wrong field.
        return fail(
          'BAD_VALUE',
          'idempotency_key must not contain gb_, ak_ or ac_: it looks like a credential. Credentials belong on the MCP connection, never in a tool argument. Use a fresh UUID.',
        );
      }
      const confirmed = confirmedOf({ product_id, total, chainId, tokenSymbol })!;
      if (!PRODUCT_RE.test(confirmed.product_id)) return fail('BAD_VALUE', PRODUCT_ID_HELP);
      if (atto(confirmed.total) === null) return fail('BAD_VALUE', 'total must be total.amount of the payable quote, a plain decimal such as "30.5".');
      const refusal = sourceRefusal(chains, confirmed.chainId, confirmed.tokenSymbol);
      if (refusal) return fail('BAD_VALUE', refusal);
      const keyInfo = { idempotency_key };
      try {
        const res = await giftCall(ctx.fetchFn, 'POST', '/v1/orders', cred, { quote_id: qid, payment_method: 'wallet', delivery: { channel: 'chat' } }, {
          'idempotency-key': idempotency_key,
        });
        if (res.status < 200 || res.status >= 300) return fromResponse('create', res, keyInfo, CREDENTIAL_REQUIRED, chains);
        // The documented order has no quote_id. If the Router sends one, it has to be the one ordered here.
        if (res.json && typeof res.json === 'object' && Object.hasOwn(res.json, 'quote_id') && res.json.quote_id !== qid) return fail('ORDER_MISMATCH', ORDER_MISMATCH, keyInfo);
        // Only 201 is a new order; anything else returns the stored one.
        let payload = res.status === 201 ? orderView(res.json, now(), confirmed, chains) : storedOrderView(res.json, now(), chains);
        if (!payload?.order_id) return fail('OUTCOME_UNKNOWN', UNKNOWN_CREATE, { ...keyInfo, httpStatus: res.status, cause: 'HTTP_BAD_JSON' });
        if (confirmed.chainId === STELLAR && payload.next_action?.type === 'pay') payload = await readBack(payload, qid, cred, confirmed);
        const differs = payload.next_action?.type !== 'do_not_pay' ? confirmationReason(payload, res.json, confirmed) : null;
        if (differs) payload.next_action = { type: 'do_not_pay', reason: differs };
        const replay = res.status !== 201 ? `${payload.next_action?.type === 'read_order_status' ? '' : STORED_ORDER} (existing order for this quote; not a new purchase)` : '';
        return result(summarizeOrder(payload, feeSideOf(res.json, stellar)) + replay, payload);
      } catch {
        return fromThrown('create', keyInfo);
      }
    },
  );

  tool(
    'gift_order_status',
    {
      title: 'Gift card order status',
      description:
        'Read one gift card order: payment_status, payout, supplier_settlement and fulfillment_status (four separate stages) and next_action. Read only. ' +
        'To get the payment instruction of an unpaid order, also pass product_id, total, chainId and tokenSymbol of the quote the user confirmed: it is shown only when the order matches them. ' +
        'Needs the buyer credential on the MCP connection. Never returns the card code.',
      inputSchema: ORDER_SHAPES.gift_order_status,
      annotations: { title: 'Gift card order status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ order_id, product_id, total, chainId, tokenSymbol }) => {
      const cred = requiredCred();
      if (typeof cred !== 'string') return cred;
      const id = order_id.trim();
      if (!UUID_RE.test(id)) return fail('BAD_VALUE', 'order_id must be a UUID.');
      return read(`/v1/orders/${encodeURIComponent(id.toLowerCase())}`, cred, (raw) => requestedOrder(raw, id, now(), confirmedOf({ product_id, total, chainId, tokenSymbol }), chains), (j, raw) => summarizeOrder(j, feeSideOf(raw, stellar)));
    },
  );

  tool(
    'gift_list_orders',
    {
      title: 'My gift card orders',
      description: 'List this buyer\'s gift card orders, newest first (at most 20), with the four stages and next_action of each. Read only. The states are stored ones and can be out of date: before the user pays or orders again, read the order with gift_order_status. A list never holds a payment instruction. Never returns card codes.',
      inputSchema: ORDER_SHAPES.gift_list_orders,
      annotations: { title: 'My gift card orders', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      const cred = requiredCred();
      if (typeof cred !== 'string') return cred;
      return read('/v1/orders', cred, (raw) => ordersView(raw, now(), chains), (j, raw) => {
        const orders: any[] = j.orders;
        return orders.length ? `${orders.length} order(s)${orders.length >= LIST_MAX ? ' (the newest); there may be older orders' : ''}. ${STORED_LIST} ${orders.map((o: any, i) => summarizeOrder(o, feeSideOf(raw.orders[i], stellar))).join(' | ')}` : NO_ORDERS;
      });
    },
  );
}
