/** Alpaca accepts whole cents at $1 and above, and up to four decimals below $1. */
const decimals = (price: number): number => (Math.abs(price) >= 1 ? 2 : 4);
const EPS = 1e-9;

/** Rounds to the nearest price the broker accepts. */
export function roundPrice(price: number): number {
  const f = 10 ** decimals(price);
  return Math.round(price * f) / f;
}

/** Rounds down to a price the broker accepts, so a limit never ends up above the price it was capped at. */
export function floorPrice(price: number): number {
  const f = 10 ** decimals(price);
  return Math.floor(price * f + EPS) / f;
}
