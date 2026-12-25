# Changelog

All notable changes to this server are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). A new public capability raises the minor version, a fix or a
text change the patch version. "Hidden" tools are not registered on the public server.

## [Unreleased]

### Added

- `GET /version`: the server version, the tools it lists now with their capability classes and a SHA-256 of their input
  schema, and which optional tool groups are on.
- `surface.snapshot.json` and a CI check: the public tool surface cannot change without a new version and a heading here.
- This changelog.

### Changed

- Bridge tools (hidden): `bridge_status` with a `quoteId` compares the unpaid order with the quote, the recipient address
  included, and says not to pay an order that differs. With only a `rozoPaymentId` it says first that it cannot check this.
- Bridge tools (hidden): `PRICE_CHANGED`, `QUOTE_EXPIRED` and `QUOTE_CHANGED` say not to pay again if a payment was already
  sent.
- Bridge tools (hidden): an order that comes back under another app is `ORDER_MISMATCH` in both `bridge_create_order` and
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
