import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { makeApi, type FetchLike } from './api';
import { registerTools } from './tools';
import { registerX402Tools, type AgentKey } from './x402';
import { registerFundingTools } from './funding';
import { registerAgentCheckoutTools, type AcCredential } from './agent-checkout';
import { GIFT_CONNECT_HELP, giftOrderTerms, registerGiftTools, type GiftCredential } from './gift';
import { registerUpiTools } from './upi';
import { bridgeTerms, registerBridgeTools } from './bridge';
import { openRoutes, routeName } from './bridge-routes';
import type { ClientForward } from './client-ip';
import { SERVER_NAME, VERSION } from './version';
import { ORDER_CAP_USD, capCreditsText, capInvoiceText } from './coins';

/**
 * What a tool can do, for GET /version:
 *   read                  looks something up
 *   quote                 prices something
 *   create_order          a write: creates or advances an order, opens an invoice, or spends a balance
 *   payment_instructions  the answer can carry what to pay, or what to sign
 */
export type Capability = 'read' | 'quote' | 'create_order' | 'payment_instructions';

/** Every tool registered below, the hidden ones included. test/version.test.ts fails for a tool without a row. */
export const TOOL_CAPABILITIES: Readonly<Record<string, readonly Capability[]>> = {
  // registerTools
  supported_coins: ['read'],
  quote_invoice: ['quote'],
  create_deposit_order: ['create_order', 'payment_instructions'],
  payment_status: ['read'],
  payment_options: ['read'],
  list_crypto_merchants: ['read'],
  find_crypto_merchant: ['read'],
  // registerX402Tools
  x402_topup: ['create_order', 'payment_instructions'],
  x402_sign: ['create_order', 'payment_instructions'],
  // registerAgentCheckoutTools
  agent_checkout_request_payment: ['create_order'],
  agent_checkout_request_status: ['read'],
  // registerGiftTools
  gift_catalog_search: ['read'],
  gift_product_detail: ['read'],
  // A payable quote opens a supplier invoice.
  gift_quote: ['quote', 'create_order'],
  gift_create_order: ['create_order', 'payment_instructions'],
  gift_order_status: ['read', 'payment_instructions'],
  // Stored orders: never with an instruction, see storedOrderView.
  gift_list_orders: ['read'],
  // registerUpiTools
  upi_create_checkout: ['create_order', 'payment_instructions'],
  // registerBridgeTools
  bridge_supported: ['read'],
  bridge_quote: ['quote'],
  bridge_create_order: ['create_order', 'payment_instructions'],
  bridge_status: ['read'],
  // registerFundingTools
  funding_capabilities: ['read'],
  stellar_wallet_quote: ['quote'],
  stellar_wallet_create_order: ['create_order', 'payment_instructions'],
  stellar_wallet_order_status: ['read', 'payment_instructions'],
  stellar_wallet_get_signing_request: ['create_order', 'payment_instructions'],
  stellar_wallet_submit_signed: ['create_order'],
};

export function buildServer(opts: { fetchFn: FetchLike; src: string; now?: () => number; agentKey?: AgentKey; forward?: ClientForward; x402?: boolean; agentCheckout?: boolean; acCredential?: AcCredential; gift?: boolean; giftOrders?: boolean; giftStellar?: boolean; giftCredential?: GiftCredential; bridge?: boolean; bridgeMaxOrderUsd?: unknown; bridgeRoutes?: unknown }): McpServer {
  const x402 = opts.x402 === true;
  const agentCheckout = opts.agentCheckout === true;
  const gift = opts.gift === true;
  const bridge = opts.bridge === true;
  const routes = openRoutes(opts.bridgeRoutes);
  // The gift card terms offer this one route by name.
  const stellarToBase = bridge && routes.some((r) => routeName(r) === 'stellar-base');
  const server = new McpServer(
    { name: SERVER_NAME, version: VERSION, title: 'Rozo Checkout' },
    {
      instructions:
        'Pay an OpenRouter (Coinbase payment link) top-up with USDC/USDT on Ethereum, BNB Chain, Polygon, Arbitrum, Solana, USDC on Base or Stellar, native ETH (Ethereum, Base, Arbitrum), BNB, POL or SOL, BTC over Lightning, USDT and TRX on TRON, or USDT on TON. ' +
        'Flow: quote_invoice -> create_deposit_order -> the user sends from their own wallet -> payment_status. This server never holds keys or funds. ' +
        'Offer a native coin only when quote_invoice lists it in supportedSources for that invoice; a native order is exact-out, priced until quoteExpiresAt, up to ' + capCreditsText(ORDER_CAP_USD).replace(' credits', ' OpenRouter credits') + ' per invoice (about ' + capInvoiceText(ORDER_CAP_USD) + '; POL included). ' +
        'TRON and TON: offer them when quote_invoice lists them; create_deposit_order returns one exact amount, address and (TON, when required) comment until expiresAt; send it exactly once, then call payment_status with the url (no rozoPaymentId). ' +
        (x402
          ? 'x402 APIs: x402_topup funds a prepaid Rozo balance with USDC or USDT only (native coins and Lightning are for create_deposit_order); x402_sign returns a PAYMENT-SIGNATURE for one 402 requirement (USDC on Base only; Solana later). You make the paid HTTP request yourself. The agent key is set on the connection, never as an argument. '
          : '') +
        (agentCheckout
          ? 'Agent Checkout (bound agents): agent_checkout_request_payment asks the owner to pay a Coinbase payment link; nothing is paid until the owner approves in Discord; then agent_checkout_request_status. The credential is set on the connection, never as an argument. '
          : '') +
        (gift
          ? (opts.giftOrders === true
            ? 'Gift cards (beta): gift_catalog_search -> gift_product_detail (browse amounts here) -> the user chooses -> gift_quote once per confirmed choice (each payable quote reserves a real supplier invoice; never quote speculatively) -> show the payable quote and get the user\'s explicit confirmation -> gift_create_order (one new idempotency_key per confirmation, reused on retries) -> the user pays next_action.payment once -> gift_order_status. Card codes are claimed only by the original buyer on the claim page with their Passkey; no tool reveals them. ' + giftOrderTerms(stellarToBase, opts.giftStellar === true)
            : 'Gift cards (beta, read only): gift_catalog_search -> gift_product_detail (packages and amounts). Buying is not available through this connector; to buy, the user continues on the Rozo website. ') +
            GIFT_CONNECT_HELP
          : '') +
        (bridge
          ? 'Bridge (beta): bridge_supported -> bridge_quote -> show the quote and get the user\'s explicit confirmation of destination address, chain and amount -> bridge_create_order once -> the user pays once from their own wallet -> bridge_status. ' +
            bridgeTerms(opts.bridgeMaxOrderUsd, routes) +
            ' After an unknown outcome check bridge_status with the same quoteId before anything else. '
          : '') +
        'UPI (payers in India only): upi_create_checkout takes the payment link and returns a mugglelink.com checkout page; the payer signs in and pays there by UPI. Use one method per invoice, never UPI and a deposit order together. ' +
        'Stellar wallet: funding_capabilities -> stellar_wallet_quote -> stellar_wallet_create_order -> the user follows deposit.amountPolicy and min/max bounds, paying once before payBefore (USDC or USDT, same deposit address on Base, Ethereum, Arbitrum, Polygon) -> stellar_wallet_order_status -> if asked, stellar_wallet_get_signing_request, the receiver wallet signs once, stellar_wallet_submit_signed. Fees come from the quote. Never ask for a secret key.',
    },
  );
  registerTools(server, { api: makeApi(opts.fetchFn), src: opts.src, now: opts.now, fetchFn: opts.fetchFn });
  if (x402) registerX402Tools(server, { fetchFn: opts.fetchFn, agentKey: opts.agentKey ?? { state: 'missing' } });
  if (agentCheckout) registerAgentCheckoutTools(server, { fetchFn: opts.fetchFn, credential: opts.acCredential ?? { state: 'missing' } });
  if (gift) registerGiftTools(server, { fetchFn: opts.fetchFn, credential: opts.giftCredential ?? { state: 'missing' }, now: opts.now, orders: opts.giftOrders === true, stellar: opts.giftStellar === true });
  registerUpiTools(server, { fetchFn: opts.fetchFn, src: opts.src, now: opts.now });
  if (bridge) registerBridgeTools(server, { fetchFn: opts.fetchFn, now: opts.now, forward: opts.forward ?? null, maxOrderUsd: opts.bridgeMaxOrderUsd, routes });
  registerFundingTools(server,{ fetchFn: opts.fetchFn, now: opts.now, forward: opts.forward ?? null });
  return server;
}
