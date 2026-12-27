import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  RACE_END_MS,
  formatClientOrderId,
  loadConfig,
  normalizeCommit8,
  parseSymbolList,
} from '../src/config.ts';
import { freshState } from '../src/state.ts';
import {
  applyFundingFilter,
  applyRiskGuards,
  buildSignals,
  capGrossExposure,
  catchUpIntervalMs,
  catchUpNotional,
  catchUpStatus,
  computeStopLossPct,
  computeSymbolSignal,
  computeTrendScore,
  computeVolatilityAnnual,
  isStopTriggered,
} from '../src/strategy.ts';
import {
  RACE_LATE_MS,
  RACE_MID_MS,
  candlesFromCloses,
  defaultPrices,
  geometricSeries,
  makeConfig,
  makeSettings,
} from './helpers.ts';

test('config accepts only crypto perps and validates commit8 tags', () => {
  assert.deepEqual(parseSymbolList(undefined), [
    'BTC-PERP.HYPERLIQUID',
    'ETH-PERP.HYPERLIQUID',
    'SOL-PERP.HYPERLIQUID',
  ]);
  assert.throws(() => parseSymbolList('BTC-USD'), /PERP\.HYPERLIQUID/);
  assert.throws(() => parseSymbolList('BTC-PERP.HYPERLIQUID,AAPL'), /PERP\.HYPERLIQUID/);
  assert.equal(normalizeCommit8('ABCDEF12'), 'abcdef12');
  assert.throws(() => normalizeCommit8('abc123'), /8 lowercase hex/);
  assert.throws(() => normalizeCommit8('zzzzzzzz'), /8 lowercase hex/);
  assert.equal(formatClientOrderId('abcdef12', 42), 'mf1.abcdef12.42');
  assert.throws(() => formatClientOrderId('ABCDEF12', 1), /Invalid commit8/);
  assert.throws(() => formatClientOrderId('abcdef12', 0), /Invalid order sequence/);
});

test('loadConfig requires CT_API_KEY and reads handle from PREDICTED.json', () => {
  assert.throws(
    () => loadConfig({ RACE_COMMIT8: 'abcdef12' }, '/nonexistent'),
    /CT_API_KEY/,
  );
  const dir = mkdtempSync(join(tmpdir(), 'perps-config-'));
  try {
    writeFileSync(join(dir, 'PREDICTED.json'), JSON.stringify({ handle: 'dafeiyu-perps' }));
    const config = loadConfig(
      {
        CT_API_KEY: 'local-test-value',
        RACE_COMMIT8: 'ABCDEF12',
        TRADE_SYMBOLS: 'SOL-PERP.HYPERLIQUID',
        MAX_POSITION_FRAC: '0.9',
      },
      dir,
    );
    assert.equal(config.handle, 'dafeiyu-perps');
    assert.equal(config.commit8, 'abcdef12');
    assert.deepEqual(config.symbols, ['SOL-PERP.HYPERLIQUID']);
    assert.equal(config.maxPositionFraction <= 0.24, true);
    assert.equal(config.baseUrl, 'https://api.predicted.gg');
    const fallback = makeConfig();
    assert.equal(fallback.maxPositionFraction <= 0.24, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('4h EMA trend is positive on rising closes and negative on falling closes', () => {
  const settings = makeSettings();
  const rising = candlesFromCloses(geometricSeries(130, 100, 1.006));
  const falling = candlesFromCloses(geometricSeries(130, 100, 0.994));
  const flat = candlesFromCloses(Array.from({ length: 130 }, () => 100));
  assert.ok(computeTrendScore(rising, settings) > 0.7);
  assert.ok(computeTrendScore(falling, settings) < -0.7);
  assert.equal(computeTrendScore(flat, settings), 0);
});

test('realized volatility scales position size down in noisy markets', () => {
  const quietCloses = geometricSeries(130, 100, 1.0005);
  const noisyCloses = quietCloses.map((value, index) =>
    index % 2 === 0 ? value * 1.03 : value * 0.97,
  );
  const quiet = computeVolatilityAnnual(candlesFromCloses(quietCloses));
  const noisy = computeVolatilityAnnual(candlesFromCloses(noisyCloses));
  assert.ok(noisy > quiet);

  const settings = makeSettings();
  const quietSignal = computeSymbolSignal({
    symbol: 'BTC-PERP.HYPERLIQUID',
    price: 100_000,
    candles: candlesFromCloses(quietCloses),
    fundingAnnual: 0,
    settings,
    symbolCount: 3,
  });
  const noisySignal = computeSymbolSignal({
    symbol: 'BTC-PERP.HYPERLIQUID',
    price: 100_000,
    candles: candlesFromCloses(noisyCloses),
    fundingAnnual: 0,
    settings,
    symbolCount: 3,
  });
  assert.ok(Math.abs(quietSignal.targetFraction) > Math.abs(noisySignal.targetFraction));
  assert.ok(Math.abs(quietSignal.targetFraction) <= settings.maxPositionFraction + 1e-12);
});

test('funding filter dampens and blocks crowded long or short carry', () => {
  const settings = makeSettings();
  assert.deepEqual(applyFundingFilter(1, 0.1, settings), { score: 1, blocked: false });
  const dampened = applyFundingFilter(1, 0.4, settings);
  assert.ok(dampened.score > 0 && dampened.score < 1);
  assert.equal(dampened.blocked, false);
  assert.deepEqual(applyFundingFilter(1, 0.7, settings), { score: 0, blocked: true });
  assert.deepEqual(applyFundingFilter(-1, -0.7, settings), { score: 0, blocked: true });
  assert.equal(applyFundingFilter(-1, 0.4, settings).score, -1);
});

test('stop loss triggers only after adverse move from entry', () => {
  const settings = makeSettings();
  const candles = candlesFromCloses(geometricSeries(130, 100, 1.002));
  const stopPct = computeStopLossPct(candles, settings);
  assert.ok(stopPct >= settings.stopLossMinPct && stopPct <= settings.stopLossMaxPct);
  const longStop = 100_000 * (1 - stopPct);
  const shortStop = 100_000 * (1 + stopPct);
  assert.equal(isStopTriggered(0.2, 100_000, longStop - 1, stopPct), true);
  assert.equal(isStopTriggered(0.2, 100_000, longStop + 1, stopPct), false);
  assert.equal(isStopTriggered(-0.2, 100_000, shortStop + 1, stopPct), true);
  assert.equal(isStopTriggered(-0.2, 100_000, shortStop - 1, stopPct), false);
  assert.equal(isStopTriggered(0, 100_000, 50_000, stopPct), false);
});

test('drawdown and daily loss guards trip and cool down', () => {
  const settings = makeSettings({ maxDrawdown: 0.06, dailyLossLimit: 0.03, drawdownCooldownMs: 3600_000 });
  const now = Date.parse('2026-12-29T12:00:00Z');
  const state = {
    ...freshState(now),
    highWaterEquity: 100_000,
    dayKey: '2026-12-29',
    dayStartEquity: 100_000,
  };
  const down = applyRiskGuards(state, 93_000, now, settings);
  assert.equal(down.halted, true);
  assert.equal(down.breached, true);
  assert.ok(down.drawdown > 0.069);
  assert.equal(state.haltUntil, now + 3600_000);

  const stillDown = applyRiskGuards(state, 99_000, now + 3600_001, settings);
  assert.equal(stillDown.halted, false);
  assert.equal(stillDown.drawdown < 0.06, true);

  const state2 = {
    ...freshState(now),
    highWaterEquity: 100_000,
    dayKey: '2026-12-29',
    dayStartEquity: 100_000,
  };
  const daily = applyRiskGuards(state2, 96_500, now, settings);
  assert.equal(daily.halted, true);
  assert.ok(daily.dailyLoss >= 0.03);
});

test('gross exposure is capped without dropping per-symbol cap', () => {
  const settings = makeSettings({ maxGrossFraction: 0.2, maxPositionFraction: 0.18 });
  const signals = settings.symbols.map((symbol) => ({
    symbol,
    price: 100,
    trend: 1,
    volAnnual: 0.2,
    stopPct: 0.03,
    fundingAnnual: 0,
    fundingBlocked: false,
    targetFraction: 0.18,
  }));
  const capped = capGrossExposure(signals, settings);
  const gross = capped.reduce((sum, signal) => sum + Math.abs(signal.targetFraction), 0);
  assert.ok(gross <= 0.2 + 1e-12);
  assert.ok(capped.every((signal) => Math.abs(signal.targetFraction) <= 0.18 + 1e-12));
});

test('catch-up only activates during the final 36h and targets 14 fills with small orders', () => {
  const settings = makeSettings();
  const outside = catchUpStatus(RACE_MID_MS, 0, 0, settings, RACE_END_MS);
  assert.equal(outside.active, false);
  assert.equal(outside.due, false);

  const inside = catchUpStatus(RACE_LATE_MS, 3, 0, settings, RACE_END_MS);
  assert.equal(inside.active, true);
  assert.equal(inside.due, true);
  assert.equal(inside.fillsNeeded, settings.catchUpTargetFills - 3);

  const enough = catchUpStatus(RACE_LATE_MS, settings.catchUpTargetFills, 0, settings, RACE_END_MS);
  assert.equal(enough.active, false);
  assert.equal(enough.due, false);

  const nearEnd = catchUpIntervalMs(RACE_END_MS - 10 * 60_000, 0, settings, RACE_END_MS);
  const early = catchUpIntervalMs(RACE_END_MS - 36 * 3600_000, 0, settings, RACE_END_MS);
  assert.ok(nearEnd < early);
  assert.ok(nearEnd >= settings.catchUpMinIntervalMs);

  const notional = catchUpNotional(100_000, settings);
  assert.ok(notional >= settings.catchUpMinNotional);
  assert.ok(notional <= settings.catchUpMaxNotional);
  assert.ok(notional <= 100_000 * 0.25);
});

test('buildSignals works on the default three perps and stays flat under heavy funding', () => {
  const settings = makeSettings();
  const prices = defaultPrices();
  const candles = candlesFromCloses(geometricSeries(130, 100, 1.004));
  const candlesBySymbol = new Map(settings.symbols.map((symbol) => [symbol, candles]));
  const priceBySymbol = new Map(Object.entries(prices));
  const neutral = buildSignals({
    candlesBySymbol,
    priceBySymbol,
    fundingBySymbol: new Map(),
    settings,
  });
  assert.equal(neutral.length, 3);
  assert.ok(neutral.every((signal) => signal.targetFraction > 0));

  const expensive = buildSignals({
    candlesBySymbol,
    priceBySymbol,
    fundingBySymbol: new Map(settings.symbols.map((symbol) => [symbol, 0.9])),
    settings,
  });
  assert.ok(expensive.every((signal) => signal.fundingBlocked && signal.targetFraction === 0));
});
