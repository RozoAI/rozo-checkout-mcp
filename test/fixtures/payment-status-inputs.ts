import { handleMcp } from '../../src/index';
import { INTENTS_BASE, MPP_BASE } from '../../src/api';

/** Orders and router answers for payment_status, with every input that a review of the bridge rules has raised. */
export const NOW = Date.parse('2026-12-25T00:00:00.000Z');
const FUTURE = '2026-12-25T01:00:00.000Z';
const PAST = '2026-12-24T23:00:00.000Z';
const ID = '11111111-2222-3333-4444-555555555555';

type Json = Record<string, any>;
const SHORT = { direction: 'underpay', expectedAmount: '5.12', receivedAmount: '3', remainingAmount: '2.12', excessAmount: '0', currency: 'USDT', canTopUp: true };
const order = (over: Json = {}): Json => ({ status: 'payment_unpaid', expiresAt: FUTURE, ...over, source: { chainId: '900', tokenSymbol: 'USDT', amount: '5.12', ...over.source } });
const short = (over: Json = {}): Json => order({ amountMismatch: SHORT, ...over });
const ACTIVE = { settled: false, status: 'ACTIVE' };
const open = (over: Json = {}): Json => ({ payin: { confirmed: false }, coinbase: ACTIVE, ...over });
/** The router's own copy of the order. */
const copy = (over: Json = {}): Json => open({ rozoPayment: { status: 'payment_unpaid', source: { amount: '5.12' }, ...over } });
const SETTLED = { payin: { confirmed: true }, coinbase: { settled: true, status: 'COMPLETED' } };
const PAID = open({ payin: { confirmed: true }, routerState: { status: 'pending' } });
const PAYOUT = { destination: { txHash: 'tx', confirmedAt: PAST } };
const SEEN = { earlierPayment: { detected: true, chainId: '56', chainName: 'BNB Chain' } };

/** [name, order without appId and orderId, router answer; null when the router is down]. */
export const INPUTS: [string, Json, Json | null][] = [
  ['open', order(), open()],
  ['short', short(), open()],
  ['short, top-up not allowed', short({ amountMismatch: { ...SHORT, canTopUp: false } }), open()],
  ['short, received unknown', short({ amountMismatch: { ...SHORT, receivedAmount: null } }), open()],
  ['short, router down', short(), null],
  ['short, past its time', short({ expiresAt: PAST }), open()],
  ['short, expired', short({ status: 'payment_expired', expiresAt: PAST }), open()],
  ['short, bounced', short({ status: 'payment_bounced' }), open()],
  ['short, refunded', short({ status: 'payment_refunded' }), open()],
  ['short, seen elsewhere', short(SEEN), open()],
  ['short, held', short({ paymentHold: { kind: 'mixed_tokens' } }), open()],
  ['short, settled', short(), SETTLED],
  ['short, settled without a pay-in', short(), { coinbase: SETTLED.coinbase }],
  ['short, router saw the payment', short(), PAID],
  ['short, the copy repeats it', short(), copy({ amountMismatch: SHORT })],
  ['short, the copy leaves it out', short(), copy()],
  ['short, the copy has no status', short(), copy({ status: undefined })],
  ['short, the copy writes it differently', short(), copy({ amountMismatch: { ...SHORT, receivedAmount: '3.00' } })],
  ['short, the copy has the full amount', short(), copy({ amountMismatch: SHORT, source: { amount: '5.12', amountReceived: '5.12' } })],
  ['short, invoice closed', short(), open({ coinbase: { settled: false, status: 'DEACTIVATED' } })],
  ['open, router down', order(), null],
  ['open, settled', order({ source: { amountReceived: '0' } }), { coinbase: SETTLED.coinbase }],
  ['open, session authorized', order(), { coinbase: { settled: true, status: 'PAYMENT_SESSION_STATUS_AUTHORIZED' } }],
  ['open, router saw the payment', order(), PAID],
  ['open, payout in the copy', order(), copy(PAYOUT)],
  ['open, payout on the order', order(PAYOUT), copy()],
  ['past its time', order({ expiresAt: PAST }), open()],
  ['past its price lock', order({ quoteExpiresAt: PAST }), open()],
  ['no expiry', order({ expiresAt: undefined }), open()],
  ['expired', order({ status: 'payment_expired', expiresAt: PAST }), open()],
  ['expired, router saw the payment', order({ status: 'payment_expired', expiresAt: PAST }), PAID],
  ['received', order({ source: { amountReceived: '5.12', txHash: 'tx' } }), open()],
  ['received unreadable', order({ source: { amountReceived: 'abc' } }), open()],
  ['btc received', order({ source: { btc: { receivedSat: '35501' } } }), open()],
  ['seen elsewhere', order(SEEN), open()],
  ['late', order({ status: 'payment_expired', paymentHold: { kind: 'late_payin' } }), open()],
  ['over', order({ amountMismatch: { ...SHORT, direction: 'overpay', receivedAmount: '6', excessAmount: '0.88', canTopUp: false } }), open()],
  ...['payment_started', 'payment_payin_completed', 'payment_payout_review', 'payment_payout_completed', 'payment_bounced', 'payment_refunded', 'payment_failed', undefined].map(
    (status): [string, Json, Json] => [`status ${status}`, order({ status }), open()],
  ),
];

export async function paymentStatus(payment: Json, router: Json | null): Promise<Json> {
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const upstream = async (url: string) => {
    if (url === `${INTENTS_BASE}/payments/${ID}`) return reply(payment);
    if (url.startsWith(`${MPP_BASE}/invoice-status`)) return router ? reply(router) : reply({ error: 'down' }, 503);
    throw new Error(`unexpected call ${url}`);
  };
  const req = new Request('https://mcp.rozo.ai/mcp?src=test', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'payment_status', arguments: { rozoPaymentId: ID } } }),
  });
  return JSON.parse(((await (await handleMcp(req, upstream as unknown as typeof fetch, {})).json()) as any).result.content[0].text);
}
