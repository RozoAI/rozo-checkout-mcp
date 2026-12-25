/**
 * x402 payer tools: x402_topup and x402_sign.
 *
 * Contract (rozo-mpprouter /v1/x402/*, same as the @rozoai/checkout CLI):
 *
 *   POST /v1/x402/keys    {}                                       -> the key, once (called by the user, never by this server)
 *   POST /v1/x402/topup   { amount, token, chain }                 -> one-time deposit order
 *   POST /v1/x402/sign    { accepts, budget, idempotencyKey, ... } -> { paymentSignature } (PAYMENT-SIGNATURE value)
 *   Authorization: Bearer <agent key ak_...>
 *   503 = the payer is off for this key ("x402 payer not enabled").
 *
 * Credential rule (same as the gift tools): the agent key comes ONLY from the
 * MCP connection's headers ("X-Rozo-X402-Agent-Key", preferred, or
 * "Authorization: Bearer ak_..."). It is never a tool argument, never created
 * by a tool, never part of a result or an error, never stored, and is
 * forwarded only to Rozo's x402 API.
 *
 * Payment leg: USDC on Base (eip155:8453) only, x402 scheme "exact". Solana
 * USDC is still recognized (constants and v1 alias kept) but refused with a
 * "Solana payment leg is coming later" reason until that leg ships. USDT is
 * topup-only.
 *
 * Top ups accept USDC and USDT only (rozo-mpprouter parseTopupSource refuses
 * Lightning and native coins with X402_TOPUP_SOURCE_UNSUPPORTED). Native coins
 * and sats are for paying OpenRouter through ROZO Checkout
 * (create_deposit_order), not for the x402 balance.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { UpstreamError, type FetchLike } from './api';
import { isBlacklisted } from './blacklist';
import { holdsCredential, maskCredentials } from './gift';
import { SUPPORT } from './support';
import { CLIENT_LABEL } from './version';

export const X402_BASE = 'https://apiserver.mpprouter.dev/v1/x402';
const TIMEOUT_MS = 20_000;

export const NETWORK_BASE = 'eip155:8453';
export const NETWORK_SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
export const USDC_ASSET: Record<string, string> = {
  [NETWORK_BASE]: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  [NETWORK_SOLANA]: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
};
const V1_ALIASES: Record<string, string> = { base: NETWORK_BASE, solana: NETWORK_SOLANA };

/**
 * Topup coins: USDC and USDT only, mirroring the stablecoin source table the
 * router accepts for /v1/x402/topup (rozo-mpprouter STABLE_SOURCES).
 */
export const TOPUP_SOURCES = [
  { chain: '1', name: 'Ethereum', tokens: ['USDC', 'USDT'] },
  { chain: '56', name: 'BNB Chain', tokens: ['USDC', 'USDT'] },
  { chain: '137', name: 'Polygon', tokens: ['USDC', 'USDT'] },
  { chain: '900', name: 'Solana', tokens: ['USDC', 'USDT'] },
  { chain: '42161', name: 'Arbitrum', tokens: ['USDC', 'USDT'] },
  { chain: '8453', name: 'Base', tokens: ['USDC'] },
  { chain: '1500', name: 'Stellar', tokens: ['USDC'] },
] as const;
const TOPUP_CHAINS = TOPUP_SOURCES.map((s) => s.chain) as unknown as [string, ...string[]];
/** Native coins and BTC: valid for ROZO Checkout, never for an x402 top up. */
const NON_STABLE_TOKENS = new Set(['ETH', 'BNB', 'SOL', 'POL', 'MATIC', 'XLM', 'BTC', 'SATS']);
export const TOPUP_STABLE_ONLY =
  'x402 top ups accept USDC and USDT only. Holding a native coin or sats? Use create_deposit_order / ROZO Checkout to top up OpenRouter instead.';
export const TOPUP_MIN_USD = 5;
/** The fee comes out of the amount paid. The credited figure itself always comes from the API (creditUsd). */
export const TOPUP_FEE_NOTE = 'The balance is credited the amount you pay minus the fee: 1%, rounded down to the cent. Top ups sent from Ethereum pay at least $0.10.';

export const RETRYABLE_503 = new Set(['X402_RETRY', 'X402_PAYER_MODE_CHANGED', 'X402_LEDGER_UNAVAILABLE']);
const DISABLED = 'x402 payer not enabled for this key right now; nothing was charged. Try again later, or email hi@rozo.ai (never send the key itself).';
export const SOLANA_COMING_LATER = 'Solana payment leg is coming later';
/** Networks this payer signs for today. */
export const PAYABLE_NETWORKS = new Set<string>([NETWORK_BASE]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Header that carries the agent key. "Authorization: Bearer ak_..." also works. */
export const X402_KEY_HEADER = 'x-rozo-x402-agent-key';
/** An agent key exactly as Rozo issues it: ak_ + 43 base64url characters. */
const KEY_RE = /^ak_[A-Za-z0-9_-]{43}$/;

export type AgentKey = { state: 'ok'; value: string } | { state: 'missing' } | { state: 'malformed' };

const SET_HEADER = 'set it on this MCP connection as header "X-Rozo-X402-Agent-Key: ak_..." (or "Authorization: Bearer ak_...")';
const KEY_REQUIRED =
  'This tool needs a Rozo x402 agent key, read only from the headers of the MCP connection. The user creates one in their own terminal with ' +
  `"curl -X POST ${X402_BASE}/keys" (it is shown once and owns the balance), stores it securely, and then has to ${SET_HEADER}. ` +
  'Do not run that command for the user, and never ask for the key in the chat or a tool argument.';
const KEY_MALFORMED =
  'The x402 agent key configured on this MCP connection is malformed (it is ak_ followed by 43 characters). ' +
  `Ask the user to check the connector configuration and ${SET_HEADER}. Never ask for the key in the chat.`;
/** The one answer for refused arguments. It never repeats a name or a value of the call. */
export const ARGUMENTS_REFUSED =
  'Nothing was sent: the call has an argument this tool does not take, or an argument that looks like a credential. ' +
  `The agent key is never an argument: ${SET_HEADER}. ` +
  `If a key was pasted into the chat or an argument, tell the user to treat it as exposed: email ${SUPPORT.email} to have it suspended (without sending the key itself) and create a new one.`;

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

/** Output boundary: every result, success or error, is masked, so nothing Rozo echoes can carry a credential. */
function ok(payload: unknown): ToolResult {
  return { content: [{ type: 'text', text: maskCredentials(JSON.stringify(payload, null, 2)) }] };
}

function fail(code: string, message: string, extra: Record<string, unknown> = {}): ToolResult {
  return { ...ok({ error: { code, message }, ...extra }), isError: true };
}

function short(v: unknown, max = 300): string {
  // Masked before the cut, so a truncated key cannot get past the output mask.
  return maskCredentials(String(v ?? ''))
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\bak_[A-Za-z0-9_-]{8,}/g, 'ak_<redacted>')
    .slice(0, max);
}

/** One call to Rozo's x402 API. A 503 becomes X402_PAYER_DISABLED. */
export async function x402Request(fetchFn: FetchLike, method: 'GET' | 'POST', path: string, key: string | null, body?: unknown): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res: Response;
  let text: string;
  try {
    res = await fetchFn(`${X402_BASE}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        'user-agent': CLIENT_LABEL,
        'x-rozo-client': CLIENT_LABEL,
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    text = await res.text();
  } catch (err: any) {
    throw new UpstreamError(err?.name === 'AbortError' ? 'HTTP_TIMEOUT' : 'HTTP_UNREACHABLE', `${method} ${path} failed`, null);
  } finally {
    clearTimeout(timer);
  }
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (res.status === 503) {
    // A few 503s mean "retry with the same idempotencyKey"; the rest mean the
    // payer is not switched on (off, shadow, not configured).
    const serverCode = typeof json?.code === 'string' ? json.code : typeof json?.error?.code === 'string' ? json.error.code : '';
    if (RETRYABLE_503.has(serverCode)) throw new UpstreamError(serverCode, 'Transient x402 payer error. Retry with the same idempotencyKey.', 503);
    throw new UpstreamError('X402_PAYER_DISABLED', DISABLED, 503);
  }
  if (!res.ok) {
    const code =
      (typeof json?.code === 'string' && json.code) ||
      (typeof json?.error?.code === 'string' && json.error.code) ||
      (typeof json?.error === 'string' && /^[A-Z][A-Z0-9_]+$/.test(json.error) && json.error) ||
      `HTTP_${res.status}`;
    const message =
      (typeof json?.message === 'string' && json.message) ||
      (typeof json?.error === 'string' && json.error) ||
      (typeof json?.error?.message === 'string' && json.error.message) ||
      `HTTP ${res.status}`;
    throw new UpstreamError(short(code, 64), short(message), res.status);
  }
  if (json === null || typeof json !== 'object') throw new UpstreamError('HTTP_BAD_JSON', 'Upstream returned a non-JSON body.', res.status);
  return json;
}

function pick(obj: any, ...paths: string[]): any {
  for (const p of paths) {
    const v = p.split('.').reduce((o: any, k) => (o == null ? undefined : o[k]), obj);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return null;
}

/** Classify one accepts entry; returns a reason string when this payer cannot sign it. */
export function unsupportedReason(req: any): string | null {
  const reason = rawUnsupportedReason(req);
  // Reasons quote caller-supplied fields; never let one echo a key or control characters.
  return reason === null ? null : short(reason, 160);
}

function rawUnsupportedReason(req: any): string | null {
  if (!req || typeof req !== 'object' || Array.isArray(req)) return 'not an object';
  if (req.scheme !== 'exact') return `scheme ${String(req.scheme)} (only exact)`;
  const network = V1_ALIASES[req.network] ?? req.network;
  const usdc = USDC_ASSET[network];
  if (!usdc) return `network ${String(req.network)} (only Base USDC)`;
  if (!PAYABLE_NETWORKS.has(network)) return network === NETWORK_SOLANA ? `USDC on Solana (${SOLANA_COMING_LATER})` : `network ${String(req.network)} (only Base USDC)`;
  const assetOk = network === NETWORK_BASE ? String(req.asset ?? '').toLowerCase() === usdc.toLowerCase() : String(req.asset ?? '') === usdc;
  if (!assetOk) return `asset ${String(req.asset)} is not USDC`;
  const amount = String(req.amount ?? req.maxAmountRequired ?? '');
  if (!/^\d+$/.test(amount) || BigInt(amount) <= 0n) return 'missing or invalid amount';
  const payTo = typeof req.payTo === 'string' ? req.payTo.trim() : '';
  const payToOk = network === NETWORK_BASE ? /^0x[0-9a-fA-F]{40}$/.test(payTo) : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(payTo);
  if (!payToOk) return 'payTo is not a valid address for that network';
  return null;
}

export interface X402Context {
  fetchFn: FetchLike;
  /** Agent key from the MCP connection's headers. */
  agentKey: AgentKey;
}

/**
 * The agent key from an incoming MCP request. The dedicated header wins;
 * otherwise "Authorization: Bearer ak_...". gb_ (gift) and ac_ (Agent
 * Checkout) bearers are left to their own readers and are never read here.
 */
export function agentKeyFromRequest(request: Request): AgentKey {
  const dedicated = request.headers.get(X402_KEY_HEADER);
  // Present but empty is malformed too: it must not fall back to another key.
  if (dedicated !== null) {
    const v = dedicated.trim().replace(/^Bearer\s+/i, '');
    return KEY_RE.test(v) ? { state: 'ok', value: v } : { state: 'malformed' };
  }
  const m = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '');
  const token = m?.[1] ?? '';
  if (!token.startsWith('ak_')) return { state: 'missing' };
  return KEY_RE.test(token) ? { state: 'ok', value: token } : { state: 'malformed' };
}

/** A payment header value is base64 JSON, which the output mask cannot read: look for a credential inside it. */
function signatureHoldsCredential(value: string): boolean {
  if (holdsCredential(value)) return true;
  try {
    const decoded = atob(value.trim().replace(/-/g, '+').replace(/_/g, '/'));
    if (holdsCredential(decoded)) return true;
    return holdsCredential(JSON.parse(decoded));
  } catch {
    return false; // not base64, or not JSON: what could be read was checked above
  }
}

function fromError(err: unknown): ToolResult {
  if (err instanceof UpstreamError) return fail(err.code, err.message, { httpStatus: err.httpStatus });
  return fail('INTERNAL', 'Unexpected error.');
}

const PAY_LEG = 'The x402 payment leg is USDC on Base (eip155:8453) only, scheme "exact"; Solana payment leg is coming later. USDT can fund the balance (x402_topup) but never pays a seller directly.';

const TOPUP_SHAPE = {
  amount: z.string().max(16).describe(`USD amount you pay, e.g. "20". ${TOPUP_FEE_NOTE} Minimum 5.`),
  token: z.string().min(2).max(8).describe('Coin you will send: USDC or USDT (USDT not on Base or Stellar).'),
  chain: z
    .enum(TOPUP_CHAINS, { error: `chain must be one of ${TOPUP_CHAINS.join(', ')}. ${TOPUP_STABLE_ONLY}` })
    .describe('Chain id: "1" Ethereum, "56" BNB Chain, "137" Polygon, "900" Solana, "42161" Arbitrum, "8453" Base, "1500" Stellar.'),
};
const SIGN_SHAPE = {
  accepts: z
    .array(z.record(z.string(), z.unknown()))
    .min(1)
    .max(8)
    .describe('Payment requirement(s) copied verbatim from the 402 challenge "accepts" list. Pass the one you chose.'),
  budget: z.string().max(16).describe('Most this one payment may cost, in USD, e.g. "0.50". Rozo refuses to sign above it.'),
  idempotencyKey: z.string().max(64).describe('UUID you generate once per payment and reuse on retries.'),
  x402Version: z.number().int().min(1).max(9).optional().describe('x402Version from the challenge (2 if it came in the PAYMENT-REQUIRED header).'),
  resource: z.record(z.string(), z.unknown()).optional().describe('The "resource" object from the challenge, if present.'),
};
/** Tool name -> its parameters. The registered schema and the argument guard both come from here. */
const SHAPES = new Map<string, z.ZodRawShape>([['x402_topup', TOPUP_SHAPE], ['x402_sign', SIGN_SHAPE]]);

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
 * Checks every call of an x402 tool on its raw arguments, before the SDK
 * parses them: a parser can drop or rewrite what it does not know, so nothing
 * after it can tell what the caller sent. Call after server.connect(transport).
 */
export function guardX402Arguments(transport: Transport): void {
  const next = transport.onmessage;
  transport.onmessage = (message, extra) => {
    const call = message as { id?: string | number; method?: string; params?: { name?: unknown; arguments?: unknown } };
    const shape = call.method === 'tools/call' ? SHAPES.get(String(call.params?.name)) : undefined;
    if (shape && call.id !== undefined && !argumentsAllowed(shape, call.params?.arguments)) {
      void transport.send({ jsonrpc: '2.0', id: call.id, result: fail('X402_ARGUMENTS_REFUSED', ARGUMENTS_REFUSED) });
      return;
    }
    next?.(message, extra);
  };
}

export function registerX402Tools(server: McpServer, ctx: X402Context): void {
  const requiredKey = (): string | ToolResult => {
    if (ctx.agentKey.state === 'ok') return ctx.agentKey.value;
    return ctx.agentKey.state === 'malformed' ? fail('X402_KEY_MALFORMED', KEY_MALFORMED) : fail('X402_NO_KEY', KEY_REQUIRED);
  };

  server.registerTool(
    'x402_topup',
    {
      title: 'Top up the x402 balance',
      description:
        'Fund a prepaid Rozo x402 balance with USDC or USDT, through a one-time deposit address you pay from your own wallet. ' +
        'Same fields as POST /v1/x402/topup: amount (USD you pay), token, chain. ' +
        TOPUP_FEE_NOTE +
        ' Topup coins: USDC/USDT on Ethereum, BNB Chain, Polygon, Solana, Arbitrum; USDC on Base, Stellar. ' +
        'Native coins (ETH, BNB, SOL, ...) and BTC/Lightning are not accepted for top ups. Holding a native coin or sats? Use create_deposit_order / ROZO Checkout to top up OpenRouter instead. ' +
        PAY_LEG +
        ' The agent key is read only from the headers of the MCP connection, never from an argument. Minimum $5.',
      inputSchema: z.strictObject(TOPUP_SHAPE),
      annotations: { title: 'Top up the x402 balance', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ amount, token, chain }) => {
      try {
        const amt = amount.trim();
        if (!/^\d+(\.\d{1,2})?$/.test(amt)) return fail('BAD_VALUE', 'amount must be a USD amount like "20" or "20.50".');
        if (Number(amt) < TOPUP_MIN_USD) return fail('BAD_VALUE', `Minimum topup is $${TOPUP_MIN_USD}.`);
        const tok = token.trim().toUpperCase();
        if (NON_STABLE_TOKENS.has(tok)) {
          return fail('X402_TOPUP_SOURCE_UNSUPPORTED', TOPUP_STABLE_ONLY, { topupSources: TOPUP_SOURCES });
        }
        const row = TOPUP_SOURCES.find((s) => s.chain === chain);
        if (!row || !(row.tokens as readonly string[]).includes(tok)) {
          return fail('UNSUPPORTED_SOURCE', `${tok} on ${row?.name ?? chain} is not a topup coin.`, { topupSources: TOPUP_SOURCES });
        }
        const key = requiredKey();
        if (typeof key !== 'string') return key;
        // `source` repeats the choice in create-invoice's shape: a router reading
        // only `source` would otherwise fall back to its default coin.
        const resp = await x402Request(ctx.fetchFn, 'POST', '/topup', key, {
          amount: amt,
          token: tok,
          chain,
          source: { chainId: chain, tokenSymbol: tok },
        });
        const gotChain = pick(resp, 'deposit.chainId', 'deposit.chain', 'chainId', 'chain');
        const gotToken = pick(resp, 'deposit.tokenSymbol', 'deposit.token', 'tokenSymbol', 'token');
        if ((gotChain !== null && String(gotChain) !== chain) || (gotToken !== null && String(gotToken).toUpperCase() !== tok)) {
          return fail('X402_TOPUP_MISMATCH', `Rozo returned a deposit for a different coin (${short(gotToken, 12)} on chain ${short(gotChain, 12)}). Do not send anything; the address is withheld.`);
        }
        const address = pick(resp, 'depositAddress', 'receiverAddress', 'address', 'deposit.address');
        if (!address) return fail('X402_BAD_TOPUP', 'Rozo returned a topup order without a deposit address.');
        if (address && isBlacklisted(address)) {
          return fail('BLACKLIST_HIT', 'The deposit address matches a known compromised address. Do NOT send anything.');
        }
        const memo = pick(resp, 'memo', 'receiverMemo', 'deposit.memo');
        return ok({
          orderId: pick(resp, 'paymentId', 'orderId', 'rozoPaymentId', 'id'),
          deposit: {
            chain: gotChain ?? chain,
            token: gotToken ?? tok,
            amount: pick(resp, 'payAmount', 'amountToSend', 'deposit.amount', 'amount'),
            address,
            memo,
          },
          // Net of the fee, from the API only: `amt` is what the payer sends, not what is credited.
          creditUsd: pick(resp, 'creditUsd'),
          expiresAt: pick(resp, 'expiresAt', 'deposit.expiresAt'),
          instructions: [
            'Send exactly deposit.amount of deposit.token on deposit.chain to deposit.address, once, from your own wallet.',
            memo ? 'Include the memo exactly as given.' : 'No memo is used for this deposit.',
            `The balance is credited after the deposit confirms. ${TOPUP_FEE_NOTE}`,
            'Then pay x402 endpoints with x402_sign.',
          ],
          support: SUPPORT,
        });
      } catch (err) {
        return fromError(err);
      }
    },
  );

  server.registerTool(
    'x402_sign',
    {
      title: 'Sign an x402 payment',
      description:
        'Pay an x402 endpoint from the prepaid Rozo balance. You make the HTTP request yourself; when it answers 402, pass the payment requirement you chose from its "accepts" list here. ' +
        'Returns the value to send in the PAYMENT-SIGNATURE header (x402 v1: X-PAYMENT); replay the same request with it. ' +
        'Same fields as POST /v1/x402/sign: accepts, budget, idempotencyKey. ' +
        PAY_LEG +
        ' The agent key is read only from the headers of the MCP connection, never from an argument. Generate one idempotencyKey (UUID) per payment and reuse it on every retry: the same key returns the same signature instead of charging twice. ' +
        'Never send Rozo your request body, headers or the seller API keys; only the accepts entry. A 503 (other than X402_RETRY) means the x402 payer is not enabled for this key; nothing was charged.',
      inputSchema: z.strictObject(SIGN_SHAPE),
      annotations: { title: 'Sign an x402 payment', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ accepts, budget, idempotencyKey, x402Version, resource }) => {
      try {
        if (!UUID_RE.test(idempotencyKey)) return fail('BAD_VALUE', 'idempotencyKey must be a UUID. Generate one per payment and reuse it on retries.');
        if (!/^\d+(\.\d{1,6})?$/.test(budget.trim())) return fail('BAD_VALUE', 'budget must be a USD amount like "0.50".');
        const reasons = accepts.map(unsupportedReason);
        const bad = reasons.find((r) => r !== null);
        if (bad) {
          return fail('X402_UNSUPPORTED', `Rozo cannot sign this requirement: ${bad}. ${PAY_LEG}`, { offered: reasons });
        }
        for (const req of accepts) {
          if (isBlacklisted((req as any).payTo)) return fail('BLACKLIST_HIT', 'payTo matches a known compromised address. Refusing to pay.');
        }
        const key = requiredKey();
        if (typeof key !== 'string') return key;
        const body = {
          ...(x402Version !== undefined ? { x402Version } : {}),
          ...(resource !== undefined ? { resource } : {}),
          accepts,
          budget: budget.trim(),
          // Same cap under the name the router reads.
          maxAmountUsd: budget.trim(),
          idempotencyKey,
        };
        const resp = await x402Request(ctx.fetchFn, 'POST', '/sign', key, body);
        const signature =
          pick(resp, 'paymentSignature', 'PAYMENT-SIGNATURE', 'signature', 'headerValue', 'header.value') ??
          (resp?.paymentPayload && typeof resp.paymentPayload === 'object' ? btoa(JSON.stringify(resp.paymentPayload)) : null);
        if (typeof signature !== 'string' || !signature) return fail('X402_BAD_SIGNATURE', 'Rozo answered without a PAYMENT-SIGNATURE value.', { idempotencyKey });
        if (signatureHoldsCredential(signature)) return fail('X402_BAD_SIGNATURE', 'The PAYMENT-SIGNATURE value from Rozo contains a credential, so it is withheld.', { idempotencyKey });
        const headerName =
          [resp?.headerName, resp?.header].find((h) => typeof h === 'string' && /^[A-Za-z-]+$/.test(h)) ??
          ((x402Version ?? 2) >= 2 ? 'PAYMENT-SIGNATURE' : 'X-PAYMENT');
        return ok({
          headerName,
          paymentSignature: signature,
          paymentId: pick(resp, 'paymentId', 'id'),
          idempotencyKey,
          balanceUsd: pick(resp, 'balanceUsd', 'remainingUsd'),
          next: `Replay your original request with header "${headerName}: <paymentSignature>". If it fails on the network, retry the replay with the same value; if /sign itself fails, retry with the same idempotencyKey.`,
        });
      } catch (err) {
        // Hand the key back so the caller retries /sign with the SAME one.
        if (err instanceof UpstreamError && err.code !== 'X402_PAYER_DISABLED') {
          return fail(err.code, err.message, { httpStatus: err.httpStatus, idempotencyKey, retry: 'Retry x402_sign with the same idempotencyKey.' });
        }
        return fromError(err);
      }
    },
  );
}
