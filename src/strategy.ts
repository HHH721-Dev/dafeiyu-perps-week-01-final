import { RACE_END_MS } from './config.ts';
import type { StrategySettings } from './config.ts';
import { clamp, ema, logReturns, stdev } from './math.ts';
import type { BotState, Candle, RiskState, SymbolSignal } from './types.ts';

export interface RiskDecision {
  halted: boolean;
  breached: boolean;
  drawdown: number;
  dailyLoss: number;
}

export interface CatchUpDecision {
  active: boolean;
  due: boolean;
  intervalMs: number;
  fillsNeeded: number;
}

export function computeTrendScore(
  candles: Candle[],
  settings: StrategySettings,
): number {
  const closes = candles.map((candle) => candle.close);
  if (closes.length < settings.trendSlow + 2) return 0;
  const fast = ema(closes, settings.trendFast);
  const slow = ema(closes, settings.trendSlow);
  if (fast === null || slow === null || slow <= 0) return 0;
  const ratio = fast / slow - 1;
  if (Math.abs(ratio) < settings.trendDeadband) return 0;
  return clamp(ratio / settings.trendThreshold, -1, 1);
}

export function computeVolatilityAnnual(candles: Candle[]): number {
  const closes = candles.slice(-61).map((candle) => candle.close);
  const returns = logReturns(closes);
  if (returns.length < 5) return 0.45;
  const volatility = stdev(returns) * Math.sqrt(365 * 6);
  if (!Number.isFinite(volatility) || volatility <= 0) return 0.45;
  return clamp(volatility, 0.15, 2.5);
}

export function computeAtrPct(candles: Candle[], period = 14): number {
  if (candles.length < 2) return 0.025;
  const slice = candles.slice(-(period + 1));
  let totalRange = 0;
  let count = 0;
  let previousClose = slice[0].close;
  for (let i = 1; i < slice.length; i += 1) {
    const candle = slice[i];
    const trueRange = Math.max(
      candle.high - candle.low,
      Math.abs(candle.high - previousClose),
      Math.abs(candle.low - previousClose),
    );
    totalRange += trueRange;
    count += 1;
    previousClose = candle.close;
  }
  const lastClose = slice[slice.length - 1].close;
  if (!(lastClose > 0) || count === 0) return 0.025;
  return totalRange / count / lastClose;
}

export function computeStopLossPct(candles: Candle[], settings: StrategySettings): number {
  const atrPct = computeAtrPct(candles, 14);
  return clamp(
    Math.max(settings.stopLossMinPct, atrPct * settings.stopLossAtrMult),
    settings.stopLossMinPct,
    settings.stopLossMaxPct,
  );
}

export function applyFundingFilter(
  trend: number,
  fundingAnnual: number,
  settings: StrategySettings,
): { score: number; blocked: boolean } {
  if (trend === 0) return { score: 0, blocked: false };
  const adverseFunding = trend > 0 ? fundingAnnual : -fundingAnnual;
  const limit = trend > 0 ? settings.fundingLongLimitAnnual : settings.fundingShortLimitAnnual;
  if (adverseFunding <= limit) return { score: trend, blocked: false };
  const span = Math.max(1e-6, settings.fundingSevereAnnual - limit);
  const remaining = clamp(1 - (adverseFunding - limit) / span, 0, 1);
  if (remaining <= 0) return { score: 0, blocked: true };
  return { score: trend * (0.35 + 0.65 * remaining), blocked: false };
}

export function computeSymbolSignal(args: {
  symbol: string;
  price: number;
  candles: Candle[];
  fundingAnnual: number;
  settings: StrategySettings;
  symbolCount: number;
}): SymbolSignal {
  const { symbol, price, candles, fundingAnnual, settings, symbolCount } = args;
  const trend = computeTrendScore(candles, settings);
  const volAnnual = computeVolatilityAnnual(candles);
  const filtered = applyFundingFilter(trend, fundingAnnual, settings);
  const stopPct = computeStopLossPct(candles, settings);
  const volBudget = settings.targetVolAnnual / Math.sqrt(Math.max(1, symbolCount));
  const volScaledFraction = clamp(
    volBudget / Math.max(volAnnual, 0.12),
    0.02,
    settings.maxPositionFraction,
  );
  return {
    symbol,
    price,
    trend,
    volAnnual,
    stopPct,
    fundingAnnual,
    fundingBlocked: filtered.blocked,
    targetFraction: filtered.score * volScaledFraction,
  };
}

export function capGrossExposure(signals: SymbolSignal[], settings: StrategySettings): SymbolSignal[] {
  const gross = signals.reduce((sum, signal) => sum + Math.abs(signal.targetFraction), 0);
  if (gross <= settings.maxGrossFraction || gross <= 0) return signals;
  const scale = settings.maxGrossFraction / gross;
  for (const signal of signals) {
    signal.targetFraction = clamp(
      signal.targetFraction * scale,
      -settings.maxPositionFraction,
      settings.maxPositionFraction,
    );
  }
  return signals;
}

export function buildSignals(args: {
  candlesBySymbol: Map<string, Candle[]>;
  priceBySymbol: Map<string, number>;
  fundingBySymbol: Map<string, number>;
  settings: StrategySettings;
}): SymbolSignal[] {
  const { candlesBySymbol, priceBySymbol, fundingBySymbol, settings } = args;
  const signals: SymbolSignal[] = [];
  const symbolCount = settings.symbols.length;
  for (const symbol of settings.symbols) {
    const price = priceBySymbol.get(symbol);
    const candles = candlesBySymbol.get(symbol);
    if (!price || !candles || candles.length === 0) continue;
    signals.push(
      computeSymbolSignal({
        symbol,
        price,
        candles,
        fundingAnnual: fundingBySymbol.get(symbol) ?? 0,
        settings,
        symbolCount,
      }),
    );
  }
  return capGrossExposure(signals, settings);
}

export function isStopTriggered(
  qty: number,
  entryPrice: number | null,
  price: number,
  stopPct: number,
): boolean {
  if (!(Math.abs(qty) > 0) || entryPrice === null || !(entryPrice > 0) || !(price > 0)) {
    return false;
  }
  if (qty > 0) return price <= entryPrice * (1 - stopPct);
  return price >= entryPrice * (1 + stopPct);
}

export function applyRiskGuards(
  state: BotState,
  equity: number,
  nowMs: number,
  settings: StrategySettings,
): RiskDecision {
  const dayKey = new Date(nowMs).toISOString().slice(0, 10);
  let highWaterEquity = state.highWaterEquity > 0 ? state.highWaterEquity : equity;
  if (equity > highWaterEquity) highWaterEquity = equity;

  let dayStartEquity =
    state.dayStartEquity > 0 && state.dayKey === dayKey ? state.dayStartEquity : equity;
  if (!(dayStartEquity > 0)) dayStartEquity = equity;

  const drawdown =
    highWaterEquity > 0 ? Math.max(0, (highWaterEquity - equity) / highWaterEquity) : 0;
  const dailyLoss = dayStartEquity > 0 ? Math.max(0, (dayStartEquity - equity) / dayStartEquity) : 0;
  const breached = drawdown >= settings.maxDrawdown || dailyLoss >= settings.dailyLossLimit;

  let haltUntil = state.haltUntil;
  if (breached && nowMs >= haltUntil) {
    haltUntil = nowMs + settings.drawdownCooldownMs;
  }
  const halted = nowMs < haltUntil;

  state.highWaterEquity = highWaterEquity;
  state.dayKey = dayKey;
  state.dayStartEquity = dayStartEquity;
  state.haltUntil = haltUntil;

  return { halted, breached, drawdown, dailyLoss };
}

export function catchUpIntervalMs(
  nowMs: number,
  windowFills: number,
  settings: StrategySettings,
  raceEndMs = RACE_END_MS,
): number {
  const needed = settings.catchUpTargetFills - windowFills;
  if (needed <= 0 || nowMs >= raceEndMs) return Number.POSITIVE_INFINITY;
  const remainingMs = Math.max(0, raceEndMs - nowMs);
  const targetInterval = remainingMs / Math.max(1, needed * 1.5);
  return clamp(targetInterval, settings.catchUpMinIntervalMs, settings.catchUpMaxIntervalMs);
}

export function catchUpStatus(
  nowMs: number,
  windowFills: number,
  lastCatchUpAt: number,
  settings: StrategySettings,
  raceEndMs = RACE_END_MS,
): CatchUpDecision {
  const windowStartMs = raceEndMs - settings.catchUpHours * 60 * 60 * 1000;
  const active =
    nowMs >= windowStartMs && nowMs < raceEndMs && windowFills < settings.catchUpTargetFills;
  const fillsNeeded = Math.max(0, settings.catchUpTargetFills - windowFills);
  const intervalMs = catchUpIntervalMs(nowMs, windowFills, settings, raceEndMs);
  const due =
    active &&
    fillsNeeded > 0 &&
    (lastCatchUpAt <= 0 || nowMs - lastCatchUpAt >= intervalMs);
  return { active, due, intervalMs, fillsNeeded };
}

export function catchUpNotional(equity: number, settings: StrategySettings): number {
  if (!(equity > 0)) return 0;
  const desired = clamp(
    equity * settings.catchUpNotionalFraction,
    settings.catchUpMinNotional,
    settings.catchUpMaxNotional,
  );
  const capped = Math.min(desired, equity * 0.01, equity * 0.24);
  const floored = Math.floor(capped * 100) / 100;
  if (floored < settings.catchUpMinNotional || floored <= 0) return 0;
  return floored;
}

export function updateRiskStateFromPositions(
  state: BotState,
  positions: Map<string, { qty: number; entryPrice: number | null }>,
): void {
  for (const [symbol, position] of positions) {
    if (position.qty === 0) {
      delete state.entryPrices[symbol];
    } else if (position.entryPrice !== null && position.entryPrice > 0) {
      state.entryPrices[symbol] = position.entryPrice;
    }
  }
}

export type { RiskState };
