export type Side = 'buy' | 'sell';

export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MarketQuote {
  symbol: string;
  coin: string;
  price: number;
  fundingHourly: number;
  fundingAnnual: number;
}

export interface PositionView {
  symbol: string;
  qty: number;
  qtyText: string;
  entryPrice: number | null;
}

export interface CatchUpPending {
  symbol: string;
  baselineQty: number;
  baselineQtyText: string;
  startedAt: number;
}

export interface BotState {
  seq: number;
  highWaterEquity: number;
  dayKey: string;
  dayStartEquity: number;
  haltUntil: number;
  entryPrices: Record<string, number>;
  symbolCooldownUntil: Record<string, number>;
  lastCatchUpAt: number;
  catchUp: CatchUpPending | null;
}

export interface SymbolSignal {
  symbol: string;
  price: number;
  trend: number;
  volAnnual: number;
  stopPct: number;
  fundingAnnual: number;
  fundingBlocked: boolean;
  targetFraction: number;
}

export interface OrderRequest {
  client_order_id: string;
  symbol: string;
  asset_class: 'crypto';
  side: Side;
  type: 'market';
  time_in_force: 'gtc';
  notional?: string;
  qty?: string;
}

export interface OrderResult {
  accepted: boolean;
  orderId: string;
  status: string;
  filledQty: string;
  error?: string;
}

export interface AccountInfo {
  equity: number;
  cash: number;
  agentId: string;
}

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface MarketFeed {
  getMarkets(symbols: string[], nowMs: number): Promise<Map<string, MarketQuote>>;
  getCandles(coin: string, nowMs: number): Promise<Candle[]>;
}

export interface PredictedApi {
  getAccount(): Promise<AccountInfo>;
  getPositions(): Promise<PositionView[]>;
  getWindowFills(handle: string, fromIso: string, toIso: string): Promise<number>;
  placeOrder(request: OrderRequest): Promise<OrderResult>;
  getTrades?(after?: number, limit?: number): Promise<unknown[]>;
}
