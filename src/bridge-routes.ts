import type { BridgeChain } from './bridge';

export interface BridgeRoute {
  from: BridgeChain;
  /** Token contract the user pays with, as in BRIDGE_CHAINS. */
  fromToken: string;
  to: BridgeChain;
  /** Token contract the recipient gets, as in BRIDGE_CHAINS. */
  toToken: string;
}

/**
 * The routes the bridge tools quote and order. Anything else is refused in bridge_quote and bridge_create_order. Each
 * route needs a real payment that arrived before EXPOSE_BRIDGE_TOOLS is turned on. One line per direction: delete a
 * line to close that route.
 */
export const BRIDGE_ROUTES: readonly BridgeRoute[] = [
  // Verified on 2026-12-25.
  { from: 'base', fromToken: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', to: 'stellar', toToken: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN' },
  // Verification in progress; delete the next line if it fails.
  { from: 'stellar', fromToken: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN', to: 'base', toToken: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' },
];
