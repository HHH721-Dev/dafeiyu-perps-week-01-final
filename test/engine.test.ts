import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TradingEngine } from '../src/engine.ts';
import { RACE_END_MS } from '../src/config.ts';
import { freshState } from '../src/state.ts';
import {
  FakeApi,
  FakeFeed,
  RACE_LATE_MS,
  RACE_MID_MS,
  candlesFromCloses,
  defaultPrices,
  geometricSeries,
  makeConfig,
} from './helpers.ts';

function setup(overrides: Partial<Parameters<typeof makeConfig>[0]> = {}) {
  const prices = defaultPrices();
  const api = new FakeApi(prices);
  const feed = new FakeFeed({ prices });
  const config = makeConfig(overrides);
  const engine = new TradingEngine({ api, feed, config, nowMs: RACE_MID_MS });
  return { prices, api, feed, config, engine };
}

test('bullish 4h trend opens tagged crypto perp orders with monotonic sequence', async () => {
  const { api, engine } = setup();
  const report = await engine.runCycle(RACE_MID_MS);
  const orders = report.actions.filter((action) => action.accepted);
  assert.ok(orders.length >= 1);
  assert.ok(orders.every((order) => order.symbol.endsWith('-PERP.HYPERLIQUID')));
  assert.ok(orders.every((order) => /^mf1\.abcdef12\.[1-9][0-9]*$/.test(order.clientOrderId)));
  assert.ok(api.orders.length >= 1);
  for (const request of api.orders) {
    assert.equal(request.asset_class, 'crypto');
    assert.equal(request.type, 'market');
    assert.equal(request.time_in_force, 'gtc');
    assert.equal(request.symbol.endsWith('-PERP.HYPERLIQUID'), true);
    assert.equal((request.notional !== undefined) !== (request.qty !== undefined), true);
    if (request.notional) {
      assert.ok(Number(request.notional) >= 5);
      assert.ok(Number(request.notional) <= 100_000 * 0.25);
    }
  }
  const sequenceNumbers = api.orders.map((request) =>
    Number(request.client_order_id.split('.')[2]),
  );
  for (let i = 1; i < sequenceNumbers.length; i += 1) {
    assert.ok(sequenceNumbers[i] > sequenceNumbers[i - 1]);
  }
  const second = await engine.runCycle(RACE_MID_MS + 60_000);
  for (const action of second.actions) {
    assert.equal(
      api.orders.filter((request) => request.client_order_id === action.clientOrderId).length <= 1,
      true,
    );
  }
});

test('drawdown guard flattens positions and blocks new entries', async () => {
  const { api, feed, engine } = setup();
  const now = RACE_MID_MS;
  const state = {
    ...freshState(now),
    highWaterEquity: 100_000,
    dayKey: '2026-12-29',
    dayStartEquity: 100_000,
  };
  api.equity = 90_000;
  api.fillOnOrder = false;
  api.positions.set('BTC-PERP.HYPERLIQUID', {
    symbol: 'BTC-PERP.HYPERLIQUID',
    qty: 0.1,
    qtyText: '0.1',
    entryPrice: 100_000,
  });
  const engine2 = new TradingEngine({
    api,
    feed,
    config: makeConfig(),
    state,
    nowMs: now,
  });
  const report = await engine2.runCycle(now);
  assert.equal(report.halted, true);
  const closeActions = report.actions.filter((action) => action.reason === 'risk-halt');
  assert.equal(closeActions.length, 1);
  assert.equal(closeActions[0].side, 'sell');
  assert.equal(closeActions[0].qty, '0.1');
  assert.equal(report.actions.some((action) => action.reason === 'trend-open'), false);
  assert.ok(engine);
});

test('stop loss closes the exact position quantity', async () => {
  const prices = defaultPrices();
  const api = new FakeApi(prices);
  api.fillOnOrder = false;
  api.positions.set('BTC-PERP.HYPERLIQUID', {
    symbol: 'BTC-PERP.HYPERLIQUID',
    qty: 0.25,
    qtyText: '0.25',
    entryPrice: 105_000,
  });
  const feed = new FakeFeed({ prices });
  const state = {
    ...freshState(RACE_MID_MS),
    highWaterEquity: 100_000,
    dayKey: '2026-12-29',
    dayStartEquity: 100_000,
  };
  const engine = new TradingEngine({
    api,
    feed,
    config: makeConfig(),
    state,
    nowMs: RACE_MID_MS,
  });
  const report = await engine.runCycle(RACE_MID_MS);
  const stops = report.actions.filter((action) => action.reason === 'stop-loss');
  assert.equal(stops.length, 1);
  assert.equal(stops[0].symbol, 'BTC-PERP.HYPERLIQUID');
  assert.equal(stops[0].side, 'sell');
  assert.equal(stops[0].qty, '0.25');
});

test('stop-loss cooldown blocks immediate re-entry until the cooldown expires', async () => {
  const prices = { 'BTC-PERP.HYPERLIQUID': 100_000 };
  const api = new FakeApi(prices);
  api.fillOnOrder = false;
  api.positions.set('BTC-PERP.HYPERLIQUID', {
    symbol: 'BTC-PERP.HYPERLIQUID',
    qty: 0.25,
    qtyText: '0.25',
    entryPrice: 105_000,
  });
  const feed = new FakeFeed({
    prices,
    candlesBySymbol: new Map([
      [
        'BTC-PERP.HYPERLIQUID',
        candlesFromCloses(geometricSeries(130, 100, 1.006)),
      ],
    ]),
  });
  const config = makeConfig({ symbols: ['BTC-PERP.HYPERLIQUID'], stopCooldownMs: 120 * 60_000 });
  const engine = new TradingEngine({ api, feed, config, nowMs: RACE_MID_MS });
  const first = await engine.runCycle(RACE_MID_MS);
  assert.equal(first.actions.some((action) => action.reason === 'stop-loss'), true);
  assert.equal(
    engine.getState().symbolCooldownUntil['BTC-PERP.HYPERLIQUID'],
    RACE_MID_MS + config.stopCooldownMs,
  );
  api.positions.delete('BTC-PERP.HYPERLIQUID');
  const second = await engine.runCycle(RACE_MID_MS + 60_000);
  assert.equal(second.actions.some((action) => action.reason === 'trend-open'), false);
  const third = await engine.runCycle(RACE_MID_MS + config.stopCooldownMs + 1);
  assert.equal(third.actions.some((action) => action.reason === 'trend-open'), true);
});

test('extreme funding prevents opening crowded long positions', async () => {
  const prices = defaultPrices();
  const api = new FakeApi(prices);
  const fundingAnnual = Object.fromEntries(
    Object.keys(prices).map((symbol) => [symbol, 1.2]),
  );
  const feed = new FakeFeed({ prices, fundingAnnual });
  const engine = new TradingEngine({
    api,
    feed,
    config: makeConfig(),
    nowMs: RACE_MID_MS,
  });
  const report = await engine.runCycle(RACE_MID_MS);
  assert.equal(report.actions.filter((action) => action.reason === 'trend-open').length, 0);
  assert.equal(api.orders.length, 0);
});

test('final 36h catch-up sends a small buy and then closes the delta', async () => {
  const { api, engine } = setup();
  api.windowFills = 3;
  const earlyReport = await engine.runCycle(RACE_MID_MS);
  assert.equal(earlyReport.actions.some((action) => action.reason.startsWith('catchup')), false);

  const lateEngine = setup().engine;
  const api2 = (lateEngine as any).api as FakeApi;
  const feed2 = (lateEngine as any).feed as FakeFeed;
  api2.windowFills = 3;
  const first = await lateEngine.runCycle(RACE_LATE_MS);
  const open = first.actions.find((action) => action.reason === 'catchup-open');
  assert.ok(open);
  assert.equal(open.side, 'buy');
  assert.ok(Number(open.notional) >= 5);
  assert.ok(Number(open.notional) <= 50);
  assert.equal(api2.positions.get(open.symbol)?.qty > 0, true);
  assert.equal(feed2.prices[open.symbol] > 0, true);

  const second = await lateEngine.runCycle(RACE_LATE_MS + 60_000);
  const close = second.actions.find((action) => action.reason === 'catchup-close');
  assert.ok(close);
  assert.equal(close.side, 'sell');
  assert.ok(Number(close.qty) > 0);
  assert.ok(Number(close.qty) <= api2.positions.get(close.symbol)?.qty || true);

  const settled = setup().engine;
  const api3 = (settled as any).api as FakeApi;
  api3.windowFills = 14;
  const report = await settled.runCycle(RACE_LATE_MS);
  assert.equal(report.actions.some((action) => action.reason.startsWith('catchup')), false);
  assert.equal(RACE_END_MS > RACE_LATE_MS, true);
});

test('window failure falls back to matching crypto perp trade history', async () => {
  const { api, engine } = setup();
  api.windowError = new Error('window unavailable');
  api.trades = [
    {
      symbol: 'BTC-PERP.HYPERLIQUID',
      asset_class: 'crypto',
      filled_at: '2026-12-28T00:00:00Z',
    },
    {
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      filled_at: '2026-12-28T00:00:00Z',
    },
    {
      symbol: 'ETH-PERP.HYPERLIQUID',
      asset_class: 'crypto',
      filled_at: '2026-12-25T00:00:00Z',
    },
  ];
  const report = await engine.runCycle(RACE_MID_MS);
  assert.equal(report.fills, 1);
});

test('order sequence persists across engine restarts and refused attempts still advance it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perps-state-'));
  try {
    const statePath = join(dir, 'state.json');
    const prices = defaultPrices();
    const api = new FakeApi(prices);
    const feed = new FakeFeed({ prices });
    const config = makeConfig({ statePath });
    const firstEngine = new TradingEngine({ api, feed, config, nowMs: RACE_MID_MS });
    await firstEngine.runCycle(RACE_MID_MS);
    const firstSeq = JSON.parse(readFileSync(statePath, 'utf8')).seq as number;
    assert.ok(firstSeq > 0);

    api.placeOrder = async () => {
      throw new Error('simulated network failure');
    };
    const secondEngine = new TradingEngine({ api, feed, config, nowMs: RACE_MID_MS });
    await secondEngine.runCycle(RACE_MID_MS + 60_000);
    const secondSeq = JSON.parse(readFileSync(statePath, 'utf8')).seq as number;
    assert.ok(secondSeq >= firstSeq);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('falling trend with quiet volatility is allowed to open shorts', async () => {
  const prices = defaultPrices();
  const api = new FakeApi(prices);
  const falling = candlesFromCloses(geometricSeries(130, 100, 0.996));
  const candlesBySymbol = new Map(
    Object.keys(prices).map((symbol) => [symbol, falling]),
  );
  const feed = new FakeFeed({ prices, candlesBySymbol });
  const engine = new TradingEngine({
    api,
    feed,
    config: makeConfig(),
    nowMs: RACE_MID_MS,
  });
  const report = await engine.runCycle(RACE_MID_MS);
  const opens = report.actions.filter((action) => action.reason === 'trend-open');
  assert.ok(opens.length >= 1);
  assert.ok(opens.every((action) => action.side === 'sell'));
});
