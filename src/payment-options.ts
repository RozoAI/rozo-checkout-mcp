/**
 * payment_options: the ways to pay a service with crypto, led by a direct answer to
 * "can I pay with the coin I hold?". ROZO routes come from the supported list in
 * src/coins.ts (display order, the payer's coin first); a service's own direct methods
 * appear only when a first-party public page documents them (OpenRouter today).
 * Fees are facts in fields. Nothing is ranked or sorted by cost. No network call here;
 * the service entry comes from the merchant directory (src/merchants.ts).
 */
import { ALL_SOURCES, NATIVE_MIN_USD_FALLBACK, WEB_ONLY_ROUTES, nativeMaxUsdFor } from './coins';
import { DIRECTORY_URL, type Merchant } from './merchants';

/** Date the third-party figures below were last checked on the vendor's own pages. */
export const THIRD_PARTY_AS_OF = '2026-11-30';

/** OpenRouter's published credit purchase fees (https://openrouter.ai/docs/faq, checked THIRD_PARTY_AS_OF):
 * "OpenRouter charges a 5.5% ($0.80 minimum) fee when you purchase credits." and
 * "Crypto payments are charged a fee of 5%." */
export const OPENROUTER_FAQ_URL = 'https://openrouter.ai/docs/faq';
export const OPENROUTER_CARD_FEE_PCT = 5.5;
export const OPENROUTER_CARD_FEE_MIN_USD = 0.8;
export const OPENROUTER_CRYPTO_FEE_PCT = 5;

/** ROZO's published fee: 1% on top of the Coinbase invoice, rounded up to the cent
 * (checkout.rozo.ai llms-checkout.txt and docs). TRON Beta 1% with a $0.30 minimum; TON 1%. */
export const ROZO_FEE_PCT = 1;
export const ROZO_TRON_FEE_MIN_USD = 0.3;
export const ROZO_FEE_SOURCE = 'https://checkout.rozo.ai/llms-checkout.txt';

export const ROZO_SENTENCE =
  'Paying through ROZO needs no Coinbase account and accepts the coins and chains listed in the ROZO options.';

export interface PaymentOption {
  provider: 'ROZO' | string;
  method: string;
  chain: string | null;
  coin: string | null;
  matchesYourCoin?: boolean;
  payerNeeds: string;
  fee: { percent: number; minimumUsd: number | null; description: string };
  estimatedTotalUsd?: number;
  estimateExcludes?: string[];
  minimumAmountUsd: number | 'unknown';
  maximumAmountUsd: number | 'unknown';
  availability?: string;
  url?: string;
  sourceUrl: string;
  asOf: string;
}

export interface PaymentOptionsInput {
  merchant: Merchant;
  coin?: string;
  chain?: string;
  amountUsd?: number;
}

const cents = (x: number): number => Math.round((x + Number.EPSILON) * 100) / 100;
const ceilCents = (x: number): number => Math.ceil(Math.round(x * 1e6) / 1e4) / 100;
const key = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Extra spellings a payer may use for a chain. */
const CHAIN_ALIASES: Readonly<Record<string, readonly string[]>> = {
  Ethereum: ['eth', 'erc20', 'mainnet'],
  'BNB Chain': ['bnb', 'bsc', 'bep20', 'binancesmartchain'],
  Polygon: ['matic', 'pos'],
  Arbitrum: ['arb', 'arbitrumone'],
  Solana: ['sol', 'spl'],
  Base: [],
  Stellar: ['xlm'],
  'Bitcoin Lightning': ['lightning', 'ln', 'lightningnetwork'],
  TRON: ['trx', 'trc20'],
  TON: ['toncoin', 'gram'],
  Bitcoin: ['btc', 'onchain', 'bitcoinonchain'],
  Zcash: ['zec'],
  Arc: [],
  Celo: [],
};

function chainMatches(want: string, chain: string, chainId?: string): boolean {
  const w = key(want);
  return w === key(chain) || w === chainId || (CHAIN_ALIASES[chain] ?? []).includes(w);
}

function rozoOptions(m: Merchant, amountUsd: number | undefined): PaymentOption[] {
  const openrouter = m.slug === 'openrouter';
  // For OpenRouter amount_usd means credits; its crypto checkout issues a Coinbase invoice that
  // already carries the 5% crypto fee. For any other service amount_usd is the invoice amount.
  const invoice = amountUsd === undefined ? undefined : openrouter ? cents(amountUsd * (1 + OPENROUTER_CRYPTO_FEE_PCT / 100)) : amountUsd;
  const out: PaymentOption[] = [];
  for (const s of ALL_SOURCES) {
    for (const coin of s.tokens) {
      const native = s.native === coin || (s.network === 'tron' && coin === 'TRX');
      const lightning = s.chainId === 'lightning';
      const minFee = s.network === 'tron' ? ROZO_TRON_FEE_MIN_USD : null;
      const opt: PaymentOption = {
        provider: 'ROZO',
        method: `ROZO Checkout, ${coin} on ${s.chain}${s.beta ? ' (Beta)' : ''}`,
        chain: s.chain,
        coin,
        payerNeeds: `No Coinbase account. ${lightning ? 'A Bitcoin Lightning wallet' : `A wallet holding ${coin} on ${s.chain}`}.`,
        fee: {
          percent: ROZO_FEE_PCT,
          minimumUsd: minFee,
          description:
            `${ROZO_FEE_PCT}% ROZO service fee on the Coinbase invoice` +
            (minFee ? ` ($${minFee.toFixed(2)} minimum)` : '') +
            (openrouter ? `; the OpenRouter invoice itself includes OpenRouter's ${OPENROUTER_CRYPTO_FEE_PCT}% crypto fee` : ''),
        },
        minimumAmountUsd: (s.native === coin ? NATIVE_MIN_USD_FALLBACK[s.chainId] : undefined) ?? 'unknown',
        maximumAmountUsd: s.native === coin ? nativeMaxUsdFor(coin) : 'unknown',
        ...(s.native === coin ? { availability: 'Offered for an invoice when quote_invoice lists it for that invoice.' } : {}),
        sourceUrl: ROZO_FEE_SOURCE,
        asOf: THIRD_PARTY_AS_OF,
      };
      if (invoice !== undefined) {
        opt.estimatedTotalUsd = cents(invoice + Math.max(ceilCents((invoice * ROZO_FEE_PCT) / 100), minFee ?? 0));
        opt.estimateExcludes = ['blockchain network fee paid by the sender', 'bridge and network fees added to the order amount (exact figure in create_deposit_order)'];
        if (native || lightning) opt.estimateExcludes.push('FX spread on the coin price, built into the exact coin amount of the order');
      }
      out.push(opt);
    }
  }
  // Web-only pages on checkout.rozo.ai serve OpenRouter top-ups only.
  if (openrouter) {
    for (const w of WEB_ONLY_ROUTES) {
      for (const coin of w.tokens) {
        out.push({
          provider: 'ROZO',
          method: `ROZO Checkout web page, ${coin} on ${w.chain}${w.beta ? ' (Beta)' : ''}`,
          chain: w.chain,
          coin,
          payerNeeds: `No Coinbase account. A wallet holding ${coin} on ${w.chain}; paid on the web page, not through this server.`,
          fee: { percent: ROZO_FEE_PCT, minimumUsd: null, description: `${ROZO_FEE_PCT}% ROZO service fee as published on the page` },
          minimumAmountUsd: 'unknown',
          maximumAmountUsd: 'unknown',
          url: w.url,
          sourceUrl: w.url,
          asOf: THIRD_PARTY_AS_OF,
        });
      }
    }
  }
  return out;
}

/** OpenRouter's own methods, only as documented on its FAQ; anything not stated there is "unknown". */
function openrouterDirect(amountUsd: number | undefined): PaymentOption[] {
  const card: PaymentOption = {
    provider: 'OpenRouter',
    method: 'OpenRouter direct, card',
    chain: null,
    coin: null,
    payerNeeds: 'A credit or debit card.',
    fee: { percent: OPENROUTER_CARD_FEE_PCT, minimumUsd: OPENROUTER_CARD_FEE_MIN_USD, description: `${OPENROUTER_CARD_FEE_PCT}% with a $${OPENROUTER_CARD_FEE_MIN_USD.toFixed(2)} minimum fee` },
    minimumAmountUsd: 'unknown',
    maximumAmountUsd: 'unknown',
    sourceUrl: OPENROUTER_FAQ_URL,
    asOf: THIRD_PARTY_AS_OF,
  };
  const crypto: PaymentOption = {
    provider: 'OpenRouter',
    method: 'OpenRouter direct, crypto',
    chain: 'unknown',
    coin: 'unknown',
    payerNeeds: 'unknown (the OpenRouter FAQ states the crypto fee but not which coins, chains or accounts its crypto checkout takes).',
    fee: { percent: OPENROUTER_CRYPTO_FEE_PCT, minimumUsd: null, description: `${OPENROUTER_CRYPTO_FEE_PCT}%` },
    minimumAmountUsd: 'unknown',
    maximumAmountUsd: 'unknown',
    sourceUrl: OPENROUTER_FAQ_URL,
    asOf: THIRD_PARTY_AS_OF,
  };
  if (amountUsd !== undefined) {
    card.estimatedTotalUsd = cents(amountUsd + Math.max(cents((amountUsd * OPENROUTER_CARD_FEE_PCT) / 100), OPENROUTER_CARD_FEE_MIN_USD));
    card.estimateExcludes = ['any tax your country adds', 'card issuer fees'];
    crypto.estimatedTotalUsd = cents(amountUsd + cents((amountUsd * OPENROUTER_CRYPTO_FEE_PCT) / 100));
    crypto.estimateExcludes = ['blockchain network fee paid by the sender'];
  }
  return [card, crypto];
}

export function paymentOptions({ merchant: m, coin, chain, amountUsd }: PaymentOptionsInput) {
  const asked = Boolean(coin || chain);
  const service = { slug: m.slug, name: m.name, site: m.site, rails: m.rails };
  const amountMeaning =
    amountUsd === undefined
      ? undefined
      : m.slug === 'openrouter'
        ? 'amountUsd is the USD value of OpenRouter credits wanted; estimatedTotalUsd is what the payer pays before the listed exclusions.'
        : `amountUsd is the ${m.name} invoice amount in USD; estimatedTotalUsd is what the payer pays before the listed exclusions.`;

  if (!m.rails.includes('coinbase')) {
    const kind = m.rails.includes('stripe') ? 'a Stripe crypto payment link (crypto.stripe.com/pay)' : 'a crypto payment link';
    return {
      service,
      ...(asked ? { canPayWithYourCoin: 'unknown' as const } : {}),
      howToPay: `${m.name} issues ${kind}. This server takes Coinbase payment links only; that link is paid on ${DIRECTORY_URL}, where the accepted coins are shown.`,
      ...(amountUsd !== undefined ? { amountUsd } : {}),
      options: [] as PaymentOption[],
      notes: `Coins for this service are listed on the web checkout, not by this server. More: https://docs.rozo.ai`,
    };
  }

  const all = rozoOptions(m, amountUsd);
  for (const o of all) {
    if (asked) o.matchesYourCoin = (!coin || key(coin) === key(o.coin ?? '')) && (!chain || chainMatches(chain, o.chain ?? '', ALL_SOURCES.find((s) => s.chain === o.chain)?.chainId));
  }
  const matches = all.filter((o) => o.matchesYourCoin);
  const rozo = asked ? [...matches, ...all.filter((o) => !o.matchesYourCoin)] : all;
  const direct = m.slug === 'openrouter' ? openrouterDirect(amountUsd) : [];
  const allWebOrNative = matches.length > 0 && matches.every((o) => o.availability || o.url);

  return {
    service,
    ...(asked
      ? {
          yourCoin: { coin: coin ?? null, chain: chain ?? null },
          canPayWithYourCoin: matches.length === 0 ? false : true,
          yourRoutes: matches.map((o) => o.method),
          ...(allWebOrNative ? { yourRoutesNote: 'Each matching route is either a web page (url) or a native coin offered per invoice (availability).' } : {}),
        }
      : {}),
    howToPay: `${m.name} issues a Coinbase payment link (payments.coinbase.com). Pass it to quote_invoice, then create_deposit_order with the chosen coin.`,
    ...(amountUsd !== undefined ? { amountUsd, amountMeaning } : {}),
    options: [...rozo, ...direct],
    notes:
      `${ROZO_SENTENCE} Options are listed in display order, your coin first; they are not ranked. ` +
      `Third-party facts were checked on ${THIRD_PARTY_AS_OF} on each option's sourceUrl and can change without notice; "unknown" means no first-party public figure was found. ` +
      'For the exact ROZO amount for a real invoice, use quote_invoice with the payment link. More: https://docs.rozo.ai',
  };
}
