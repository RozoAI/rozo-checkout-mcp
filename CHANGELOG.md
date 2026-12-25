# Changelog

All notable changes to this server are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). A new public capability raises the minor version, a fix or a
text change the patch version. "Hidden" tools are not registered on the public server.

## [Unreleased]

### Added

- `GET /version`: the server version, the tools it lists now with their capability classes and a SHA-256 of their input
  schema, and which optional tool groups are on.
- This changelog.

### Changed

- Bridge tools (hidden): `bridge_status` with a `quoteId` compares the unpaid order with the quote, the recipient address
  included, and says not to pay an order that differs. With only a `rozoPaymentId` it says first that it cannot check this.
- Bridge tools (hidden): `PRICE_CHANGED`, `QUOTE_EXPIRED` and `QUOTE_CHANGED` say not to pay again if a payment was already
  sent.
- Bridge tools (hidden): `bridge_status` for an expired quote without an order asks for a new quote instead of a retry.
- Bridge tools (hidden): an order that comes back under another app is `ORDER_MISMATCH` in both `bridge_create_order` and
  `bridge_status`.
- Gift order tools (hidden): a payment instruction is shown only when the order matches the product, total, chain and
  token the user confirmed (new arguments of `gift_create_order` and `gift_order_status`), its amount fits the total and
  the payment window has more than two minutes left.
- Gift order tools (hidden): `gift_list_orders` and a repeated `gift_create_order` never show an order as unpaid, expired or
  ready to claim; `gift_order_status` has the live state.
- Gift order tools (hidden): a custom amount is checked against range and step before a quote, and an unreadable quote or
  order answer is an unknown outcome with what to do next.
- `payment_status` never leads to a second payment. Every answer after which nothing may be sent says "If you already sent
  funds for this order, do NOT pay again" and whom to contact, and no longer says that nothing was lost. A fresh order is
  suggested only if nothing was sent. Only an open unpaid order, and a checkout order whose open invoice and order both
  allow it, still ask for money; otherwise `canTopUp` is `false`, and `remaining` and, with no money seen, `expected` are `null`.
- `payment_status` reads an order with one of the two marks of a bridge order by the bridge rules.
- `payment_status` by id and by link decide on the same reading of both upstream answers: a payment that only the router has
  seen stops every request for money, and a Payment Session is settled only once captured.
- Gift order tools (hidden): clearer warnings for an order on a chain not offered here, an expired quote and a repeated create.
- Agent Checkout tools (hidden): an empty `X-Rozo-Agent-Checkout-Credential` is refused instead of using `Authorization`.

## [0.7.0] - 2026-12-23

The public server has 14 tools: `supported_coins`, `quote_invoice`, `create_deposit_order`, `payment_status`,
`payment_options`, `list_crypto_merchants`, `find_crypto_merchant`, `upi_create_checkout`, `funding_capabilities`,
`stellar_wallet_quote`, `stellar_wallet_create_order`, `stellar_wallet_order_status`,
`stellar_wallet_get_signing_request` and `stellar_wallet_submit_signed`.

### Added

- `upi_create_checkout`: UPI checkout through MuggleLink for payers in India.
- After the release, without a version change: hidden bridge tools (`EXPOSE_BRIDGE_TOOLS`), and `payment_status` follows the
  rules of bridge orders.
