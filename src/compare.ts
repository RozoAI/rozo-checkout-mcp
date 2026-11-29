/**
 * compare_payment_methods: a neutral, static comparison of the ways to buy
 * OpenRouter credits for a given amount. Every number is either a public
 * third-party figure with its source page and check date, or ROZO's own
 * published fee schedule. Nothing here calls the network.
 */
import { ALL_SOURCES, NATIVE_MIN_USD_FALLBACK, nativeMaxUsdFor } from './coins';

/** Date the third-party figures below were last checked on the vendor's own pages. */
export const THIRD_PARTY_AS_OF = '2026-11-30';

/** OpenRouter's published credit purchase fees (https://openrouter.ai/docs/faq, checked THIRD_PARTY_AS_OF):
 * "OpenRouter charges a 5.5% ($0.80 minimum) fee when you purchase credits." and
 * "Crypto payments are charged a fee of 5%." */
export const OPENROUTER_FAQ_URL = 'https://openrouter.ai/docs/faq';
export const OPENROUTER_CARD_FEE_PCT = 5.5;
export const OPENROUTER_CARD_FEE_MIN_USD = 0.8;
export const OPENROUTER_CRYPTO_FEE_PCT = 5;

/** ROZO's published fee: 1% on top of the merchant invoice, rounded up to the cent
 * (checkout.rozo.ai llms-checkout.txt and docs). TRON Beta 1% with a $0.30 minimum; TON 1%. */
export const ROZO_FEE_PCT = 1;
export const ROZO_TRON_FEE_MIN_USD = 0.3;
export const ROZO_FEE_SOURCE = 'https://checkout.rozo.ai/llms-checkout.txt';

export interface CompareRow {
  method: string;
  provider: 'OpenRouter' | 'ROZO';
  chain: string | null;
  token: string | null;
  fee: { percent: number; minimumUsd: number | null; description: string };
  estimatedTotalUsd: number;
  estimateExcludes: string[];
  minimumAmountUsd: number | 'unknown';
  maximumAmountUsd: number | null;
  typicalArrival: string;
  payerNeeds: string;
  sourceUrl: string;
  asOf: string;
}

const cents = (x: number): number => Math.round((x + Number.EPSILON) * 100) / 100;
const ceilCents = (x: number): number => Math.ceil(Math.round(x * 1e6) / 1e4) / 100;

function rozoRows(credits: number): CompareRow[] {
  // OpenRouter's crypto checkout issues a Coinbase invoice that already carries its 5% crypto fee;
  // ROZO settles that invoice and adds its own fee on the invoice amount.
  const invoice = cents(credits * (1 + OPENROUTER_CRYPTO_FEE_PCT / 100));
  const rows: CompareRow[] = [];
  for (const s of ALL_SOURCES) {
    for (const token of s.tokens) {
      const native = s.native === token || s.network === 'tron' && token === 'TRX';
      const lightning = s.chainId === 'lightning';
      const tron = s.network === 'tron';
      const minFee = tron ? ROZO_TRON_FEE_MIN_USD : null;
      const fee = Math.max(ceilCents(invoice * ROZO_FEE_PCT / 100), minFee ?? 0);
      const excludes = ['blockchain network fee paid by the sender', 'bridge and network fees added to the order amount (exact figure in create_deposit_order)'];
      if (native || lightning) excludes.push('FX spread on the coin price, built into the exact coin amount of the order');
      const nativeMin = s.native === token ? NATIVE_MIN_USD_FALLBACK[s.chainId] : undefined;
      rows.push({
        method: `ROZO Checkout, ${token} on ${s.chain}${s.beta ? ' (Beta)' : ''}`,
        provider: 'ROZO',
        chain: s.chain,
        token,
        fee: {
          percent: ROZO_FEE_PCT,
          minimumUsd: minFee,
          description:
            `${ROZO_FEE_PCT}% ROZO service fee on the OpenRouter crypto invoice` +
            (minFee ? ` ($${minFee.toFixed(2)} minimum)` : '') +
            `; the invoice itself includes OpenRouter's ${OPENROUTER_CRYPTO_FEE_PCT}% crypto fee`,
        },
        estimatedTotalUsd: cents(invoice + fee),
        estimateExcludes: excludes,
        minimumAmountUsd: nativeMin ?? 'unknown',
        maximumAmountUsd: s.native === token ? nativeMaxUsdFor(token) : null,
        typicalArrival: 'unknown',
        payerNeeds: lightning ? 'A Bitcoin Lightning wallet' : `A wallet holding ${token} on ${s.chain}`,
        sourceUrl: ROZO_FEE_SOURCE,
        asOf: THIRD_PARTY_AS_OF,
      });
    }
  }
  return rows;
}

export function comparePaymentMethods(credits: number) {
  const card = Math.max(cents(credits * OPENROUTER_CARD_FEE_PCT / 100), OPENROUTER_CARD_FEE_MIN_USD);
  const crypto = cents(credits * OPENROUTER_CRYPTO_FEE_PCT / 100);
  const rows: CompareRow[] = [
    {
      method: 'OpenRouter direct, card',
      provider: 'OpenRouter',
      chain: null,
      token: null,
      fee: { percent: OPENROUTER_CARD_FEE_PCT, minimumUsd: OPENROUTER_CARD_FEE_MIN_USD, description: `${OPENROUTER_CARD_FEE_PCT}% with a $${OPENROUTER_CARD_FEE_MIN_USD.toFixed(2)} minimum fee` },
      estimatedTotalUsd: cents(credits + card),
      estimateExcludes: ['any tax your country adds', 'card issuer fees'],
      minimumAmountUsd: 'unknown',
      maximumAmountUsd: null,
      typicalArrival: 'unknown (the OpenRouter FAQ says card credits can be delayed up to one hour)',
      payerNeeds: 'A credit or debit card',
      sourceUrl: OPENROUTER_FAQ_URL,
      asOf: THIRD_PARTY_AS_OF,
    },
    {
      method: 'OpenRouter direct, crypto (USDC)',
      provider: 'OpenRouter',
      chain: null,
      token: 'USDC',
      fee: { percent: OPENROUTER_CRYPTO_FEE_PCT, minimumUsd: null, description: `${OPENROUTER_CRYPTO_FEE_PCT}%` },
      estimatedTotalUsd: cents(credits + crypto),
      estimateExcludes: ['blockchain network fee paid by the sender'],
      minimumAmountUsd: 'unknown',
      maximumAmountUsd: null,
      typicalArrival: 'unknown',
      payerNeeds: 'A wallet holding USDC on a network the OpenRouter crypto checkout accepts',
      sourceUrl: OPENROUTER_FAQ_URL,
      asOf: THIRD_PARTY_AS_OF,
    },
    ...rozoRows(credits),
  ];
  const sorted = rows.map((r, i) => ({ r, i })).sort((a, b) => a.r.estimatedTotalUsd - b.r.estimatedTotalUsd || a.i - b.i).map((x) => x.r);
  return {
    service: 'openrouter',
    creditsUsd: credits,
    amountMeaning: 'creditsUsd is the USD value of OpenRouter credits wanted; estimatedTotalUsd is what the payer pays for them before the listed exclusions.',
    rows: sorted,
    notes:
      `Third-party fees were checked on ${THIRD_PARTY_AS_OF} on the source pages listed per row and can change without notice. ` +
      '"unknown" means no first-party public figure was found. minimumAmountUsd and maximumAmountUsd on ROZO rows are USD paid (invoice plus service fee), not credits. Estimates exclude the items in estimateExcludes. ' +
      'Paying through ROZO needs no Coinbase account and accepts the coins and chains listed in the ROZO rows. ' +
      'For the exact ROZO amount for a real invoice, use quote_invoice with the payment link. More: https://docs.rozo.ai',
  };
}
