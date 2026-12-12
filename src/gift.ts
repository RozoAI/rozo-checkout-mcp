/**
 * Gift card purchase tools (optional MCP tools, off by default):
 * gift_catalog_search, gift_product_detail, gift_quote, gift_create_order,
 * gift_order_status, gift_list_orders.
 *
 * Contract (rozo-mpprouter gift purchase API v1, https://apiserver.mpprouter.dev):
 *
 *   GET  /v1/catalog?query=&country=       anonymous when the catalog is public, else buyer credential
 *   GET  /v1/catalog/{product_id}          same
 *   POST /v1/quotes   { product_id, package_id, source: { chainId, tokenSymbol } }
 *   POST /v1/orders   { quote_id, payment_method: "wallet", delivery: { channel: "chat" } }
 *        Idempotency-Key: ^[A-Za-z0-9_-]{8,128}$ (required)
 *   GET  /v1/orders, GET /v1/orders/{order_id}
 *   Authorization: Bearer gb_live_<43 chars>   (revocable buyer delegation credential)
 *   Errors: JSON { error: CODE, reason?, fields?, allowed? }. While the API is
 *   dark the Worker answers its ordinary text 404 (no JSON error code).
 *
 * Credential rule: the delegation credential comes ONLY from the MCP
 * connection's headers ("X-Rozo-Gift-Buyer-Token", preferred, or
 * "Authorization: Bearer gb_live_..."). It is never a tool argument, never
 * stored, logged or echoed, and is sent only to the pinned Router origin.
 *
 * No tool here can claim or reveal a card code: codes appear only on the
 * owner's Passkey claim page. Results are also scrubbed of card material
 * (pin, card or claim codes, delivery objects; see scrub) as a defence in depth.
 *
 * The web-session EdDSA JWS is deliberately not accepted: it is minted by the
 * Rozo backend for one request (method, path, body hash, idempotency key,
 * one-time jti, at most 60 s), so an MCP connection cannot hold one.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { FetchLike } from './api';
import { SUPPORT } from './support';
import { CREDENTIAL_RE as AC_CREDENTIAL_RE } from './agent-checkout';
import { KEY_RE as AK_KEY_RE } from './x402';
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
const PRODUCT_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

/** Keys that carry card material or secrets; removed from every result at any depth. */
const SECRET_KEYS = new Set(['pin', 'card_code', 'claim_code', 'redemption_code', 'ack_token', 'secret']);

export type GiftCredential = { state: 'ok'; value: string } | { state: 'missing' } | { state: 'malformed' };

/**
 * The buyer delegation credential from an incoming MCP request. The dedicated
 * header wins; otherwise "Authorization: Bearer gb_...". ak_ (x402) and ac_
 * (Agent Checkout) bearers are left to their own readers and are never read here.
 */
export function giftCredentialFromRequest(request: Request): GiftCredential {
  const dedicated = (request.headers.get(GIFT_TOKEN_HEADER) ?? '').trim();
  if (dedicated) {
    const v = dedicated.replace(/^Bearer\s+/i, '').trim();
    return TOKEN_RE.test(v) ? { state: 'ok', value: v } : { state: 'malformed' };
  }
  const m = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '');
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
function clean(v: unknown, max = 300): string {
  return String(v ?? '')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(CREDENTIAL_SHAPES, (m) => `${m.slice(0, 2)}_<redacted>`)
    .slice(0, max);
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

/** An anchored validation pattern -> its unanchored body, so masking uses exactly the issued shape. */
const body = (re: RegExp) => re.source.replace(/^\^/, '').replace(/\$$/, '');

/**
 * Credentials by their exact issued shape, found anywhere in a string (no
 * word boundary, so one glued after "_", a letter or a digit is still found):
 * the gift delegation credential (TOKEN_RE), the Agent Checkout credential
 * (agent-checkout CREDENTIAL_RE) and the x402 agent key (x402 KEY_RE, which
 * has a minimum length only). Shorter look-alikes such as "ac_summer2026" and
 * the bare "gb_live_..." in help text are left untouched.
 */
const CREDENTIAL_SHAPES = new RegExp(`${body(TOKEN_RE)}|${body(AC_CREDENTIAL_RE)}|${body(AK_KEY_RE)}`, 'g');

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

export const CREDENTIAL_REQUIRED =
  'This tool needs your Rozo gift buyer credential (gb_live_...). Sign in on the Rozo gift card web page, create an agent credential ' +
  '(delegation) from that signed-in session, then set it on this MCP connector as header "X-Rozo-Gift-Buyer-Token: gb_live_..." ' +
  '(or "Authorization: Bearer gb_live_..."). It is shown once, can be revoked there at any time, and must never be pasted into the chat or a tool argument. ' +
  'The web session token itself cannot be used here: it is signed for one single request and expires within 60 seconds.';
export const MALFORMED =
  'The gift buyer credential configured on this MCP connection is malformed (it starts with gb_live_ followed by 43 characters). ' +
  'Only a delegation credential (gb_live_...) works here: the Rozo web session token is signed for one single request and expires within ' +
  '60 seconds, so it cannot be configured on an MCP connection. Ask the user to create a delegation credential and check the connector configuration. ' +
  'Never paste it into the chat.';
export const NOT_AVAILABLE =
  'Gift purchases are unavailable through this MCP connection. Check availability in Rozo chat at https://rozo.ai/chat?beta=wallet.';

const ERROR_MESSAGES: Record<string, string> = {
  UNAUTHENTICATED: 'The gift buyer credential is missing, invalid, expired or revoked. ' + CREDENTIAL_REQUIRED,
  NOT_FOUND: 'Not found, or not visible to this buyer.',
  INPUT_REQUIRED: 'Missing or invalid input; see fields (and allowed values when given).',
  UNSUPPORTED_SOURCE: 'This payment source (chainId and tokenSymbol) is not supported for this product; see allowed.',
  IDEMPOTENCY_CONFLICT:
    'This idempotency_key was already used with a different order body. If the user confirmed a different quote, that is a new confirmation and needs its own new key.',
  QUOTE_ALREADY_ORDERED: 'This quote already has an order. Check gift_list_orders instead of ordering again.',
  REQUOTE_REQUIRED: 'This quote can no longer be ordered (see reason). Get a new quote with gift_quote and ask the user to confirm it again.',
  ORDER_LIMIT_REACHED: 'The order limit for this buyer has been reached.',
  RATE_LIMITED: 'Too many requests. Wait retry_after seconds before trying again.',
  PURCHASE_PAUSED: 'New gift card purchases are paused (see reason). Existing orders keep their status and claim.',
};

const UNKNOWN_CREATE =
  'The outcome is UNKNOWN: the order may already exist. Retry gift_create_order with the SAME quote_id and the SAME idempotency_key ' +
  '(never a new key), or check gift_list_orders.';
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
      redirect: 'error',
    });
    text = await res.text();
  } catch {
    throw new GiftUnreachable('gift upstream request failed');
  } finally {
    clearTimeout(timer);
  }
  // Defence in depth for fetch implementations that ignore redirect: 'error'.
  if (res.status >= 300 && res.status < 400) throw new GiftUnreachable('redirect refused');
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  const ra = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
  return { status: res.status, json, retryAfter: Number.isFinite(ra) && ra >= 0 ? ra : null };
}

type Kind = 'read' | 'create';

/** Map a non-2xx Router response to a structured tool error that keeps the server code and fields. */
function fromResponse(kind: Kind, res: GiftResponse, extra: Record<string, unknown> = {}): ToolResult {
  const raw = res.json && typeof res.json === 'object' && !Array.isArray(res.json) ? res.json : null;
  const serverCode = typeof raw?.error === 'string' && CODE_RE.test(raw.error) ? (raw.error as string) : null;
  if (res.status === 404 && !serverCode) return fail('GIFT_NOT_AVAILABLE', NOT_AVAILABLE, { ...extra, httpStatus: 404 });
  const code = serverCode ?? (res.status === 429 ? 'RATE_LIMITED' : null);
  const more: Record<string, unknown> = { ...extra, httpStatus: res.status };
  if (raw) {
    for (const k of ['reason', 'fields', 'allowed'] as const) if (raw[k] !== undefined) more[k] = scrub(raw[k]);
  }
  if (res.status === 429) {
    const fromBody = typeof raw?.retry_after === 'number' ? raw.retry_after : null;
    more.retry_after = res.retryAfter ?? fromBody;
  }
  if (!code || (res.status >= 500 && code !== 'PURCHASE_PAUSED')) {
    // Undocumented failure: for an order POST the order may have been recorded.
    return fail('OUTCOME_UNKNOWN', kind === 'create' ? UNKNOWN_CREATE : UNKNOWN_READ, { ...more, ...(code ? { cause: code } : {}) });
  }
  if (code === 'UNAUTHENTICATED') return fail(code, ERROR_MESSAGES.UNAUTHENTICATED!, more);
  return fail(code, ERROR_MESSAGES[code] ?? `The gift purchase API refused the request (${code}).`, more);
}

function fromThrown(kind: Kind, extra: Record<string, unknown> = {}): ToolResult {
  return fail('OUTCOME_UNKNOWN', kind === 'create' ? UNKNOWN_CREATE : UNKNOWN_READ, extra);
}

function s(v: unknown, max = 200): string {
  return typeof v === 'string' || typeof v === 'number' ? clean(v, max) : '?';
}

function money(m: any): string {
  return m && typeof m === 'object' ? `${s(m.amount, 40)} ${s(m.currency, 16)}` : '?';
}

const CHAIN_NAMES: Record<string, string> = {
  '1': 'Ethereum', '56': 'BNB Chain', '137': 'Polygon', '900': 'Solana', '1500': 'Stellar', '5042': 'Arc', '8453': 'Base', '42161': 'Arbitrum', lightning: 'Lightning',
};

function chainLabel(id: unknown): string {
  const k = s(id, 20);
  return CHAIN_NAMES[k] ? `${CHAIN_NAMES[k]} (chainId ${k})` : `chainId ${k}`;
}

/** One-paragraph summary of an order: the four stages and the next action, from server fields only. */
export function summarizeOrder(o: any): string {
  const head =
    `Order ${s(o?.order_id, 64)} (${s(o?.brand, 40)} ${s(o?.package_id, 80)}, face ${money(o?.face)}, total ${money(o?.total)}): ` +
    `payment_status ${s(o?.payment_status, 40)}; payout ${s(o?.payout?.status, 40)}; supplier_settlement ${s(o?.supplier_settlement?.status, 40)}; ` +
    `fulfillment_status ${s(o?.fulfillment_status, 40)}.`;
  return `${head} ${nextActionText(o?.next_action)}`;
}

function nextActionText(na: any): string {
  const type = na?.type;
  if (type === 'pay') {
    const p = na.payment ?? {};
    const memo = typeof p.memo === 'string' && p.memo ? ` with memo ${s(p.memo, 120)}` : '';
    return (
      `Next: pay exactly ${s(p.amount, 40)} ${s(p.tokenSymbol, 16)} on ${chainLabel(p.chainId)} (token ${s(p.tokenAddress, 128)}) ` +
      `to ${s(p.receiverAddress, 128)}${memo} by ${s(na.pay_by, 40)}, once, from the user's own wallet. Use only this server-returned instruction.`
    );
  }
  if (type === 'open_owner_claim_page') {
    return (
      `Next: the card is ready to claim at ${s(na.url, 300)} . Only the original buyer can claim it there, with their Passkey. ` +
      'This tool cannot claim or reveal the card code.'
    );
  }
  if (type === 'wait') {
    const after = typeof na.poll_after_seconds === 'number' ? ` in about ${na.poll_after_seconds} seconds` : ' later';
    return `Next: wait; check again${after} with gift_order_status.`;
  }
  if (type === 'requote') return 'Next: get a new quote with gift_quote and ask the user to confirm it again.';
  if (type === 'contact_support') return `Next: this order needs manual review; contact Rozo support (${SUPPORT.email}) with the order_id. Do not pay again.`;
  if (type === 'none') return 'Next: nothing to do.';
  return 'Next: check again later with gift_order_status; do not assume it was paid.';
}

function summarizeQuote(q: any): string {
  const base = `Quote for ${s(q?.product_id, 64)} ${s(q?.package_id, 80)}: face ${money(q?.face)}, total ${money(q?.total)} (includes service fee ${money(q?.service_fee)}), source ${s(q?.source?.tokenSymbol, 16)} on ${chainLabel(q?.source?.chainId)}.`;
  if (q?.status === 'payable') {
    return (
      `${base} Payable quote_id ${s(q?.quote_id, 64)}, expires at ${s(q?.expires_at, 40)}. ` +
      'Show these amounts to the user and get explicit confirmation before calling gift_create_order. ' +
      'The exact source amount (with network and bridge fee) appears in next_action.payment.amount after the order is created.'
    );
  }
  return `${base} Indicative only (status ${s(q?.status, 20)}${q?.reason ? `, reason ${s(q.reason, 64)}` : ''}): it cannot be ordered.`;
}

function catalogLine(i: any): string {
  return `${s(i?.brand, 40)} (${s(i?.product_id, 64)}, ${s(i?.country, 8)}, ${s(i?.face_currency, 8)}, ${s(i?.purchase_status, 20)}, inventory ${s(i?.inventory_status, 20)})`;
}

export interface GiftContext {
  fetchFn: FetchLike;
  credential: GiftCredential;
}

function obj(json: any): Record<string, unknown> | null {
  return json && typeof json === 'object' && !Array.isArray(json) ? (scrub(json) as Record<string, unknown>) : null;
}

export function registerGiftTools(server: McpServer, ctx: GiftContext): void {
  const optionalCred = (): { cred: string | null } | ToolResult => {
    if (ctx.credential.state === 'malformed') return fail('GIFT_CREDENTIAL_MALFORMED', MALFORMED);
    return { cred: ctx.credential.state === 'ok' ? ctx.credential.value : null };
  };
  const requiredCred = (): string | ToolResult => {
    if (ctx.credential.state === 'ok') return ctx.credential.value;
    return ctx.credential.state === 'malformed' ? fail('GIFT_CREDENTIAL_MALFORMED', MALFORMED) : fail('GIFT_CREDENTIAL_REQUIRED', CREDENTIAL_REQUIRED);
  };

  /** A read (or quote) call: 2xx JSON object -> summary + unchanged server fields. */
  async function read(path: string, cred: string | null, summarize: (j: any) => string, method: 'GET' | 'POST' = 'GET', body?: unknown): Promise<ToolResult> {
    try {
      const res = await giftCall(ctx.fetchFn, method, path, cred, body);
      if (res.status < 200 || res.status >= 300) {
        const out = fromResponse('read', res);
        if (!cred && res.status === 401) {
          return fail('GIFT_CREDENTIAL_REQUIRED', 'The gift catalog is not public right now. ' + CREDENTIAL_REQUIRED, { httpStatus: 401 });
        }
        return out;
      }
      const payload = obj(res.json);
      if (!payload) return fail('OUTCOME_UNKNOWN', UNKNOWN_READ, { httpStatus: res.status, cause: 'HTTP_BAD_JSON' });
      return result(summarize(payload), payload);
    } catch {
      return fromThrown('read');
    }
  }

  server.registerTool(
    'gift_catalog_search',
    {
      title: 'Search gift cards',
      description:
        'Search the current gift catalog for Netflix, Steam or GrabFood by country. Read only. ' +
        'Works anonymously when the catalog is public; otherwise uses the buyer credential set on the MCP connection. ' +
        'purchase_status "buyable" means it can be quoted and ordered; "browse_only" means not purchasable now.',
      inputSchema: {
        query: z.string().max(64).optional().describe('Brand or product words, for example "netflix" or "steam".'),
        country: z.string().max(2).optional().describe('ISO 3166-1 alpha-2 country, for example "US".'),
      },
      annotations: { title: 'Search gift cards', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ query, country }) => {
      const gate = optionalCred();
      if ('content' in gate) return gate;
      const qs = new URLSearchParams();
      if (query && query.trim()) qs.set('query', query.trim());
      if (country && country.trim()) {
        const c = country.trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(c)) return fail('BAD_VALUE', 'country must be a two-letter code such as "US".');
        qs.set('country', c);
      }
      const q = qs.toString();
      return read(`/v1/catalog${q ? `?${q}` : ''}`, gate.cred, (j) => {
        const items = Array.isArray(j.items) ? j.items : [];
        return items.length
          ? `${items.length} gift card product(s): ${items.map(catalogLine).join('; ')}. Use gift_product_detail for packages.`
          : 'No gift card products match.';
      });
    },
  );

  server.registerTool(
    'gift_product_detail',
    {
      title: 'Gift card packages',
      description:
        'Live packages (face amounts) and the purchase schema (accepted package_id values and payment sources) of one gift card product. Read only.',
      inputSchema: {
        product_id: z.string().max(64).describe('product_id from gift_catalog_search, for example "netflix-usa" or "steam-usa".'),
      },
      annotations: { title: 'Gift card packages', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ product_id }) => {
      const gate = optionalCred();
      if ('content' in gate) return gate;
      const id = product_id.trim();
      if (!PRODUCT_RE.test(id)) return fail('BAD_VALUE', 'product_id must be lowercase letters, digits and dashes, for example "netflix-usa".');
      return read(`/v1/catalog/${encodeURIComponent(id)}`, gate.cred, (j) => {
        const pk = Array.isArray(j.packages) ? j.packages : [];
        return (
          `${catalogLine(j)}. Packages: ${pk.map((p: any) => `${s(p?.package_id, 80)} (face ${s(p?.face_amount, 20)} ${s(j.face_currency, 8)})`).join(', ') || 'none'}. ` +
          'Use purchase_schema for accepted payment sources, then gift_quote.'
        );
      });
    },
  );

  server.registerTool(
    'gift_quote',
    {
      title: 'Quote a gift card',
      description:
        'Price one package for one payment source (chainId and tokenSymbol, see the product purchase_schema). Needs the buyer credential on the MCP connection. ' +
        'status "payable" returns a quote_id that can be ordered before expires_at, after the user confirms the amounts. ' +
        'status "indicative" is a price estimate only and cannot be ordered. Nothing is paid by this call.',
      inputSchema: {
        product_id: z.string().max(64).describe('For example "netflix-usa".'),
        package_id: z.string().max(128).describe('package_id from gift_product_detail, for example "netflix-usa<&>30".'),
        chainId: z.union([z.string().max(20), z.number().int()]).describe('Source chain id as listed in purchase_schema, for example "8453" (Base) or "1500" (Stellar).'),
        tokenSymbol: z.string().max(16).describe('Source token, for example "USDC".'),
      },
      annotations: { title: 'Quote a gift card', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ product_id, package_id, chainId, tokenSymbol }) => {
      const cred = requiredCred();
      if (typeof cred !== 'string') return cred;
      const body = { product_id: product_id.trim(), package_id: package_id.trim(), source: { chainId: String(chainId).trim(), tokenSymbol: tokenSymbol.trim() } };
      return read('/v1/quotes', cred, summarizeQuote, 'POST', body);
    },
  );

  server.registerTool(
    'gift_create_order',
    {
      title: 'Order a gift card (after user confirmation)',
      description:
        'Create the order for a PAYABLE quote. Call this ONLY after the user has seen the payable quote amounts and explicitly confirmed the purchase. ' +
        'An indicative quote cannot be ordered. Needs the buyer credential on the MCP connection. ' +
        'idempotency_key is required: generate one new UUID per purchase confirmation and reuse exactly the same key (and quote_id) on any retry of that confirmation; ' +
        'never retry with a different key. The result holds the payment instruction (next_action.payment); the user pays it once from their own wallet. ' +
        'The card code is never returned here; when ready, only the original buyer claims it on the owner claim page with their Passkey.',
      inputSchema: {
        quote_id: z.string().max(64).describe('quote_id of a payable quote from gift_quote.'),
        idempotency_key: z.string().max(128).describe('One UUID per purchase confirmation (8 to 128 chars of A-Z a-z 0-9 _ -, never containing gb_, ak_ or ac_). Reuse it unchanged on retries.'),
      },
      annotations: { title: 'Order a gift card', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ quote_id, idempotency_key }) => {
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
      const keyInfo = { idempotency_key };
      try {
        const res = await giftCall(ctx.fetchFn, 'POST', '/v1/orders', cred, { quote_id: qid, payment_method: 'wallet', delivery: { channel: 'chat' } }, {
          'idempotency-key': idempotency_key,
        });
        if (res.status < 200 || res.status >= 300) return fromResponse('create', res, keyInfo);
        const payload = obj(res.json);
        if (!payload || typeof payload.order_id !== 'string') return fail('OUTCOME_UNKNOWN', UNKNOWN_CREATE, { ...keyInfo, httpStatus: res.status, cause: 'HTTP_BAD_JSON' });
        const replay = res.status === 200 ? ' (existing order for this quote; not a new purchase)' : '';
        return result(summarizeOrder(payload) + replay, payload);
      } catch {
        return fromThrown('create', keyInfo);
      }
    },
  );

  server.registerTool(
    'gift_order_status',
    {
      title: 'Gift card order status',
      description:
        'Read one gift card order: payment_status, payout, supplier_settlement and fulfillment_status (four separate stages) and next_action. Read only. ' +
        'Needs the buyer credential on the MCP connection. Never returns the card code.',
      inputSchema: { order_id: z.string().max(64).describe('order_id from gift_create_order or gift_list_orders.') },
      annotations: { title: 'Gift card order status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ order_id }) => {
      const cred = requiredCred();
      if (typeof cred !== 'string') return cred;
      const id = order_id.trim();
      if (!UUID_RE.test(id)) return fail('BAD_VALUE', 'order_id must be a UUID.');
      return read(`/v1/orders/${encodeURIComponent(id.toLowerCase())}`, cred, summarizeOrder);
    },
  );

  server.registerTool(
    'gift_list_orders',
    {
      title: 'My gift card orders',
      description: 'List this buyer\'s gift card orders, newest first (at most 20), with the four stages and next_action of each. Read only. Never returns card codes.',
      inputSchema: {},
      annotations: { title: 'My gift card orders', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      const cred = requiredCred();
      if (typeof cred !== 'string') return cred;
      return read('/v1/orders', cred, (j) => {
        const orders = Array.isArray(j.orders) ? j.orders : [];
        return orders.length ? `${orders.length} order(s). ${orders.map(summarizeOrder).join(' | ')}` : 'No gift card orders yet.';
      });
    },
  );
}
