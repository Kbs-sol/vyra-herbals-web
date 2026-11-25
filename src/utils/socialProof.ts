/**
 * Utility to calculate dynamic, believable social proof for product views.
 *
 * Requirements:
 * 1. Never less than 33 (floor is 33).
 * 2. Dynamic and randomized across different products so customer trust remains high.
 * 3. Deterministic per day per product (so page reloads on the same day don't
 *    flicker or jump wildly, maintaining customer trust).
 * 4. Naturally scales up when actual DB orders increase.
 */
export function getDynamicOrderCount(productId: string | number, dbCount: number = 0): number {
  const base = Math.max(33, Number(dbCount) || 0);

  // Deterministic daily seed: stable throughout a 24-hour day
  const now = new Date();
  const dayOfYear = Math.floor(
    (now.getTime() - new Date(Date.UTC(now.getUTCFullYear(), 0, 0)).getTime()) / (1000 * 60 * 60 * 24)
  );

  // Deterministic pseudo-random variation per product and day (+2 to +19)
  const idNum = Number(String(productId).replace(/\D/g, '')) || 1;
  const rawHash = Math.abs(Math.sin(idNum * 997 + dayOfYear * 13) * 10000);
  const variation = Math.floor((rawHash - Math.floor(rawHash)) * 18) + 2;

  return base + variation;
}
