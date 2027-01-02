# Changelog

All notable changes to this server are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). A new public capability raises the minor version, a fix or a
text change the patch version. "Hidden" tools are not registered on the public server.

## [Unreleased]

### Added

- PYUSD on Arbitrum and Ethereum, only for an invoice whose live quote lists it. Then `quote_invoice` adds it to
  `supportedSources` with its token contract, `create_deposit_order` makes an order of its own for it, and
  `payment_status` returns `state`, `pyusdStage` and `canTopUp: false` for such an order. Its `state` is `completed`
  only when the order itself completed; an invoice settled another way reads `invoice_settled_elsewhere`. A failed create or
  read gives one of our own codes and texts and, when it is stated without a contradiction, `rozoPaymentId`; no stage and
  no text of another system. Both tools say that a late payment is
  not applied automatically, and near `expiresAt` they say not to pay the order any more. A PYUSD mark on the order or on
  the router's answer is enough: then an address is given only for a payable order of the coin and chain asked for, and
  no text, the TRON / TON answers included, points to another coin or link. While no quote lists it, no tool,
  schema, description, server instruction or answer changes; `supported_coins` never lists it.

### Changed

- Agent Checkout tools (hidden): an empty `X-Rozo-Agent-Checkout-Credential` is refused instead of using `Authorization`.

## [0.11.1] - 2026-12-25

### Added

- Worker variable `BRIDGE_ROUTES` (not set in `wrangler.toml`): which USDC routes to and from Stellar are open. Without it
  they stay the same two, Base to Stellar and Stellar to Base, and no tool, schema, description, server instruction or answer changes.

## [0.11.0] - 2026-12-25

### Added

- Gift cards can be paid with USDC on Stellar (`EXPOSE_GIFT_STELLAR`, now set in `wrangler.toml`): the user sends the exact
  amount once, from their own G account, to the returned G address with the returned text memo of 8 digits. XLM, contract
  wallets and exchanges are not supported. No new tool and no schema change; `gift_stellar` in `GET /version` is true.

### Changed

- Gift cards: an order without a payment instruction shows its network fee as an amount only, because the order does not
  say on which chain it is paid. A Stellar quote whose answer leaves out its source has no text about a fee on top.

## [0.10.2] - 2026-12-25

### Changed

- Gift cards on Stellar (off, `EXPOSE_GIFT_STELLAR`): a quote whose total cannot be sent on Stellar is not orderable, the
  texts say that the amount to send is the total, and USDC on Stellar is listed once. Nothing changes while it is off.

## [0.10.1] - 2026-12-25

### Added

- `GET /version`: `flags` has one more entry, `gift_stellar`, which is false on the public server. It shows the new
  variable `EXPOSE_GIFT_STELLAR` (off, not set in `wrangler.toml`): paying for a gift card with USDC on Stellar. While it is
  off, Stellar is refused as before, and no tool, schema, description or server instruction changes.

## [0.10.0] - 2026-12-25

### Added

- The four gift card order tools are public: `gift_quote`, `gift_create_order`, `gift_order_status` and `gift_list_orders`.
  A quote, then an order, then the user pays from their own wallet. The public server has 24 tools (20 + 4).
- Payable with USDC or USDT on Ethereum, BNB Chain, Polygon or Arbitrum, USDC on Base, and USDC, USDT or SOL on Solana, as
  far as the product allows. The agent never receives the card code: the buyer claims it on https://gift.rozo.ai with
  their Passkey.

### Changed

- Gift order tools: a payment instruction is shown only when the order matches the product, total, chain and
  token the user confirmed (new arguments of `gift_create_order` and `gift_order_status`), a stablecoin amount fits the
  total (SOL has no price to compare with: the user confirms that amount) and the payment window has more than two minutes left.
- Gift order tools: `gift_list_orders` and a repeated `gift_create_order` never show an order as unpaid, expired or
  ready to claim; `gift_order_status` has the live state.
- Gift order tools: a custom amount that is not the amount of a package is checked against range and step before a quote, and a successful
  HTTP answer to a quote or new order that is not JSON is an unknown outcome with what to do next.
- Gift order tools: clearer warnings for an order on a chain not offered here, an expired quote and a repeated create.
- Gift order tools: a stablecoin amount to send may be above the order total by 10% plus 10, and now by no more than
  10% plus the total itself on an order below 10.
- Gift order tools: a quote answer whose status is neither `payable` nor `indicative` is `OUTCOME_UNKNOWN`; a new
  order that comes back without a product id or total amount gives `instruction_invalid` instead of `not_as_confirmed`
  when nothing else is against paying; the text at the order limit no longer points to a list of quotes, and
  to an earlier quote only when the user asks for exactly that one.
- Gift order tools: a custom amount is not quoted when the product detail fails the check of
  `gift_product_detail`.
- Gift order tools: an order awaiting payment on a chain not offered here, whose product, total or payment source
  is not the confirmed one, is `not_as_confirmed` instead of `chain_not_offered_here`.
- Gift order tools: an otherwise valid custom amount of a product that is not for sale (listed only, sold out, of unknown stock or
  without an open payment source) is refused as `NOT_FOR_SALE` before a quote.
- Gift order tools: an otherwise complete payable quote whose total is not in USDC is `not_orderable` (`total_not_usdc`).
- Gift order tools: a claim link is shown only on gift.rozo.ai.

## [0.9.0] - 2026-12-25

### Added

- The two read-only gift card catalog tools are public: `gift_catalog_search` and `gift_product_detail`. They need a buyer
  token in the request header `X-Rozo-Gift-Buyer-Token`, created at https://rozo.ai/connect-agent with a Rozo Wallet Passkey
  sign-in; without one they answer with these setup steps. The public server has 20 tools (18 + 2). Buying is not available
  through this server yet.

### Changed

- Gift card tools: the setup guidance names https://rozo.ai/connect-agent, the need for a client with custom request
  headers or a bearer token, and how long a token works.
- Gift catalog tools: an otherwise complete product with a package id twice is `PRODUCT_INCOMPLETE`, the summary names the
  first and last custom amount on the step when the step origin puts the minimum off it, the detail summary does not
  call a product without any amount to order buyable, a gift bearer token with a space is reported as malformed, and a
  `REQUOTE_REQUIRED` error names no order tool while only the catalog is on.

## [0.8.0] - 2026-12-25

### Added

- The four bridge tools are public: `bridge_supported`, `bridge_quote`, `bridge_create_order` and `bridge_status`. USDC between
  Base and Stellar, both directions, up to 10,000 USDC per order, counted on the amount the user pays, fee included. The
  public server has 18 tools (14 + 4).
- `GET /version`: the server version, the tools it lists now with their capability classes and a SHA-256 of their input
  schema, and which optional tool groups are on.
- This changelog.

### Changed

- `payment_status` applies the bridge rules to orders carrying either bridge mark.
- `bridge_status` with a `quoteId` compares the unpaid order with the quote, the recipient address
  included, and says not to pay an order that differs. With only a `rozoPaymentId` it says first that it cannot check this.
- Bridge tools: `PRICE_CHANGED`, `QUOTE_EXPIRED` and `QUOTE_CHANGED` say not to pay again if a payment was already
  sent.
- `bridge_status` for an expired quote without an order asks for a new quote instead of a retry.
- Bridge tools: an order that comes back under another app is `ORDER_MISMATCH` in both `bridge_create_order` and
  `bridge_status`.

## [0.7.0] - 2026-12-23

The public server has 14 tools: `supported_coins`, `quote_invoice`, `create_deposit_order`, `payment_status`,
`payment_options`, `list_crypto_merchants`, `find_crypto_merchant`, `upi_create_checkout`, `funding_capabilities`,
`stellar_wallet_quote`, `stellar_wallet_create_order`, `stellar_wallet_order_status`,
`stellar_wallet_get_signing_request` and `stellar_wallet_submit_signed`.

### Added

- `upi_create_checkout`: UPI checkout through MuggleLink for payers in India.
- After the release, without a version change: hidden bridge tools (`EXPOSE_BRIDGE_TOOLS`), and `payment_status` follows the
  rules of bridge orders.
