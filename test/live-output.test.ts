import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleMcp } from '../src/index';
import { INTENTS_BASE, MPP_BASE } from '../src/api';
import main from './fixtures/live-output.json';

/**
 * payment_status and create_deposit_order. The fixture holds the answers of the source at 6461b5f, before the bridge
 * rules were hardened: bridge work must not change a byte of them for an order that is positively another app's.
 * A deliberate change of these tools needs a new fixture.
 */
const NOW = Date.parse('2026-12-25T00:00:00.000Z');
const FUTURE = '2026-12-25T01:00:00.000Z';
const PAST = '2026-12-24T23:00:00.000Z';
const ID = '11111111-2222-3333-4444-555555555555';
const LINK = 'https://payments.coinbase.com/payment-links/pl_01TEST';
const SOURCE = { chainId: '900', tokenSymbol: 'USDT', receiverAddress: 'So1anaDepositAddr1111111111111111111111111', amount: '5.12', txHash: null };
const HOSTILE = { toString: 1, valueOf: 1 };
const AMOUNTS: unknown[] = [undefined, null, 0, '0', '0.00', '1.5', '', ' ', [0], ['1'], {}, true, -1, '1e3', 'abc', `0.${'0'.repeat(400)}1`, HOSTILE];
const under = (receivedAmount: unknown) => ({ direction: 'underpay', expectedAmount: '5.12', receivedAmount, remainingAmount: '2.12', excessAmount: '0', currency: 'USDT', canTopUp: true });

const CASES: Record<string, any>[] = [
  ...[{ status: 'payment_unpaid', expiresAt: FUTURE }, { status: 'payment_started', expiresAt: FUTURE }, { status: 'payment_expired', expiresAt: PAST }, { status: 'payment_unpaid', expiresAt: FUTURE, earlierPayment: { detected: true, chainId: '56', chainName: 'BNB Chain' } }].flatMap((c) =>
    AMOUNTS.map((amountReceived) => ({ ...c, source: { ...SOURCE, amountReceived } })),
  ),
  ...['payment_unpaid', 'payment_expired', 'payment_bounced'].flatMap((status) => ['3', '', null, [0], HOSTILE].map((v) => ({ status, expiresAt: FUTURE, source: SOURCE, amountMismatch: under(v) }))),
  ...['35501', '', [1], HOSTILE].flatMap((receivedSat) => [undefined, 'underpaid', 'late_review'].map((payinState) => ({ status: 'payment_unpaid', expiresAt: FUTURE, source: { ...SOURCE, btc: { receivedSat, payinState } } }))),
  { status: 'payment_unpaid', source: SOURCE },
  { status: 'payment_unpaid', expiresAt: [FUTURE], source: SOURCE },
  { status: 'payment_expired', expiresAt: PAST, source: SOURCE, paymentHold: { kind: 'late_payin' } },
  { status: 'payment_payout_completed', expiresAt: FUTURE, source: { ...SOURCE, amountReceived: '5.12', txHash: 'tx' } },
  { status: 'payment_refunded', expiresAt: PAST, source: SOURCE },
];
const BRIDGE_ID = 'mcp_b_' + 'a'.repeat(40);
/** Positively another app's order: payment_status must answer as recorded. */
const OTHER: Record<string, unknown>[] = [{ appId: 'merchant_x' }, { appId: 'merchant_x', orderId: null }, { appId: 'merchant_openrouter', orderId: 'pl_01TEST' }, { appId: 'merchant_x', orderId: 'x' + BRIDGE_ID }];
/** No mark of a bridge order and no appId: as recorded, except that a top-up is never offered. */
const UNCLEAR: Record<string, unknown>[] = [{}, { appId: null }, { appId: '' }, { appId: ['rozoAgent'], orderId: [BRIDGE_ID] }, { orderId: 'order-1' }];
/** One or both marks: payment_status follows the bridge rules (bridge.test.ts). */
const MARKED: Record<string, unknown>[] = [
  { appId: 'merchant_x', orderId: BRIDGE_ID }, { appId: null, orderId: BRIDGE_ID }, { appId: '', orderId: BRIDGE_ID }, { appId: ['rozoAgent'], orderId: BRIDGE_ID },
  { appId: 'rozoAgent' }, { appId: 'rozoAgent', orderId: null }, { appId: 'rozoAgent', orderId: '' }, { appId: 'rozoAgent', orderId: 1 }, { appId: 'rozoAgent', orderId: [BRIDGE_ID] }, { appId: 'rozoAgent', orderId: 'scan_1' }, { appId: 'rozoAgent', orderId: 'x' + BRIDGE_ID },
];
const TOOLS: [string, Record<string, unknown>][] = [
  ['payment_status', { rozoPaymentId: ID }],
  ['create_deposit_order', { url: LINK, chainId: '900', tokenSymbol: 'USDT' }],
];

async function answer(tool: string, args: unknown, payment: unknown): Promise<string> {
  const fn = (async (url: string) => {
    const reply = (j: unknown) => new Response(JSON.stringify(j), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url === `${MPP_BASE}/quote-invoice`) {
      return reply({ linkId: 'pl_01TEST', merchant: 'OpenRouter', invoice: { amount: '5.00', fiat: 'USD' }, original: '5', serviceFee: '0.05', callerPays: '5.05', feeBps: 100, coinbasePayment: { status: 'ACTIVE', usageCount: 0, maxUsage: 1, preApprovalExpiry: FUTURE }, quoteReceipt: 'rcpt_abc' });
    }
    if (url === `${MPP_BASE}/create-invoice`) return reply({ rozoPaymentId: ID, reused: true, paymentLink: 'https://x/pay' });
    if (url === `${INTENTS_BASE}/payments/${ID}`) return reply(payment);
    if (url.startsWith(`${MPP_BASE}/invoice-status`)) return reply({ coinbase: { settled: false, status: 'ACTIVE' } });
    throw new Error(`unexpected call ${url}`);
  }) as unknown as typeof fetch;
  const req = new Request('https://mcp.rozo.ai/mcp?src=test', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
  });
  return ((await (await handleMcp(req, fn, {})).json()) as any).result.content[0].text;
}

describe('live tools answer as before on orders of another app', () => {
  beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
  afterEach(() => void vi.useRealTimers());

  for (const [tool, args] of TOOLS) {
    const want = (main as Record<string, { answers: unknown[]; cases: number[] }>)[tool]!;
    const expected = (i: number) => JSON.stringify(want.answers[want.cases[i]!], null, 2);

    it(`${tool}: every case, on an order of another app`, async () => {
      expect(want.cases).toHaveLength(CASES.length);
      for (const origin of OTHER) for (const [i, c] of CASES.entries()) expect([origin, i, await answer(tool, args, { ...c, ...origin })]).toEqual([origin, i, expected(i)]);
    }, 30_000);

    it(`${tool}: every case, on an order that cannot be told or is marked`, async () => {
      let refused = 0;
      for (const origin of tool === 'payment_status' ? UNCLEAR : [...UNCLEAR, ...MARKED]) {
        for (const [i, c] of CASES.entries()) {
          const got = await answer(tool, args, { ...c, ...origin });
          const old = JSON.parse(expected(i));
          if (tool !== 'payment_status' || old.unsettledPayin?.canTopUp !== true) {
            expect([origin, i, got]).toEqual([origin, i, expected(i)]);
            continue;
          }
          refused++;
          const now = JSON.parse(got);
          expect(now.guidance).toMatch(/^The amount received was short: .*Do NOT send more, do NOT pay again/);
          expect({ ...now, guidance: old.guidance }).toEqual({ ...old, unsettledPayin: { ...old.unsettledPayin, canTopUp: false } });
        }
      }
      expect(refused > 0).toBe(tool === 'payment_status');
    }, 30_000);
  }
});
