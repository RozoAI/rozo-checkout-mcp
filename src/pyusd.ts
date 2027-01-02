import { PAY_PAGE } from './bridge';

/** PYUSD is not offered here yet: it is not listed, not created, and its orders are followed on the order page. */
export const isPyusdSymbol = (x: unknown): boolean => typeof x === 'string' && x.toUpperCase() === 'PYUSD';

export const PYUSD_NOT_HERE = 'PYUSD is not available through this tool yet. Pay on the order page of the link, or choose another listed coin.';

export const pyusdStatusText = (id: string | null): string =>
  `This order is paid with PYUSD on the checkout page; check its status there${id ? `: ${PAY_PAGE}${id}.` : '.'} Do not pay again from here.`;

/** A per-coin table of the quote (keys "PYUSD@1" or "PYUSD", or symbols in an array) without PYUSD; the rest as sent. */
export const withoutPyusd = (table: object): object =>
  JSON.parse(JSON.stringify(table, (k, v) => (isPyusdSymbol(k.split('@')[0]) ? undefined : Array.isArray(v) ? v.filter((t) => !isPyusdSymbol(t)) : v)));
