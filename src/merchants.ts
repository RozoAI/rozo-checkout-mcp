/**
 * Public ROZO Checkout service directory (https://checkout.rozo.ai/services).
 *
 * Mirrors only the public fields of SERVICE_KEYS / SERVICES in
 * RozoAI/rozo-rescue-landing site/assets/js/app.js at commit
 * 822d0d5f067867fe477731faba669f901f3958a6 (origin/main, 2026-11-30), same order.
 * Update steps: README "Updating the merchant directory".
 */

export const DIRECTORY_AS_OF = '2026-11-30';
export const DIRECTORY_URL = 'https://checkout.rozo.ai/services';

export type LinkType = 'coinbase_payment_link' | 'stripe_crypto_payment_link' | 'hosted_crypto_payment_link';

export interface Merchant {
  slug: string;
  name: string;
  site: string;
  blurb: string;
  category: string | null;
  linkType: LinkType;
}

export const MERCHANTS: readonly Merchant[] = [
  { slug: 'openrouter', name: 'OpenRouter', site: 'https://openrouter.ai', blurb: 'AI model gateway: one API for every LLM.', category: 'Model provider', linkType: 'coinbase_payment_link' },
  { slug: 'venice', name: 'Venice AI', site: 'https://venice.ai', blurb: 'Private, uncensored AI: no logins, no tracking.', category: 'Model provider', linkType: 'coinbase_payment_link' },
  { slug: 'fal', name: 'fal.ai', site: 'https://fal.ai', blurb: 'Generative media APIs: image, video, audio and 3D models.', category: 'Model provider', linkType: 'stripe_crypto_payment_link' },
  { slug: 'commandcode', name: 'Command Code', site: 'https://commandcode.ai', blurb: 'Coding agent for open models.', category: 'Model provider', linkType: 'stripe_crypto_payment_link' },
  { slug: 'porkbun', name: 'Porkbun', site: 'https://porkbun.com', blurb: 'Domain registrar: domains, hosting, SSL and email.', category: null, linkType: 'coinbase_payment_link' },
  { slug: 'alchemy', name: 'Alchemy', site: 'https://www.alchemy.com', blurb: 'Web3 developer platform: RPC nodes, APIs and SDKs.', category: null, linkType: 'stripe_crypto_payment_link' },
  { slug: 'quicknode', name: 'QuickNode', site: 'https://www.quicknode.com', blurb: 'Blockchain infrastructure: RPC nodes and APIs.', category: null, linkType: 'coinbase_payment_link' },
  { slug: 'llmgateway', name: 'LLM Gateway', site: 'https://llmgateway.io', blurb: 'Open-source LLM API gateway with prepaid credits for 200+ models.', category: 'Model provider', linkType: 'hosted_crypto_payment_link' },
  { slug: 'asksurf', name: 'AskSurf', site: 'https://asksurf.ai', blurb: 'AI crypto research: real-time market intelligence and signals.', category: 'Model provider', linkType: 'coinbase_payment_link' },
  { slug: 'koinly', name: 'Koinly', site: 'https://koinly.io', blurb: 'Crypto tax and portfolio tracking, done automatically.', category: null, linkType: 'coinbase_payment_link' },
  { slug: 'compassmining', name: 'Compass Mining', site: 'https://compassmining.io', blurb: 'Bitcoin mining hardware: hosting and colocation.', category: null, linkType: 'coinbase_payment_link' },
  { slug: 'interserver', name: 'InterServer', site: 'https://www.interserver.net', blurb: 'US web hosting, VPS and dedicated servers.', category: null, linkType: 'coinbase_payment_link' },
];

function howToPay(m: Merchant) {
  if (m.linkType === 'coinbase_payment_link') {
    return {
      linkType: m.linkType,
      payableWithThisServer: true,
      howToPay: `${m.name} issues a Coinbase payment link (payments.coinbase.com). Pass it to quote_invoice, then create_deposit_order with any coin from supported_coins.`,
    };
  }
  const kind = m.linkType === 'stripe_crypto_payment_link' ? 'a Stripe crypto payment link (crypto.stripe.com/pay)' : 'a hosted crypto payment link';
  return {
    linkType: m.linkType,
    payableWithThisServer: false,
    howToPay: `${m.name} issues ${kind}. This server takes Coinbase payment links only; that link is paid on ${DIRECTORY_URL}.`,
  };
}

export function merchantView(m: Merchant) {
  return { slug: m.slug, name: m.name, site: m.site, blurb: m.blurb, category: m.category, ...howToPay(m) };
}

export function listMerchants(category?: string) {
  const c = category?.trim().toLowerCase();
  const list = MERCHANTS.filter((m) => !c || (m.category ?? 'other').toLowerCase() === c).map(merchantView);
  return { directoryAsOf: DIRECTORY_AS_OF, directoryUrl: DIRECTORY_URL, categories: ['Model provider', 'other'], count: list.length, merchants: list };
}

function host(s: string): string {
  return s.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0] ?? '';
}

export function findMerchant(query: string) {
  const q = query.trim().toLowerCase();
  const h = host(query);
  const m = MERCHANTS.find(
    (x) => x.slug === q || x.name.toLowerCase() === q || host(x.site) === h || host(x.site).split('.')[0] === h,
  );
  if (m) return { found: true, directoryAsOf: DIRECTORY_AS_OF, merchant: merchantView(m) };
  return {
    found: false,
    directoryAsOf: DIRECTORY_AS_OF,
    query: query.slice(0, 100),
    message:
      'Not in the ROZO Checkout directory. This does not mean it is unsupported: any service whose checkout issues a Coinbase payment link (payments.coinbase.com) may still be payable with quote_invoice and create_deposit_order.',
    directoryUrl: DIRECTORY_URL,
  };
}
