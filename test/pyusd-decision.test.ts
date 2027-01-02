import { describe, expect, it } from 'vitest';
import { PYUSD_HIDE_BEFORE_EXPIRY_MS, pyusdDecision, pyusdFailureText, type PyusdAsk } from '../src/pyusd';

/**
 * Every combination of: marks on the Intents order x marks on the router answer x stage x payable x settled x expired x
 * time left x what was asked x how the order ids relate. The expected answer is worked out here from the contract, not from the code:
 *   details  only for PYUSD on the chain asked for, every fact stated by the Intents order, payable and in time
 *   done     only at stage completed;  expired  only at stage expired
 */
const ARB = '0x46850aD61C2B7d64d08c9C754F45254596696984';
const ADDRESS = `0x${'ab'.repeat(20)}`;
const ID = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-2222-3333-4444-555555555555';
/** Ids on the order and on the router answer: all equal, one differs (each side), absent everywhere or on the order. */
const RELATIONS = { equal: [ID, ID], 'order differs': [OTHER, ID], 'router differs': [ID, OTHER], absent: [undefined, undefined], 'order absent': [undefined, ID] } as const;
const NOW = Date.parse('2027-01-02T00:00:00Z');
const STAGES = ['awaiting_payment', 'expired', 'payin_seen', 'confirming', 'sweeping', 'paying_invoice', 'completed', 'needs_review', 'unheard_of', undefined] as const;
const ORDER_MARKS = ['none', 'blank', 'symbol', 'contract', 'block', 'full'] as const;
const ROUTER_MARKS = ['unread', 'none', 'symbol', 'contract', 'block', 'nested', 'raw', 'possible'] as const;
const PAYABLE = [true, false, undefined] as const;
const LEFT = { plenty: 3_600_000, short: PYUSD_HIDE_BEFORE_EXPIRY_MS - 1, over: -1, missing: null } as const;
const ask = (chainId: string, token: string): PyusdAsk => ({ chainId, token, callerPays: '5.05', linkExpiryMs: NOW + 7_200_000, floorMs: 0 });
const ASKS: Array<PyusdAsk | null> = [null, ask('42161', 'PYUSD'), ask('1', 'PYUSD'), ask('42161', 'USDC'), ask('728126428', 'USDT')];

describe('pyusdDecision, every combination', () => {
  it.each(ORDER_MARKS.flatMap((o) => ROUTER_MARKS.map((r) => [o, r] as const)))('order marks: %s, router marks: %s', (orderMark, routerMark) => {
    let details = 0;
    for (const stage of STAGES) for (const payable of PAYABLE) for (const settled of [false, true]) for (const expired of [false, true]) for (const [time, left] of Object.entries(LEFT)) for (const a of ASKS) for (const [relation, [orderId, routerId]] of Object.entries(RELATIONS)) {
      const block = { stage, expectedRaw: '5050000', payable };
      const has = (...m: string[]) => m.includes(orderMark);
      const payment = {
        id: orderId,
        status: expired ? 'payment_expired' : 'payment_unpaid',
        expiresAt: left === null ? undefined : new Date(NOW + left).toISOString(),
        source: { chainId: '42161', receiverAddress: ADDRESS, amount: '5.050000', tokenSymbol: has('symbol', 'full') ? 'PYUSD' : has('blank') ? '' : 'USDC', tokenAddress: has('contract', 'full') ? ARB : '' },
        ...(has('block', 'full') ? { pyusd: block } : {}),
      };
      const router = routerMark === 'unread' ? null : {
        rozo_payment_id: routerId,
        coinbase: { settled },
        ...({ none: {}, symbol: { source: { tokenSymbol: 'pyusd' } }, contract: { existingOrder: { source: { tokenAddress: ARB } } }, block: { pyusd: block }, nested: { rozoPayment: { id: routerId, pyusd: block } }, raw: { raw: { id: routerId, pyusd: block } }, possible: { pyusdPossible: true } })[routerMark],
      };
      const d = pyusdDecision(payment, router, a, NOW, ID);
      const why = JSON.stringify({ relation, orderMark, routerMark, stage, payable, settled, expired, time, ask: a && `${a.token}@${a.chainId}` });

      const marked = !has('none', 'blank') || !['unread', 'none'].includes(routerMark);
      const mayBe = marked || (has('blank') && a?.token === 'PYUSD');
      if (!mayBe) {
        if (d !== null) expect.fail(`not a PYUSD order: ${why}`);
        continue;
      }
      if (!d) expect.fail(`not held to the rule: ${why}`);
      const conflict = orderId === OTHER || (router !== null && routerId === OTHER);
      if (conflict && (d.named.payment || d.named.router || d.rozoPaymentId !== null || d.amount !== null)) expect.fail(`facts of another order: ${why}`);
      if (!conflict && (d.named.payment !== (orderId === ID) || d.named.router !== (router !== null && routerId === ID))) expect.fail(`named: ${why}`);
      // A stage counts only from an object that states the id of this order.
      const stated = !conflict && ((has('block', 'full') && orderId === ID) || (['block', 'nested', 'raw'].includes(routerMark) && routerId === ID)) ? stage : undefined;
      const wasSettled = settled && router !== null;
      const ok = !conflict && orderId === ID && has('full') && a?.token === 'PYUSD' && a.chainId === '42161' && stage === 'awaiting_payment' && payable === true && !wasSettled && !expired && time === 'plenty';
      if ((d.deposit !== null) !== ok) expect.fail(`details ${ok ? 'missing' : 'shown'}: ${why}`);
      if (ok) {
        details++;
        if (JSON.stringify(d.deposit) !== JSON.stringify({ address: ADDRESS, amount: '5.050000', amountBaseUnits: '5050000', deadlineMs: NOW + LEFT.plenty })) expect.fail(why);
        continue;
      }
      if (JSON.stringify(d).includes(ADDRESS)) expect.fail(`address: ${why}`);
      if ((a !== null) !== (d.code !== null) || d.message === '') expect.fail(`no answer: ${why}`);
      const done = d.state === 'completed' || /\bDone\b|is complete\b/.test(d.message);
      if (done !== (stated === 'completed')) expect.fail(`done=${done}: ${why}`);
      if ((d.state === 'expired' || /\bexpired\b/i.test(d.message)) && stated !== 'expired') expect.fail(`expired: ${why}`);
      if ((stated === undefined || stated === 'unheard_of') && !(d.message.includes('We are checking') && d.message.includes('do NOT pay again'))) expect.fail(`not neutral: ${d.message} ${why}`);
      if (/new (payment )?link|another coin|pay that coin/i.test(d.message)) expect.fail(`names another way to pay: ${why}`);
      if (!/not pay|do not send/i.test(d.message) && !(a === null && stated === 'expired') && !(stated === 'awaiting_payment' && d.message.startsWith('Awaiting deposit'))) expect.fail(`no warning: ${d.message} ${why}`);
      if (d.message.startsWith('Awaiting deposit') && !(a === null && payable === true && time === 'plenty' && !expired && !wasSettled)) expect.fail(`invites a payment: ${why}`);
    }
    expect(details).toBe(orderMark === 'full' ? (routerMark === 'unread' ? 4 : 1) : 0);
  });
  it('two answers with different stages: the one further along counts, an unknown one is not overruled, details need both to wait', () => {
    const order = (stage: unknown) => ({ id: ID, status: 'payment_unpaid', expiresAt: new Date(NOW + LEFT.plenty).toISOString(), source: { chainId: '42161', receiverAddress: ADDRESS, amount: '5.05', tokenSymbol: 'PYUSD', tokenAddress: ARB }, pyusd: { stage, expectedRaw: '5050000', payable: true } });
    const known = STAGES.slice(0, 8);
    for (const a of STAGES) for (const b of STAGES) {
      const both = [a, b].filter((s) => s !== undefined);
      const want = both.includes('unheard_of') || !both.length ? null : known[Math.max(...both.map((s) => known.indexOf(s as (typeof known)[number])))];
      for (const router of [{ rozo_payment_id: ID, pyusd: { stage: b } }, { rozoPayment: { id: ID, pyusd: { stage: b } } }]) {
        expect([a, b, pyusdDecision(order(a), router, null, NOW, ID)!.stage]).toEqual([a, b, want]);
        const shown = pyusdDecision(order(a), router, ask('42161', 'PYUSD'), NOW, ID)!.deposit !== null;
        expect([a, b, shown]).toEqual([a, b, a === 'awaiting_payment' && (b === a || b === undefined)]);
      }
    }
  });
  it('the time left is that of the earliest end stated anywhere; one that cannot be read is over', () => {
    const at = (ms: number | null) => (ms === null ? 'x' : new Date(NOW + ms).toISOString());
    const ends = [LEFT.plenty, LEFT.short, LEFT.over, null, undefined];
    const end = (v: number | null | undefined) => (v === undefined ? {} : { expiresAt: at(v) });
    for (const order of ends) for (const top of ends) for (const nested of ends) for (const raw of ends) {
      const payment = { id: ID, status: 'payment_unpaid', ...end(order), source: { chainId: '42161', receiverAddress: ADDRESS, amount: '5.05', tokenSymbol: 'PYUSD', tokenAddress: ARB }, pyusd: { stage: 'awaiting_payment', expectedRaw: '5050000', payable: true } };
      const router = { rozoPaymentId: ID, ...end(top), rozoPayment: { id: ID, ...end(nested) }, raw: { id: ID, ...end(raw) } };
      const shown = pyusdDecision(payment, router, ask('42161', 'PYUSD'), NOW, ID)!.deposit !== null;
      expect([order, top, nested, raw, shown]).toEqual([order, top, nested, raw, order === LEFT.plenty && [top, nested, raw].every((v) => v === undefined || v === LEFT.plenty)]);
    }
  });
});

describe('pyusdFailureText, every combination', () => {
  const CODES = ['PYUSD_CHAIN_CLOSED', 'PYUSD_SWITCH_REFUSED', 'PYUSD_NEW', 'ORDER_ALREADY_ACTIVE', 'PAYMENT_DETECTED', 'SERVICE_UNAVAILABLE', 'NEW', 'toString', ''];
  const UP = 'text of another system';
  const MARK = { none: {}, symbol: { existingOrder: { source: { tokenSymbol: 'PYUSD' } } }, block: { pyusd: { stage: 'completed' } }, possible: { pyusdPossible: true }, 'possible, other coin': { pyusdPossible: true, existingOrder: { source: { tokenSymbol: 'USDC' } } }, 'other coin': { existingOrder: { source: { tokenSymbol: 'USDC' } } } };
  const IDS: Array<[object, string | null]> = [[{}, null], [{ rozoPaymentId: ID }, ID], [{ rozoPaymentId: 7 }, null], [{ rozoPaymentId: ID, raw: { id: ID.toUpperCase() } }, ID], [{ rozoPaymentId: ID, raw: { id: OTHER } }, null]];
  it('null unless asked or marked; else our code, our text, one id and nothing more', () => {
    for (const asked of [true, false]) for (const code of CODES) for (const status of [null, 200, 400, 409, 500, 503]) for (const [mark, m] of Object.entries(MARK)) for (const [i, id] of IDS) for (const reason of [undefined, 'previous_order_funded', UP]) {
      const r = pyusdFailureText(asked, { code, httpStatus: status, body: { code, message: UP, error: UP, status: UP, reason, ...i, ...m } });
      const why = JSON.stringify({ asked, code, status, mark, i, reason });
      const marked = ['symbol', 'block', 'possible'].includes(mark);
      if (!asked && !marked) {
        if (r !== null) expect.fail(`not a PYUSD matter: ${why}`);
        continue;
      }
      if (!r) expect.fail(`no answer: ${why}`);
      if (Object.keys(r).join() !== 'code,message,rozoPaymentId' || r.rozoPaymentId !== id) expect.fail(`${JSON.stringify(r)} ${why}`);
      if (r.code !== (['PYUSD_NEW', 'NEW', 'toString', ''].includes(code) ? 'PYUSD_ORDER_FAILED' : code) || r.message.includes(UP) || /complete|Done|expired/.test(r.message)) expect.fail(`${JSON.stringify(r)} ${why}`);
      if (marked && (!/NOT pay/.test(r.message) || /new (payment )?link|another coin|Nothing was created/i.test(r.message))) expect.fail(`not neutral: ${r.message} ${why}`);
    }
  });
});
