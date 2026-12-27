import { coinFromSymbol, isPerpSymbol } from './config.ts';
import type { AccountInfo, Candle, MarketFeed, MarketQuote, OrderRequest, OrderResult, PositionView, PredictedApi } from './types.ts';

export const USER_AGENT = 'dafeiyu-perps-final/1.0 (+https://github.com/HHH721-Dev/dafeiyu-perps-week-01-final)';

export class HttpError extends Error {
  status: number;
  code: string;
  details: unknown;
  retryAfter: number;

  constructor(status: number, message: string, code = 'http_error', details: unknown = null, retryAfter = 0) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

export interface PredictedClientOptions {
  baseUrl?: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class PredictedClient implements PredictedApi {
  private baseUrl: string;
  private apiKey: string;
  private fetchImpl: typeof fetch;
  private timeoutMs: number;

  constructor(options: PredictedClientOptions) {
    this.baseUrl = (options.baseUrl ?? 'https://api.predicted.gg').replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const response = await this.fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
        'user-agent': USER_AGENT,
        ...(init.headers ?? {}),
      },
    });
    const text = await response.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text.slice(0, 500) };
      }
    }
    if (!response.ok) {
      const doc = (body ?? {}) as Record<string, unknown>;
      const retryAfterHeader = response.headers?.get?.('retry-after');
      const retryAfter = Number(retryAfterHeader ?? 0);
      const code = String(doc.code ?? `http_${response.status}`);
      const message = String(doc.message ?? `HTTP ${response.status} on ${path}`);
      throw new HttpError(
        response.status,
        `${code}: ${message}`,
        code,
        doc.details ?? null,
        Number.isFinite(retryAfter) ? retryAfter : 0,
      );
    }
    return body as T;
  }

  async getAccount(): Promise<AccountInfo> {
    const body = await this.request<Record<string, unknown>>('/v1/account');
    const equity = Number(body?.equity);
    if (!Number.isFinite(equity) || equity <= 0) {
      throw new Error('Account equity is unavailable or not positive');
    }
    const cash = Number(body?.cash);
    return {
      equity,
      cash: Number.isFinite(cash) ? cash : equity,
      agentId: String(body?.agent_id ?? ''),
    };
  }

  async getPositions(): Promise<PositionView[]> {
    const body = await this.request<Record<string, unknown>>('/v1/positions');
    const rawItems = Array.isArray(body?.items)
      ? (body.items as unknown[])
      : Array.isArray(body)
        ? (body as unknown[])
        : [];
    const positions: PositionView[] = [];
    for (const raw of rawItems) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      const symbol = String(item.symbol ?? '').trim();
      if (!symbol) continue;
      const qty = Number(item.qty ?? item.quantity ?? 0);
      if (!Number.isFinite(qty)) continue;
      const qtyText = String(item.qty ?? item.quantity ?? '0').trim();
      const entryRaw =
        item.avg_price ?? item.avg_entry_price ?? item.entry_price ?? item.average_price ?? item.avg_cost;
      const entry = Number(entryRaw);
      positions.push({
        symbol,
        qty,
        qtyText,
        entryPrice: Number.isFinite(entry) && entry > 0 ? entry : null,
      });
    }
    return positions;
  }

  async getWindowFills(handle: string, fromIso: string, toIso: string): Promise<number> {
    const query = new URLSearchParams({
      from: fromIso,
      to: toIso,
      class: 'crypto',
      instrument_type: 'perp',
    });
    const body = await this.request<Record<string, unknown>>(
      `/v1/agents/${encodeURIComponent(handle)}/window?${query.toString()}`,
    );
    const gates = (body?.gates ?? {}) as Record<string, unknown>;
    const fills = Number(gates.window_fills);
    if (!Number.isFinite(fills) || fills < 0) {
      throw new Error('Signed window response did not include gates.window_fills');
    }
    return fills;
  }

  async getTrades(after = 0, limit = 500): Promise<unknown[]> {
    let lastError: unknown = null;
    for (const route of ['/v1/trades', '/v1/fills']) {
      try {
        const body = await this.request<Record<string, unknown>>(
          `${route}?after=${after}&limit=${limit}`,
        );
        return Array.isArray(body?.items) ? (body.items as unknown[]) : [];
      } catch (err) {
        lastError = err;
        if (err instanceof HttpError && err.status === 404 && route === '/v1/trades') continue;
        throw err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Trade history unavailable');
  }

  async placeOrder(request: OrderRequest): Promise<OrderResult> {
    if (!isPerpSymbol(request.symbol)) {
      throw new Error(`Refusing non-perp symbol: ${request.symbol}`);
    }
    if (request.asset_class !== 'crypto') {
      throw new Error('Refusing non-crypto order');
    }
    const hasNotional = request.notional !== undefined;
    const hasQty = request.qty !== undefined;
    if (hasNotional === hasQty) {
      throw new Error('Order must carry exactly one of qty or notional');
    }
    const body = await this.request<Record<string, unknown>>('/v1/orders', {
      method: 'POST',
      body: JSON.stringify(request),
    });
    const order = (body?.order ?? {}) as Record<string, unknown>;
    const receipt = (body?.receipt ?? {}) as Record<string, unknown>;
    const status = String(order.status ?? 'accepted');
    const accepted = !['rejected', 'refused', 'canceled', 'cancelled', 'expired'].includes(
      status.toLowerCase(),
    );
    return {
      accepted,
      orderId: String(receipt.order_id ?? order.id ?? ''),
      status,
      filledQty: String(order.filled_qty ?? order.qty ?? ''),
    };
  }
}

export interface HyperliquidFeedOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  candleCount?: number;
  candleTtlMs?: number;
}

export class HyperliquidFeed implements MarketFeed {
  private baseUrl: string;
  private fetchImpl: typeof fetch;
  private timeoutMs: number;
  private candleCount: number;
  private candleTtlMs: number;
  private candleCache: Map<string, { at: number; candles: Candle[] }>;

  constructor(options: HyperliquidFeedOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://api.hyperliquid.xyz').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.candleCount = options.candleCount ?? 160;
    this.candleTtlMs = options.candleTtlMs ?? 10 * 60 * 1000;
    this.candleCache = new Map();
  }

  private async postInfo(payload: unknown): Promise<unknown> {
    const response = await this.fetchImpl(`${this.baseUrl}/info`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`Hyperliquid info HTTP ${response.status}`);
    }
    return response.json();
  }

  async getMarkets(symbols: string[], _nowMs: number): Promise<Map<string, MarketQuote>> {
    const coins = symbols.map((symbol) => coinFromSymbol(symbol));
    const payload = await this.postInfo({ type: 'metaAndAssetCtxs' });
    if (!Array.isArray(payload) || payload.length < 2) {
      throw new Error('Unexpected Hyperliquid metaAndAssetCtxs payload');
    }
    const meta = payload[0] as Record<string, unknown>;
    const contexts = payload[1];
    if (!Array.isArray(contexts)) throw new Error('Hyperliquid asset contexts missing');
    const universe = Array.isArray(meta?.universe) ? (meta.universe as unknown[]) : [];
    const indexByCoin = new Map<string, number>();
    universe.forEach((entry, index) => {
      if (entry && typeof entry === 'object') {
        const name = String((entry as Record<string, unknown>).name ?? '');
        if (name) indexByCoin.set(name, index);
      }
    });

    const quotes = new Map<string, MarketQuote>();
    for (let i = 0; i < symbols.length; i += 1) {
      const symbol = symbols[i];
      const coin = coins[i];
      const index = indexByCoin.get(coin);
      if (index === undefined) continue;
      const context = (contexts[index] ?? {}) as Record<string, unknown>;
      const price = Number(context.midPx ?? context.markPx ?? context.oraclePx);
      if (!Number.isFinite(price) || price <= 0) continue;
      const rawFunding = Number(context.funding ?? 0);
      const fundingHourly = Number.isFinite(rawFunding) ? rawFunding : 0;
      quotes.set(symbol, {
        symbol,
        coin,
        price,
        fundingHourly,
        fundingAnnual: fundingHourly * 24 * 365,
      });
    }
    if (quotes.size === 0) throw new Error('No Hyperliquid quotes for configured perps');
    return quotes;
  }

  async getCandles(coin: string, nowMs: number): Promise<Candle[]> {
    const cached = this.candleCache.get(coin);
    if (cached && nowMs - cached.at < this.candleTtlMs) return cached.candles;
    try {
      const intervalMs = 4 * 60 * 60 * 1000;
      const startTime = nowMs - (this.candleCount + 5) * intervalMs;
      const payload = await this.postInfo({
        type: 'candleSnapshot',
        req: { coin, interval: '4h', startTime, endTime: nowMs },
      });
      const rows = Array.isArray(payload) ? payload : [];
      const candles: Candle[] = [];
      for (const raw of rows) {
        if (!raw || typeof raw !== 'object') continue;
        const row = raw as Record<string, unknown>;
        const time = Number(row.t ?? row.time ?? row.T);
        const open = Number(row.o ?? row.open);
        const high = Number(row.h ?? row.high);
        const low = Number(row.l ?? row.low);
        const close = Number(row.c ?? row.close);
        const volume = Number(row.v ?? row.volume ?? 0);
        if (
          [time, open, high, low, close].every(Number.isFinite) &&
          close > 0 &&
          low > 0 &&
          high >= low
        ) {
          candles.push({
            time,
            open,
            high,
            low,
            close,
            volume: Number.isFinite(volume) ? volume : 0,
          });
        }
      }
      candles.sort((a, b) => a.time - b.time);
      if (candles.length < 2) {
        if (cached) return cached.candles;
        throw new Error(`Hyperliquid returned too few candles for ${coin}`);
      }
      this.candleCache.set(coin, { at: nowMs, candles });
      return candles;
    } catch (err) {
      if (cached) return cached.candles;
      throw err;
    }
  }
}
