import { PAY_PAGE } from './bridge';
import { isRozoPaymentId } from './ids';

/** PYUSD is not offered here yet: it is not listed, not created, and its orders are followed on the order page. */
export const isPyusdSymbol = (x: unknown): boolean => typeof x === 'string' && x.toUpperCase() === 'PYUSD';

export const PYUSD_NOT_HERE = 'PYUSD is not available through this tool yet. Pay on the order page of the link, or choose another listed coin.';

/** `id` as the order states it: the page is named only for a valid order id. */
export const pyusdStatusText = (id: unknown): string =>
  `This is a PYUSD order. Check its status on the checkout page${isRozoPaymentId(id) ? `: ${PAY_PAGE}${id}` : ''}. Do not pay again from here.`;

/** A table of the quote without its own PYUSD entries (key "PYUSD@1" or "PYUSD", or array item); no other entry is looked into. */
export const withoutPyusd = (table: object): object =>
  Array.isArray(table)
    ? table.filter((t) => ![t, t?.tokenSymbol, t?.symbol].some(isPyusdSymbol))
    : Object.fromEntries(Object.entries(table).filter(([k]) => !isPyusdSymbol(k.split('@')[0])));
