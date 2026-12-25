import type { BridgeChain } from './bridge';

export interface BridgeRoute {
  from: BridgeChain;
  /** Token contract the user pays with, as in BRIDGE_CHAINS. */
  fromToken: string;
  to: BridgeChain;
  /** Token contract the recipient gets, as in BRIDGE_CHAINS. */
  toToken: string;
}

const STELLAR_USDC = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

/**
 * The routes that are open when the Worker variable BRIDGE_ROUTES is not set. Anything that is not open is refused in
 * bridge_quote and bridge_create_order. One line per direction.
 */
export const BRIDGE_ROUTES: readonly BridgeRoute[] = [
  // Verified with real money 2026-12-25.
  { from: 'base', fromToken: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', to: 'stellar', toToken: STELLAR_USDC },
  // Verified with real money 2026-12-25.
  { from: 'stellar', fromToken: STELLAR_USDC, to: 'base', toToken: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' },
];

/** USDC to and from Stellar on the other chains. */
const MORE_CHAINS: readonly [BridgeChain, string][] = [
  ['ethereum', '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'],
  ['arbitrum', '0xaf88d065e77c8cc2239327c5edb3a432268e5831'],
  ['polygon', '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359'],
  ['solana', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'],
  ['bnb', '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d'],
];

/**
 * Closed unless BRIDGE_ROUTES names them. Each one needs a real payment that arrived before it is named in
 * wrangler.toml.
 */
export const MORE_BRIDGE_ROUTES: readonly BridgeRoute[] = MORE_CHAINS.flatMap(([chain, usdc]) => [
  { from: chain, fromToken: usdc, to: 'stellar' as const, toToken: STELLAR_USDC },
  { from: 'stellar' as const, fromToken: STELLAR_USDC, to: chain, toToken: usdc },
]);

/** The name of a route in the variable, such as "base-stellar". Every route is USDC to USDC. */
export const routeName = (r: BridgeRoute): string => `${r.from}-${r.to}`;

/**
 * The open routes for a value of BRIDGE_ROUTES: the whole list of open routes, as comma separated names. Not set or
 * blank: the two of the table above. Otherwise exactly the known routes it names, in the order of the tables; an
 * unknown name opens nothing and is ignored. It does not bring back the default, which could open a route that the
 * list left out on purpose. A list without any known name opens no route.
 */
export function openRoutes(value: unknown): readonly BridgeRoute[] {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return BRIDGE_ROUTES;
  const named = new Set(typeof value === 'string' ? value.split(',').map((n) => n.trim().toLowerCase()) : []);
  return [...BRIDGE_ROUTES, ...MORE_BRIDGE_ROUTES].filter((r) => named.has(routeName(r)));
}
