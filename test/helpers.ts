import { defaultSettings } from '../src/config.ts';
import type { BotConfig, StrategySettings } from '../src/config.ts';
import type {
  AccountInfo,
  Candle,
  MarketFeed,
  MarketQuote,
  OrderRequest,
  OrderResult,
  PositionView,
  PredictedApi,
} from '../src/types.ts';

export const RACE_MID_MS = Date.parse('2026-12-29T12:00:00Z');
export const RACE_LATE_MS = Date.parse('2027-01-02T18:00:00Z');

export function candlesFromCloses(closes: number[], stepMs = 4 * 60 * 60 * 1000): Candle[] {
  const start = Date.parse('2026-11-01T00:00:00Z');
  return closes.map((close, index) => {
    const open = index === 0 ? close : closes[index - 1];
    return {
      time: start + index * stepMs,
      open,
      high: Math.max(open, close) * 1.004,
      low: Math.min(open, close) * 0.996,
      close,
      volume: 1000 + index,
    };
  });
}

export function geometricSeries(count: number, start: number, ratio: number): number[] {
  return Array.from({ length: count }, (_, index) => start * ratio ** index);
}

export function makeSettings(overrides: Partial<StrategySettings> = {}): StrategySettings {
  return { ...defaultSettings(), ...overrides };
}

export function makeConfig(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    ...defaultSettings(),
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'test-key',
    commit8: 'abcdef12',
    handle: 'dafeiyu-perps',
    statePath: ':memory:',
    dryRun: false,
    once: true,
    requestTimeoutMs: 5000,
    ...overrides,
  };
}

export class FakeApi implements PredictedApi {
  equity = 100_000;
  windowFills = 0;
  windowError: Error | null = null;
  fillOnOrder = true;
  orders: OrderRequest[] = [];
  positions = new Map<string, PositionView>();
  prices: Record<string, number>;
  trades: unknown[] = [];
  private orderCounter = 0;

  constructor(prices: Record<string, number>) {
    this.prices = prices;
  }

  async getAccount(): Promise<AccountInfo> {
    return { equity: this.equity, cash: this.equity, agentId: 'agt_test' };
  }

  async getPositions(): Promise<PositionView[]> {
    return [...this.positions.values()].map((position) => ({ ...position }));
  }

  async getWindowFills(_handle: string, _fromIso: string, _toIso: string): Promise<number> {
    if (this.windowError) throw this.windowError;
    return this.windowFills;
  }

  async getTrades(): Promise<unknown[]> {
    return this.trades;
  }

  async placeOrder(request: OrderRequest): Promise<OrderResult> {
    this.orders.push(request);
    this.orderCounter += 1;
    const price = this.prices[request.symbol];
    if (!price) throw new Error(`missing fake price for ${request.symbol}`);
    const unsignedQty = request.notional
      ? Number(request.notional) / price
      : Number(request.qty ?? '0');
    const signedQty = request.side === 'buy' ? unsignedQty : -unsignedQty;
    if (this.fillOnOrder) {
      const existing = this.positions.get(request.symbol) ?? {
        symbol: request.symbol,
        qty: 0,
        qtyText: '0',
        entryPrice: null,
      };
      const nextQty = existing.qty + signedQty;
      this.positions.set(request.symbol, {
        symbol: request.symbol,
        qty: nextQty,
        qtyText: String(nextQty),
        entryPrice: existing.entryPrice ?? price,
      });
    }
    return {
      accepted: true,
      orderId: `ord_fake_${this.orderCounter}`,
      status: 'filled',
      filledQty: String(unsignedQty),
    };
  }
}

export class FakeFeed implements MarketFeed {
  prices: Record<string, number>;
  fundingAnnual: Record<string, number>;
  candlesBySymbol: Map<string, Candle[]>;

  constructor(args: {
    prices: Record<string, number>;
    fundingAnnual?: Record<string, number>;
    candlesBySymbol?: Map<string, Candle[]>;
  }) {
    this.prices = args.prices;
    this.fundingAnnual = args.fundingAnnual ?? {};
    this.candlesBySymbol = args.candlesBySymbol ?? new Map();
    for (const symbol of Object.keys(this.prices)) {
      if (!this.candlesBySymbol.has(symbol)) {
        this.candlesBySymbol.set(symbol, candlesFromCloses(geometricSeries(130, 100, 1.004)));
      }
    }
  }

  async getMarkets(symbols: string[]): Promise<Map<string, MarketQuote>> {
    const result = new Map<string, MarketQuote>();
    for (const symbol of symbols) {
      const price = this.prices[symbol];
      if (!price) continue;
      const funding = this.fundingAnnual[symbol] ?? 0;
      result.set(symbol, {
        symbol,
        coin: symbol.slice(0, -'-PERP.HYPERLIQUID'.length),
        price,
        fundingHourly: funding / (24 * 365),
        fundingAnnual: funding,
      });
    }
    return result;
  }

  async getCandles(coin: string): Promise<Candle[]> {
    for (const [symbol, candles] of this.candlesBySymbol) {
      if (symbol.startsWith(`${coin}-PERP.`)) return candles;
    }
    return candlesFromCloses(geometricSeries(130, 100, 1.004));
  }
}

export function defaultPrices(): Record<string, number> {
  return {
    'BTC-PERP.HYPERLIQUID': 100_000,
    'ETH-PERP.HYPERLIQUID': 3_000,
    'SOL-PERP.HYPERLIQUID': 150,
  };
}
