/**
 * Backend contract, mirrored from @rozoai/checkout scripts/src/lib/api.mjs.
 *
 *   quote   POST  {MPP}/quote-invoice          keyless
 *   create  POST  {MPP}/create-invoice         keyless (IP rate-gated)
 *   status  GET   {MPP}/invoice-status         keyless
 *   deposit GET   {INTENTS}/payments/<uuid>    keyless, read-only
 *   tron/ton GET  {MPP}/tron-ton-alpha/capability, POST {MPP}/tron-ton-alpha/option   keyless
 *
 * No credential is ever attached: there is nowhere in this client to put one.
 * The checkout tools never write to payment-api; their order creation goes
 * through mpprouter only, exactly like the CLI. The separate Stellar wallet
 * funding tools (src/funding.ts) use payment-api /funding/* keylessly.
 */
import { attributionFields } from './attribution';
import { CLIENT_LABEL } from './version';

export const MPP_BASE = 'https://apiserver.mpprouter.dev/v1/services/rozo-agent-api';
export const INTENTS_BASE = 'https://intentapiv4.rozo.ai/functions/v1/payment-api';
const TIMEOUT_MS = 20_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class UpstreamError extends Error {
  /** `body`: the parsed error body, for callers that know which of its fields are safe to pass on. */
  constructor(public code: string, message: string, public httpStatus: number | null, public body: any = null) {
    super(message);
  }
}

function short(v: unknown, max = 300): string {
  return String(v ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, max);
}

export interface RawResponse {
  status: number;
  ok: boolean;
  /** Parsed JSON body, or null when the body was empty or not JSON. */
  json: any;
}

/**
 * One upstream HTTP call with the shared timeout. Throws UpstreamError only
 * when the request could not complete (timeout, unreachable); any HTTP status
 * is returned to the caller. `headers` are added on top of the defaults.
 */
export async function rawRequest(
  fetchFn: FetchLike,
  method: 'GET' | 'POST',
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
  opts: { redirect?: 'follow' | 'error' | 'manual' } = {},
): Promise<RawResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res: Response;
  let text: string;
  try {
    res = await fetchFn(url, {
      method,
      headers: {
        accept: 'application/json',
        'user-agent': CLIENT_LABEL,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      ...(opts.redirect ? { redirect: opts.redirect } : {}),
    });
    // The timer also covers reading the body: a stalled body must not hang the tool call.
    text = await res.text();
  } catch (err: any) {
    throw new UpstreamError(err?.name === 'AbortError' ? 'HTTP_TIMEOUT' : 'HTTP_UNREACHABLE', `${method} upstream request failed`, null);
  } finally {
    clearTimeout(timer);
  }
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, json };
}

async function request(fetchFn: FetchLike, method: 'GET' | 'POST', url: string, body?: unknown): Promise<any> {
  const { status, ok, json } = await rawRequest(fetchFn, method, url, body);
  if (!ok) {
    const code =
      (typeof json?.code === 'string' && json.code) ||
      (typeof json?.error?.code === 'string' && json.error.code) ||
      `HTTP_${status}`;
    const message =
      (typeof json?.message === 'string' && json.message) ||
      (typeof json?.error === 'string' && json.error) ||
      (typeof json?.error?.message === 'string' && json.error.message) ||
      `HTTP ${status}`;
    throw new UpstreamError(short(code, 64), short(message), status, json);
  }
  if (json === null || typeof json !== 'object') {
    throw new UpstreamError('HTTP_BAD_JSON', 'Upstream returned a non-JSON body.', status);
  }
  return json;
}

export function makeApi(fetchFn: FetchLike) {
  return {
    quoteInvoice(url: string) {
      return request(fetchFn, 'POST', `${MPP_BASE}/quote-invoice`, { url });
    },
    createInvoice(args: { url: string; chainId: string; tokenSymbol: string; quoteReceipt?: string | null; src: string; email?: string | null; refundAddress?: string | null }) {
      return request(fetchFn, 'POST', `${MPP_BASE}/create-invoice`, buildCreateInvoiceBody(args));
    },
    invoiceStatus(rozoPaymentId: string) {
      const qs = new URLSearchParams({ rozo_payment_id: rozoPaymentId });
      return request(fetchFn, 'GET', `${MPP_BASE}/invoice-status?${qs.toString()}`);
    },
    /** Status by Coinbase link id (pl_* / paymentSession_*): how TRON / TON orders are tracked. */
    invoiceStatusByLink(linkId: string) {
      const qs = new URLSearchParams({ payment_id: linkId });
      return rawRequest(fetchFn, 'GET', `${MPP_BASE}/invoice-status?${qs.toString()}`);
    },
    alphaCapability() {
      return rawRequest(fetchFn, 'GET', `${MPP_BASE}/tron-ton-alpha/capability`);
    },
    /** Same body as checkout.rozo.ai/tron and /ton: { url, network, token }. Any HTTP status is returned. */
    alphaOption(args: { url: string; network: 'tron' | 'ton'; token: string }) {
      return rawRequest(fetchFn, 'POST', `${MPP_BASE}/tron-ton-alpha/option`, { url: args.url, network: args.network, token: args.token });
    },
    getPayment(rozoPaymentId: string) {
      return request(fetchFn, 'GET', `${INTENTS_BASE}/payments/${encodeURIComponent(rozoPaymentId)}`);
    },
  };
}

export type Api = ReturnType<typeof makeApi>;

/** Same body shape as the CLI's createInvoice, with this server's labels. */
export function buildCreateInvoiceBody(args: {
  url: string;
  chainId: string;
  tokenSymbol: string;
  quoteReceipt?: string | null;
  src: string;
  /** Optional payer contact email, already normalized. Omitted when absent. */
  email?: string | null;
  /** LTC, DOGE, BCH only: the payer's refund address on the coin's own chain, sent as refund_address. */
  refundAddress?: string | null;
}) {
  return {
    url: args.url,
    source: { chainId: String(args.chainId), tokenSymbol: args.tokenSymbol },
    ...(args.quoteReceipt ? { quoteReceipt: args.quoteReceipt } : {}),
    ...attributionFields(args.src),
    ...(args.email ? { email: args.email } : {}),
    ...(args.refundAddress ? { refund_address: args.refundAddress } : {}),
  };
}
