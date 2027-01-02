/**
 * Sources this server accepts for create_deposit_order.
 *
 * Stablecoins mirror MPP Router STABLE_SOURCES; native coins mirror its
 * NATIVE_SOURCE_DEFS (ETH@1, ETH@8453, ETH@42161, BNB@56, POL@137, SOL@900,
 * and the Beta NEAR 1Click coins LTC@9001, DOGE@9003, BCH@9004), which
 * production payment-api lists in GET /payments/supported. Lightning is
 * carried locally because it lives outside the server's own SUPPORTED_SOURCE
 * payload. Web-only coins (ZEC on checkout.rozo.ai/zec, on-chain BTC on
 * checkout.rozo.ai/btc-onchain) are deliberately not listed here; see WEB_ONLY_ROUTES.
 *
 * `native` names the chain's native coin. A native order is exact-out like
 * Lightning: the order's source.amount is the exact coin amount, and its price
 * is locked only until quoteExpiresAt. It is offered for an invoice only when
 * that invoice's quote-invoice supportedSources lists it.
 *
 * `decimals` is the on-chain precision per token, used to express the deposit
 * amount in base units (wei, lamports, stroops, ...).
 */
/** The three NEAR 1Click Beta coins (LTC, DOGE, BCH). */
export const NEAR_PILOT_ROWS: Readonly<Record<'LTC' | 'DOGE' | 'BCH', SourceRow>> = {
  LTC: { chainId: '9001', chain: 'Litecoin', tokens: ['LTC'], native: 'LTC', decimals: { LTC: 8 }, beta: true, openRouterOnly: true, refundAddressRequired: true, etaSeconds: 900 },
  DOGE: { chainId: '9003', chain: 'Dogecoin', tokens: ['DOGE'], native: 'DOGE', decimals: { DOGE: 8 }, beta: true, openRouterOnly: true, refundAddressRequired: true, etaSeconds: 600 },
  BCH: { chainId: '9004', chain: 'Bitcoin Cash', tokens: ['BCH'], native: 'BCH', decimals: { BCH: 8 }, beta: true, openRouterOnly: true, refundAddressRequired: true, etaSeconds: 3600 },
};

/**
 * Per-order cap (callerPays, service fee included) for LTC, DOGE and BCH: MPP Router NEAR_PILOT_MAX_USD and
 * the rozo-intents-api cap for chains 9001 / 9003 / 9004 (founder 2026-12-13). Fallback only; the live
 * quote-invoice nativeMaxUsd wins.
 */
export const NEAR_PILOT_MAX_USD = 500;

export interface SourceRow {
  chainId: string;
  chain: string;
  tokens: readonly string[];
  native?: string;
  decimals?: Readonly<Record<string, number>>;
  /** Public Beta label. Carried by LTC, DOGE and BCH (founder 2026-12-13); TRON left Beta on 2026-12-04. */
  beta?: boolean;
  /** Pays OpenRouter invoices only (MPP Router refuses it for any other merchant). */
  openRouterOnly?: boolean;
  /** create_deposit_order needs refundAddress, an address of the payer on this coin's own chain. */
  refundAddressRequired?: boolean;
  /** Typical arrival after the payment is sent, in seconds (display estimate, MPP Router sourceMeta eta_seconds). */
  etaSeconds?: number;
  /** Set when the order goes through a dedicated route instead of create-invoice. */
  route?: 'tron_ton_alpha';
  /** tron_ton_alpha only: the router's network key. */
  network?: 'tron' | 'ton';
  /** Only in a quote_invoice answer, for a token the quote opened (pyusd.ts): its contract on this chain. */
  tokenContracts?: Record<string, string>;
  /** tron_ton_alpha only: the published fee wording; the exact fee comes with the order. */
  fee?: string;
}

export const SUPPORTED_SOURCES: readonly SourceRow[] = [
  { chainId: '1', chain: 'Ethereum', tokens: ['USDC', 'USDT', 'ETH'], native: 'ETH', decimals: { USDC: 6, USDT: 6, ETH: 18 } },
  { chainId: '56', chain: 'BNB Chain', tokens: ['USDC', 'USDT', 'BNB'], native: 'BNB', decimals: { USDC: 18, USDT: 18, BNB: 18 } },
  { chainId: '137', chain: 'Polygon', tokens: ['USDC', 'USDT', 'POL'], native: 'POL', decimals: { USDC: 6, USDT: 6, POL: 18 } },
  { chainId: '42161', chain: 'Arbitrum', tokens: ['USDC', 'USDT', 'ETH'], native: 'ETH', decimals: { USDC: 6, USDT: 6, ETH: 18 } },
  { chainId: '900', chain: 'Solana', tokens: ['USDC', 'USDT', 'SOL'], native: 'SOL', decimals: { USDC: 6, USDT: 6, SOL: 9 } },
  { chainId: '8453', chain: 'Base', tokens: ['USDC', 'ETH'], native: 'ETH', decimals: { USDC: 6, ETH: 18 } },
  { chainId: '1500', chain: 'Stellar', tokens: ['USDC'], decimals: { USDC: 7 } },
  { chainId: 'lightning', chain: 'Bitcoin Lightning', tokens: ['BTC'] },
  // LTC, DOGE and BCH (public Beta, founder 2026-12-13, OpenRouter invoices only). Internal chain ids from
  // rozo-intents-api shared/native-create-protocol.ts. The payer sends the coin to a single-use NEAR 1Click
  // deposit address; 1Click swaps it to Base USDC and refunds any failed or unused coin to the payer's
  // refundAddress (mandatory). Rozo holds no wallet for these coins. Cap NEAR_PILOT_MAX_USD.
  ...(['LTC', 'DOGE', 'BCH'] as const).map((sym) => NEAR_PILOT_ROWS[sym]),
];

/**
 * TRON and TON, served by the MPP Router tron-ton-alpha routes (the backend of
 * checkout.rozo.ai/tron and /ton), not by create-invoice. Chain ids match the
 * router's ALPHA_OPTIONS. Fixed exact amount per order, one shared deadline,
 * no price lock beyond it. Fee wording mirrors checkout.rozo.ai ("TRON
 * charges 1% with a $0.30 minimum; TON charges 1% only"). Neither carries a
 * Beta label: TRON USDT and TRX left Beta on 2026-12-04 (founder decision).
 */
export const ALPHA_SOURCES: readonly SourceRow[] = [
  { chainId: '728126428', chain: 'TRON', tokens: ['USDT', 'TRX'], decimals: { USDT: 6, TRX: 6 }, beta: false, route: 'tron_ton_alpha', network: 'tron', fee: '1% with a $0.30 minimum' },
  { chainId: '1600', chain: 'TON', tokens: ['USDT'], decimals: { USDT: 6 }, beta: false, route: 'tron_ton_alpha', network: 'ton', fee: '1%' },
];

/** Every source create_deposit_order accepts: the standard table plus TRON and TON. */
export const ALL_SOURCES: readonly SourceRow[] = [...SUPPORTED_SOURCES, ...ALPHA_SOURCES];

/**
 * Coins checkout.rozo.ai serves on its own pages, or ROZO chat takes, that this server cannot
 * create orders for. Send a payer holding one of these to the page.
 */
export const WEB_ONLY_ROUTES: readonly { name: string; chain: string; tokens: readonly string[]; url: string; beta?: boolean }[] = [
  { name: 'ZEC on Zcash', chain: 'Zcash', tokens: ['ZEC'], url: 'https://checkout.rozo.ai/zec', beta: false },
  { name: 'USDC on Arc', chain: 'Arc', tokens: ['USDC'], url: 'https://checkout.rozo.ai/arc' },
  // Celo (Beta, founder 2026-11-23): USDT and USDC, each its own order; credits
  // arrive about 25 to 30 minutes after payment (the router waits for Celo
  // finality). Web only: create-invoice opens Celo only with ?beta=celo,
  // which this server does not send.
  { name: 'USDT or USDC on Celo (credits in about 25 to 30 minutes)', chain: 'Celo', tokens: ['USDT', 'USDC'], url: 'https://checkout.rozo.ai/celo', beta: true },
  // On-chain Bitcoin (chain 9000, Beta). Not Lightning. Web only until the
  // merchant API docs for it are published; then it moves to SUPPORTED_SOURCES
  // with CHAIN_IDS, NATIVE_MIN_USD_FALLBACK and its own cap (ainative
  // docs/design/20261118-btc-onchain-beta-plan.zh.md section 6).
  { name: 'BTC on Bitcoin (on-chain, not Lightning)', chain: 'Bitcoin', tokens: ['BTC'], url: 'https://checkout.rozo.ai/btc-onchain', beta: true },
  // Gram (TON, Toncoin), the TON network's own coin: public Beta on /ton since
  // rozo-rescue-landing #478 (2026-11-23), offered there while the router
  // capability lists it. Web only: this server's TON route creates USDT orders
  // only (ALPHA_TOKENS.ton). The name avoids the literal "TON (Beta)" because
  // USDT on TON carries no Beta label.
  { name: "Gram (TON, Toncoin), the TON network's own coin", chain: 'TON', tokens: ['TON'], url: 'https://checkout.rozo.ai/ton', beta: true },
  // Native XLM (Beta, public 2026-12-16): ROZO chat only, for OpenRouter bills and gift cards.
  // Shared address plus a required text memo; this server does not create XLM orders.
  { name: 'XLM on Stellar, in ROZO chat only (text memo required, up to $500 per order, daily limit)', chain: 'Stellar', tokens: ['XLM'], url: 'https://rozo.ai/chat', beta: true },
];

/** The tron-ton-alpha row for chainId, if any. */
export function alphaRow(chainId: string): SourceRow | undefined {
  return ALPHA_SOURCES.find((s) => s.chainId === chainId);
}

/** Single-order customer cap in USD (callerPays, service fee included; amount <= cap is allowed) for native
 * coins. ONE place to change it in this repo (README "How to change the order cap"). It is only the fallback:
 * create_deposit_order and quote_invoice prefer the live per-coin cap MPP Router returns in quote-invoice
 * `nativeMaxUsd` (liveNativeMaxUsd). Keep it equal to the intents app_config
 * NATIVE_MAX_ORDER_USD_merchant_openrouter, MPP Router ORDER_CAP_USD and checkout.rozo.ai caps.js.
 * History: $3,500 from 2026-11-24 after the funder tier upgrade (founder "3500"), $1,200 earlier the same day
 * (founder "maybe update to 1200 first"), $12,750 from 2026-11-18 (promise 10,000 credits), $3,500 from
 * 2026-10-23, $3,200 from 2026-10-20, $2,000 before. */
export const ORDER_CAP_USD = 3500;
export const NATIVE_MAX_USD = ORDER_CAP_USD;

/** One OpenRouter credit is about $1.05 on the invoice; our fee is 1% and the native quote adds a 1% buffer. */
const USD_PER_CREDIT = 1.05;
const FEE_AND_BUFFER = 1.01 * 1.01;

/** Credits we promise for a cap: the largest clean number (floor to 100, to 10 below $1,000) whose invoice, with
 * the fee and the quote buffer, stays strictly under the cap. 1200 -> 1100. Same formula as checkout caps.js. */
export function creditsForCap(capUsd: number): number {
  const step = capUsd >= 1000 ? 100 : 10;
  let credits = Math.floor(capUsd / FEE_AND_BUFFER / USD_PER_CREDIT / step) * step;
  while (credits > 0 && credits * USD_PER_CREDIT * FEE_AND_BUFFER >= capUsd) credits -= step;
  return Math.max(credits, 0);
}

/** Credits promised to payers at the fallback cap. */
export const NATIVE_MAX_CREDITS = creditsForCap(ORDER_CAP_USD);

/** Invoice USD of the credits promised for a cap (1200 -> 1155). */
export function capInvoiceUsd(capUsd: number): number {
  return Math.round(creditsForCap(capUsd) * USD_PER_CREDIT);
}

/** "<credits> credits" and "$<invoice>" for a cap. */
export function capCreditsText(capUsd: number): string {
  return `${creditsForCap(capUsd).toLocaleString('en-US')} credits`;
}
export function capInvoiceText(capUsd: number): string {
  return `$${capInvoiceUsd(capUsd).toLocaleString('en-US')}`;
}

/** POL's own backend cap ($3,500: a larger POL order exceeds the 100,000 coin NEAR conversion limit). */
export const POL_MAX_USD = 3500;

/** Fallback customer cap for the native coin tokenSymbol: the lower of the coin cap and the app cap, as the
 * backend does (nativeOrderUsdBounds). */
export function nativeMaxUsdFor(tokenSymbol: string): number {
  const sym = tokenSymbol.toUpperCase();
  if (sym === 'POL') return Math.min(POL_MAX_USD, NATIVE_MAX_USD);
  if (sym === 'LTC' || sym === 'DOGE' || sym === 'BCH') return Math.min(NEAR_PILOT_MAX_USD, NATIVE_MAX_USD);
  return NATIVE_MAX_USD;
}

/** True when an order for tokenSymbol on chainId must carry the payer's refund address (LTC, DOGE, BCH). */
export function refundAddressRequired(chainId: string, tokenSymbol: string): boolean {
  const r = row(chainId);
  return Boolean(r?.refundAddressRequired && r.tokens.includes(tokenSymbol.toUpperCase()));
}

/** The live cap for one coin from a quote-invoice answer (`nativeMaxUsd: { chainId: { SYMBOL: usd } }`), or
 * null when absent or invalid. */
export function liveNativeMaxUsd(quote: any, chainId: string, tokenSymbol: string): number | null {
  const v = Number(quote?.nativeMaxUsd?.[chainId]?.[tokenSymbol.toUpperCase()]);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** Cap to enforce for one coin: live from the quote when present, else the fallback constant. A LTC, DOGE or
 * BCH cap never exceeds NEAR_PILOT_MAX_USD, whatever the quote says. */
export function effectiveNativeMaxUsd(quote: any, chainId: string, tokenSymbol: string): number {
  const fallback = nativeMaxUsdFor(tokenSymbol);
  const live = liveNativeMaxUsd(quote, chainId, tokenSymbol);
  if (live === null) return fallback;
  return refundAddressRequired(chainId, tokenSymbol) ? Math.min(live, fallback) : live;
}

/**
 * Built-in per-chain USD minimum for a native order, mirrored from MPP Router
 * NATIVE_MIN_USD. Used only when a quote carries no nativeMinUsd; the backend
 * stays the final gate.
 */
export const NATIVE_MIN_USD_FALLBACK: Readonly<Record<string, number>> = {
  '1': 1,
  '8453': 0.1,
  '42161': 0.1,
  '56': 0.1,
  '137': 0.1,
  '900': 1,
};

export const CHAIN_IDS = ALL_SOURCES.map((s) => s.chainId) as unknown as [string, ...string[]];

function row(chainId: string): SourceRow | undefined {
  return ALL_SOURCES.find((s) => s.chainId === chainId);
}

export function isSupportedSource(chainId: string, tokenSymbol: string): boolean {
  const r = row(chainId);
  return Boolean(r && r.tokens.includes(tokenSymbol.toUpperCase()));
}

/** True when tokenSymbol is the native coin of chainId (ETH on 1/8453/42161, BNB, POL, SOL). */
export function isNativeSource(chainId: string, tokenSymbol: string): boolean {
  const r = row(chainId);
  return Boolean(r?.native && r.native === tokenSymbol.toUpperCase());
}

export function tokenDecimals(chainId: string, tokenSymbol: string): number | null {
  return row(chainId)?.decimals?.[tokenSymbol.toUpperCase()] ?? null;
}

export function chainName(chainId: unknown): string | null {
  return row(String(chainId))?.chain ?? null;
}

/**
 * Convert a positive decimal string to base units. Returns null when the value
 * is not a plain decimal or carries more fractional digits than the token has
 * (a wallet could not send that amount exactly).
 */
export function toBaseUnits(amount: string, decimals: number): string | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(amount.trim());
  if (!m) return null;
  const frac = (m[2] ?? '').replace(/0+$/, '');
  if (frac.length > decimals) return null;
  const digits = (m[1] + frac.padEnd(decimals, '0')).replace(/^0+/, '');
  return digits || '0';
}

/**
 * The sources a specific invoice can be paid with: every stablecoin and
 * Lightning from the static table, plus each native coin only when the
 * invoice's quote-invoice `supportedSources` ({ chainId: string[] }) lists it.
 * A quote without that object offers no native coin.
 */
export function offeredSources(quoteSupported: unknown): SourceRow[] {
  const listed = (chainId: string, symbol: string): boolean => {
    if (!quoteSupported || typeof quoteSupported !== 'object') return false;
    const tokens = (quoteSupported as Record<string, unknown>)[chainId];
    return Array.isArray(tokens) && tokens.some((t) => typeof t === 'string' && t.toUpperCase() === symbol);
  };
  // A row left with no token (LTC, DOGE, BCH: native only) is dropped.
  return SUPPORTED_SOURCES.map((r) => {
    const tokens = r.tokens.filter((t) => t !== r.native || listed(r.chainId, t));
    const out: SourceRow = { ...r, tokens };
    if (r.native && !tokens.includes(r.native)) delete out.native;
    return out;
  }).filter((r) => r.tokens.length > 0);
}
