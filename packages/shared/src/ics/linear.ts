/**
 * Piecewise-linear scale through (x0, y0) and (x1, y1), clipped to 0..100.
 * Works for ascending and descending scales; infinite `x` clips, `NaN` throws.
 */
export function lin(
  x: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  if (Number.isNaN(x)) throw new RangeError("lin: x is NaN");
  if (x0 === x1) throw new RangeError("lin: x0 and x1 must differ");
  const y = y0 + ((x - x0) * (y1 - y0)) / (x1 - x0);
  return Math.min(100, Math.max(0, y));
}
