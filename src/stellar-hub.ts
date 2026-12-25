/**
 * Lowercase hex SHA-256 of the one Stellar address that gift orders with `stellarWallet: true` are paid to. It is shared
 * by all orders; the memo tells them apart. Only the digest is kept here: this repository is public.
 * An instruction with any other address is not shown, so a new address needs a release of this server first.
 */
export const STELLAR_HUB_SHA256 = '8efa8777a9143e92d87c8a5f2b0df14fe0f0dc4cf3e6b77e08ab1534338409f5';
