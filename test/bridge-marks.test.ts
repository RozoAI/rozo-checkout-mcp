import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INPUTS, NOW, paymentStatus } from './fixtures/payment-status-inputs';
import recorded from './fixtures/payment-status-main.json';

/**
 * payment_status against the answers of main at 0293802, before one bridge mark was enough. Orders of another app must
 * keep every byte; an order that is, or may be, a bridge order must never be asked for more money.
 */
const main = recorded as Record<string, Record<string, any>>;
const BRIDGE_ID = 'mcp_b_' + 'a'.repeat(40);
const OTHER = [{ appId: 'merchant_openrouter', orderId: 'pl_01TEST' }, { appId: 'merchant_openrouter' }, { appId: 'merchant_x', orderId: 'x_mcp_b_1' }];
const ONE_MARK = [{ appId: 'rozoAgent' }, { appId: ' rozoAgent ' }, { appId: 'rozoAgent', orderId: 'scan_1' }, { orderId: BRIDGE_ID }, { appId: '', orderId: BRIDGE_ID }, { appId: 'merchant_openrouter', orderId: BRIDGE_ID }];
const BOTH = { appId: 'rozoAgent', orderId: BRIDGE_ID };
const UNCLEAR = [{}, { appId: null }, { appId: '' }, { appId: ' \t' }, { appId: 1 }, { appId: ['rozoAgent'] }, { orderId: 'order-1' }];
const NO_TOP_UP = (received: string) => `The amount received was short: ${received} of 5.12 USDT. Do NOT send more, do NOT pay again and do not create a new order. Contact hi@rozo.ai with the rozoPaymentId.`;
const FUNDS_DETECTED = 'Funds detected. Do NOT pay again; poll again in about 10 seconds.';
/** The only texts of main that ask for money, by their start. */
const asks = (text: string) => text.startsWith('Awaiting deposit.') || text.includes('sending exactly the missing amount');

describe('payment_status and the marks of a bridge order', () => {
  beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
  afterEach(() => void vi.useRealTimers());

  it('an order of another app: the recorded answer of main, byte for byte', async () => {
    expect(Object.keys(main)).toEqual(INPUTS.map(([name]) => name));
    for (const origin of OTHER) for (const [name, order, router] of INPUTS) {
      expect([name, JSON.stringify(await paymentStatus({ ...order, ...origin }, router))]).toEqual([name, JSON.stringify(main[name])]);
    }
  });

  it('one mark: the answer of main when the router saw the invoice paid, else the answer for both marks', async () => {
    for (const origin of ONE_MARK) for (const [name, order, router] of INPUTS) {
      const what = [origin, name];
      const got = await paymentStatus({ ...order, ...origin }, router);
      const want = main[name]!;
      expect([what, asks(got.guidance), got.unsettledPayin?.canTopUp ?? false]).toEqual([what, false, false]);
      if (router?.coinbase?.settled) {
        expect([what, got]).toEqual([what, want.unsettledPayin ? { ...want, unsettledPayin: { ...want.unsettledPayin, canTopUp: false } } : want]);
      } else if (router?.payin?.confirmed) {
        expect([what, got.moneyDetected, got.guidance]).toEqual([what, true, order.amountMismatch ? NO_TOP_UP('3') : FUNDS_DETECTED]);
      } else {
        const both = await paymentStatus({ ...order, ...BOTH }, router);
        expect([what, got]).toEqual([what, { ...both, coinbaseSettled: want.coinbaseSettled, coinbaseStatus: want.coinbaseStatus, routerState: want.routerState }]);
      }
    }
  });

  it('both marks: the bridge rules, without a router read', async () => {
    for (const [name, order, router] of INPUTS) {
      const got = await paymentStatus({ ...order, ...BOTH }, router);
      expect([name, got.coinbaseSettled, asks(got.guidance), 'unsettledPayin' in got]).toEqual([name, null, false, false]);
      expect(got.state).toEqual(expect.any(String));
    }
  });

  it('no mark and no usable appId: the answer of main, but never a top-up', async () => {
    for (const origin of UNCLEAR) for (const [name, order, router] of INPUTS) {
      const what = [origin, name];
      const want = main[name]!;
      const got = await paymentStatus({ ...order, ...origin }, router);
      if (want.unsettledPayin?.kind !== 'underpaid') {
        expect([what, got]).toEqual([what, want]);
        continue;
      }
      const guidance = want.guidance.startsWith('Underpaid:') ? NO_TOP_UP(want.unsettledPayin.received) : want.guidance;
      expect([what, got]).toEqual([what, { ...want, guidance, unsettledPayin: { ...want.unsettledPayin, canTopUp: false } }]);
      expect(asks(got.guidance)).toBe(false);
    }
  });
});
