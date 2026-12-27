import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError, HyperliquidFeed, PredictedClient, USER_AGENT } from '../src/client.ts';
import type { OrderRequest } from '../src/types.ts';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('predicted client sends auth and user-agent, parses account/positions/window/orders', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const target = String(url);
    if (target.endsWith('/v1/account')) {
      return jsonResponse({ equity: '100000.00', cash: '95000.00', agent_id: 'agt_1' });
    }
    if (target.endsWith('/v1/positions')) {
      return jsonResponse({
        items: [
          { symbol: 'BTC-PERP.HYPERLIQUID', qty: '0.5', avg_price: '90000' },
          { symbol: 'BTC-USD', qty: '1' },
        ],
      });
    }
    if (target.includes('/v1/agents/dafeiyu-perps/window')) {
      return jsonResponse({ gates: { window_fills: 12, orders_accepted: 15 } });
    }
    if (target.endsWith('/v1/orders')) {
      return jsonResponse({
        order: { id: 'ord_1', status: 'filled', filled_qty: '0.001' },
        receipt: { order_id: 'ord_1' },
      });
    }
    return jsonResponse({ code: 'not_found', message: 'missing' }, 404);
  }) as typeof fetch;

  const client = new PredictedClient({
    baseUrl: 'http://predicted.test/',
    apiKey: 'local-test-token',
    fetchImpl: fakeFetch,
    timeoutMs: 2000,
  });

  const account = await client.getAccount();
  assert.equal(account.equity, 100_000);
  assert.equal(account.agentId, 'agt_1');

  const positions = await client.getPositions();
  assert.equal(positions.length, 2);
  assert.equal(positions[0].entryPrice, 90_000);
  assert.equal(positions[0].qty, 0.5);
  assert.equal(positions[1].entryPrice, null);

  const fills = await client.getWindowFills(
    'dafeiyu-perps',
    '2026-12-26T23:48:00.000Z',
    '2026-12-27T00:00:00.000Z',
  );
  assert.equal(fills, 12);

  const request: OrderRequest = {
    client_order_id: 'mf1.abcdef12.9',
    symbol: 'BTC-PERP.HYPERLIQUID',
    asset_class: 'crypto',
    side: 'buy',
    type: 'market',
    time_in_force: 'gtc',
    notional: '250.00',
  };
  const result = await client.placeOrder(request);
  assert.equal(result.accepted, true);
  assert.equal(result.orderId, 'ord_1');

  for (const call of calls) {
    const headers = call.init.headers as Record<string, string>;
    assert.equal(headers.authorization, 'Bearer local-test-token');
    assert.equal(headers['user-agent'], USER_AGENT);
  }
  const windowCall = calls.find((call) => call.url.includes('/window'));
  assert.ok(windowCall);
  assert.ok(windowCall.url.includes('class=crypto'));
  assert.ok(windowCall.url.includes('instrument_type=perp'));
  const orderCall = calls.find((call) => call.url.endsWith('/v1/orders'));
  assert.ok(orderCall);
  assert.equal(orderCall.init.method, 'POST');
  assert.deepEqual(JSON.parse(String(orderCall.init.body)), request);
});

test('predicted client refuses non-perp or malformed orders before network', async () => {
  let called = 0;
  const fakeFetch = (async () => {
    called += 1;
    return jsonResponse({});
  }) as typeof fetch;
  const client = new PredictedClient({
    apiKey: 'local-test-token',
    fetchImpl: fakeFetch,
  });
  await assert.rejects(
    client.placeOrder({
      client_order_id: 'mf1.abcdef12.1',
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'market',
      time_in_force: 'gtc',
      notional: '10.00',
    }),
    /non-perp/,
  );
  await assert.rejects(
    client.placeOrder({
      client_order_id: 'mf1.abcdef12.2',
      symbol: 'BTC-PERP.HYPERLIQUID',
      asset_class: 'crypto',
      side: 'buy',
      type: 'market',
      time_in_force: 'gtc',
      notional: '10.00',
      qty: '0.1',
    }),
    /exactly one/,
  );
  assert.equal(called, 0);
});

test('predicted client surfaces structured HTTP errors', async () => {
  const fakeFetch = (async () =>
    jsonResponse(
      { code: 'volume_cap', message: 'too large', details: { max_qty: '1' } },
      422,
      { 'retry-after': '2' },
    )) as typeof fetch;
  const client = new PredictedClient({
    apiKey: 'local-test-token',
    fetchImpl: fakeFetch,
  });
  await assert.rejects(
    client.placeOrder({
      client_order_id: 'mf1.abcdef12.3',
      symbol: 'BTC-PERP.HYPERLIQUID',
      asset_class: 'crypto',
      side: 'buy',
      type: 'market',
      time_in_force: 'gtc',
      qty: '0.1',
    }),
    (err: unknown) => {
      assert.equal(err instanceof HttpError, true);
      const httpError = err as HttpError;
      assert.equal(httpError.status, 422);
      assert.equal(httpError.code, 'volume_cap');
      assert.equal(httpError.retryAfter, 2);
      return true;
    },
  );
});

test('hyperliquid feed parses prices/funding and caches candles with stale fallback', async () => {
  let candleFetches = 0;
  let failCandles = false;
  const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (body.type === 'metaAndAssetCtxs') {
      return jsonResponse([
        { universe: [{ name: 'BTC' }, { name: 'ETH' }] },
        [
          { midPx: '100000', funding: '0.00001' },
          { midPx: '3000', funding: '-0.00002' },
        ],
      ]);
    }
    if (body.type === 'candleSnapshot') {
      candleFetches += 1;
      if (failCandles) return jsonResponse({}, 500);
      return jsonResponse([
        { t: 1000, o: '100', h: '102', l: '99', c: '101', v: '10' },
        { t: 2000, o: '101', h: '104', l: '100', c: '103', v: '11' },
      ]);
    }
    return jsonResponse({}, 400);
  }) as typeof fetch;

  const feed = new HyperliquidFeed({
    baseUrl: 'http://hyper.test',
    fetchImpl: fakeFetch,
    timeoutMs: 2000,
    candleTtlMs: 60_000,
  });

  const now = Date.parse('2026-12-29T12:00:00Z');
  const markets = await feed.getMarkets(
    ['BTC-PERP.HYPERLIQUID', 'ETH-PERP.HYPERLIQUID'],
    now,
  );
  const btc = markets.get('BTC-PERP.HYPERLIQUID');
  const eth = markets.get('ETH-PERP.HYPERLIQUID');
  assert.ok(btc && eth);
  assert.equal(btc.price, 100_000);
  assert.ok(Math.abs(btc.fundingAnnual - 0.00001 * 24 * 365) < 1e-12);
  assert.ok(eth.fundingAnnual < 0);

  const candles = await feed.getCandles('BTC', now);
  assert.equal(candles.length, 2);
  assert.equal(candles[0].close, 101);
  assert.equal(candles[1].high, 104);
  const cached = await feed.getCandles('BTC', now + 1000);
  assert.equal(cached.length, 2);
  assert.equal(candleFetches, 1);

  failCandles = true;
  const stale = await feed.getCandles('BTC', now + 120_000);
  assert.equal(stale.length, 2);
  assert.equal(candleFetches, 2);
});
