import { metadata, page, wantsPage } from './site';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { srcFromRequestUrl } from './attribution';
import { buildServer } from './server';
import { clientForwardFrom } from './client-ip';
import { agentKeyFromRequest, guardX402Arguments, X402_KEY_HEADER } from './x402';
import { acCredentialFromRequest } from './agent-checkout';
import { giftCredentialFromRequest, guardGiftArguments } from './gift';
import { toolSurface } from './surface';
import { SERVER_NAME, VERSION } from './version';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, accept, authorization, mcp-session-id, mcp-protocol-version, last-event-id, x-rozo-agent-checkout-credential, x-rozo-gift-buyer-token',
  'access-control-expose-headers': 'mcp-session-id, mcp-protocol-version',
};

function withCors(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
  return out;
}

function json(body: unknown, status = 200): Response {
  return withCors(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
}

export interface Env {
  /** Same value as the Supabase secret and the intentapiv4 proxy (see client-ip.ts). Optional. */
  ROZO_PROXY_SECRET?: string;
  /** "1" / "true" registers the two x402 tools (x402_topup, x402_sign). Unset = hidden: the server then
   *  lists only the checkout and Stellar wallet tools, which create orders the user pays from their own
   *  wallet. Kept off by default for directory submissions (founder decision 2026-10-21). */
  EXPOSE_X402_TOOLS?: string;
  /** "1" / "true" registers the two Agent Checkout tools (agent_checkout_request_payment,
   *  agent_checkout_request_status). Unset = hidden. The backend switch is separate (mpprouter). */
  EXPOSE_AGENT_CHECKOUT_TOOLS?: string;
  /** "1" / "true" registers the two read-only gift card catalog tools (gift_catalog_search,
   *  gift_product_detail). Unset = hidden. On in wrangler.toml since 0.9.0. The Router side has its own
   *  switches. */
  EXPOSE_GIFT_TOOLS?: string;
  /** "1" / "true" also registers gift_quote (each payable quote reserves a supplier invoice),
   *  gift_create_order, gift_order_status and gift_list_orders. Has no effect unless
   *  EXPOSE_GIFT_TOOLS is on. Unset = hidden. On in wrangler.toml since 0.10.0. */
  EXPOSE_GIFT_ORDER_TOOLS?: string;
  /** "1" / "true" also lets a gift card be paid with USDC on Stellar (shared address plus a text memo). Has no
   *  effect unless the gift order tools are on. Unset = Stellar is refused. On in wrangler.toml since 0.11.0. */
  EXPOSE_GIFT_STELLAR?: string;
  /** "1" / "true" registers the four bridge tools (bridge_supported, bridge_quote, bridge_create_order,
   *  bridge_status). Unset = hidden. On in wrangler.toml since 0.8.0. */
  EXPOSE_BRIDGE_TOOLS?: string;
  /** Largest bridge order in USD, fee included, as a plain decimal string (from 0.01 to 10000). Required with
   *  EXPOSE_BRIDGE_TOOLS: without a valid value nothing can be quoted or ordered. No default; set in wrangler.toml. */
  BRIDGE_MAX_ORDER_USD?: string;
  /** The open bridge routes, as comma separated names such as "base-stellar,stellar-base" (bridge-routes.ts). It is
   *  the whole list: a default route that it does not name is closed. Unset = those two. Unknown names open nothing. */
  BRIDGE_ROUTES?: string;
}

function flagOn(v: string | undefined): boolean {
  const s = (v ?? '').trim().toLowerCase();
  return s === '1' || s === 'true';
}

export function x402ToolsEnabled(env: Env): boolean {
  return flagOn(env.EXPOSE_X402_TOOLS);
}

export function agentCheckoutToolsEnabled(env: Env): boolean {
  return flagOn(env.EXPOSE_AGENT_CHECKOUT_TOOLS);
}

export function giftToolsEnabled(env: Env): boolean {
  return flagOn(env.EXPOSE_GIFT_TOOLS);
}

export function giftOrderToolsEnabled(env: Env): boolean {
  return giftToolsEnabled(env) && flagOn(env.EXPOSE_GIFT_ORDER_TOOLS);
}

export function giftStellarEnabled(env: Env): boolean {
  return giftOrderToolsEnabled(env) && flagOn(env.EXPOSE_GIFT_STELLAR);
}

export function bridgeToolsEnabled(env: Env): boolean {
  return flagOn(env.EXPOSE_BRIDGE_TOOLS);
}

export async function handleMcp(request: Request, fetchFn: typeof fetch = fetch, env: Env = {}): Promise<Response> {
  // Stateless: a fresh server + transport per request, no session ids.
  // The x402 agent key travels as "X-Rozo-X402-Agent-Key" or "Authorization:
  // Bearer ak_..."; it is read only while the x402 tools are on, forwarded to
  // Rozo's x402 API only, never stored, logged or echoed.
  // The Agent Checkout credential travels as "Authorization: Bearer ac_..." or
  // "X-Rozo-Agent-Checkout-Credential"; it is forwarded to mpprouter's
  // /v1/agent-checkout API only, never stored, logged or echoed.
  // The gift buyer credential travels as "X-Rozo-Gift-Buyer-Token" or
  // "Authorization: Bearer gb_live_..."; it is forwarded to mpprouter's gift
  // purchase API (/v1/catalog, /v1/quotes, /v1/orders) only, same rules.
  const x402 = x402ToolsEnabled(env);
  const agentCheckout = agentCheckoutToolsEnabled(env);
  const gift = giftToolsEnabled(env);
  const server = buildServer({
    fetchFn: (u, i) => fetchFn(u, i),
    src: srcFromRequestUrl(request.url),
    forward: clientForwardFrom(request, env.ROZO_PROXY_SECRET),
    x402,
    agentKey: x402 ? agentKeyFromRequest(request) : { state: 'missing' },
    agentCheckout,
    acCredential: agentCheckout ? acCredentialFromRequest(request) : { state: 'missing' },
    gift,
    giftOrders: giftOrderToolsEnabled(env),
    giftStellar: giftStellarEnabled(env),
    giftCredential: gift ? giftCredentialFromRequest(request) : { state: 'missing' },
    bridge: bridgeToolsEnabled(env),
    bridgeMaxOrderUsd: env.BRIDGE_MAX_ORDER_USD,
    bridgeRoutes: env.BRIDGE_ROUTES,
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  if (x402) guardX402Arguments(transport);
  if (gift) guardGiftArguments(transport, giftOrderToolsEnabled(env));
  try {
    return withCors(await transport.handleRequest(request));
  } finally {
    // JSON response mode has fully produced the body by now.
    void server.close();
  }
}

/** GET /version: names, digests and booleans only. No value of a variable ever goes in here. */
export async function versionInfo(env: Env) {
  // The answer of tools/list itself, so the two cannot differ. Nothing of the visitor's request is used.
  const response = await handleMcp(
    new Request('https://mcp.rozo.ai/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
    fetch,
    env,
  );
  const { result } = await response.json<{ result: { tools: { name: string; inputSchema: unknown }[] } }>();
  return {
    name: SERVER_NAME,
    version: VERSION,
    tools: toolSurface(result.tools),
    flags: {
      bridge: bridgeToolsEnabled(env),
      gift_catalog: giftToolsEnabled(env),
      gift_orders: giftOrderToolsEnabled(env),
      gift_stellar: giftStellarEnabled(env),
      x402: x402ToolsEnabled(env),
      agent_checkout: agentCheckoutToolsEnabled(env),
    },
  };
}

export default {
  async fetch(request: Request, env: Env = {}): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === 'OPTIONS') {
      const res = withCors(new Response(null, { status: 204 }));
      // Named only while the x402 tools are on, so the public answer is unchanged.
      if (x402ToolsEnabled(env)) res.headers.set('access-control-allow-headers', `${CORS['access-control-allow-headers']}, ${X402_KEY_HEADER}`);
      return res;
    }
    if (pathname === '/healthz') return json({ ok: true, name: SERVER_NAME, version: VERSION });
    if (pathname === '/version' && request.method === 'GET') {
      const res = json(await versionInfo(env));
      res.headers.set('cache-control', 'no-store');
      return res;
    }
    if ((request.method === 'GET' || request.method === 'HEAD') &&
        (pathname === '/tools' || ((pathname === '/' || pathname === '/mcp') && wantsPage(request)))) {
      return page(request, handleMcp);
    }
    if (pathname === '/mcp') {
      // Stateless server: no standalone SSE stream (GET) and no sessions to end (DELETE).
      if (request.method !== 'POST') {
        return withCors(
          new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }), {
            status: 405,
            headers: { 'content-type': 'application/json', allow: 'POST, OPTIONS' },
          }),
        );
      }
      return handleMcp(request, fetch, env);
    }
    if (pathname === '/') {
      const response = json(metadata);
      response.headers.set('vary', 'Accept');
      return response;
    }
    return json({ error: 'not_found' }, 404);
  },
} satisfies ExportedHandler<Env>;
