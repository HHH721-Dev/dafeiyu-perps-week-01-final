export function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

export function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

export function ema(values: number[], period: number): number | null {
  if (!Number.isInteger(period) || period < 1 || values.length < period) return null;
  const seed = mean(values.slice(0, period));
  const alpha = 2 / (period + 1);
  let current = seed;
  for (let i = period; i < values.length; i += 1) {
    current = alpha * values[i] + (1 - alpha) * current;
  }
  return current;
}

export function stdev(values: number[]): number {
  if (values.length < 2) return 0;
  const avg = mean(values);
  let sumSquares = 0;
  for (const value of values) {
    const diff = value - avg;
    sumSquares += diff * diff;
  }
  return Math.sqrt(sumSquares / (values.length - 1));
}

export function logReturns(closes: number[]): number[] {
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i += 1) {
    const previous = closes[i - 1];
    const current = closes[i];
    if (previous > 0 && current > 0) returns.push(Math.log(current / previous));
  }
  return returns;
}

export function floorToDecimals(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  const scale = 10 ** decimals;
  return Math.floor((value + 1e-12) * scale) / scale;
}

export function fixedFloor(value: number, decimals: number): string {
  const safe = Number.isFinite(value) && value > 0 ? value : 0;
  return floorToDecimals(safe, decimals).toFixed(decimals);
}

export function formatNotional(value: number): string {
  return fixedFloor(value, 2);
}

export function formatQty(value: number, decimals = 6): string {
  return fixedFloor(value, decimals);
}

export function positiveNumber(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function positiveInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
