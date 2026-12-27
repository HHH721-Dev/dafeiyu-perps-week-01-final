import {
  MAX_ORDER_EQUITY_FRACTION,
  PERP_SUFFIX,
  RACE_END_MS,
  RACE_START_MS,
  formatClientOrderId,
  isPerpSymbol,
  silentLogger,
} from './config.ts';
import type { BotConfig } from './config.ts';
import { formatNotional, formatQty } from './math.ts';
import { loadBotState, saveBotState } from './state.ts';
import {
  applyRiskGuards,
  buildSignals,
  catchUpNotional,
  catchUpStatus,
  isStopTriggered,
  updateRiskStateFromPositions,
} from './strategy.ts';
import type {
  AccountInfo,
  BotState,
  Candle,
  Logger,
  MarketFeed,
  MarketQuote,
  OrderRequest,
  OrderResult,
  PositionView,
  PredictedApi,
  Side,
  SymbolSignal,
} from './types.ts';

export interface CycleOrderLog {
  clientOrderId: string;
  symbol: string;
  side: Side;
  reason: string;
  accepted: boolean;
  orderId?: string;
  status?: string;
  notional?: string;
  qty?: string;
  error?: string;
}

export interface CycleReport {
  nowMs: number;
  equity: number;
  fills: number;
  drawdown: number;
  dailyLoss: number;
  halted: boolean;
  actions: CycleOrderLog[];
}

export interface TradingEngineOptions {
  api: PredictedApi;
  feed: MarketFeed;
  config: BotConfig;
  logger?: Logger;
  state?: BotState;
  nowMs?: number;
}

function absQtyText(position: PositionView): string {
  const raw = position.qtyText.trim();
  if (position.qty > 0) return raw.startsWith('-') ? raw.slice(1) : raw;
  if (position.qty < 0) return raw.startsWith('-') ? raw.slice(1) : formatQty(Math.abs(position.qty), 6);
  return '0';
}

export class TradingEngine {
  private api: PredictedApi;
  private feed: MarketFeed;
  private cfg: BotConfig;
  private log: Logger;
  private state: BotState;

  constructor(options: TradingEngineOptions) {
    this.api = options.api;
    this.feed = options.feed;
    this.cfg = options.config;
    this.log = options.logger ?? silentLogger();
    const seedNow = options.nowMs ?? Date.now();
    this.state = options.state ?? loadBotState(this.cfg.statePath, seedNow);
  }

  getState(): BotState {
    return this.state;
  }

  private persist(): void {
    saveBotState(this.cfg.statePath, this.state);
  }

  private reserveOrderTag(): string {
    const current = Number.isInteger(this.state.seq) && this.state.seq > 0 ? this.state.seq : Date.now();
    this.state.seq = current + 1;
    const tag = formatClientOrderId(this.cfg.commit8, this.state.seq);
    this.persist();
    return tag;
  }

  private async sendOrder(args: {
    symbol: string;
    side: Side;
    sizing: { notional: number } | { qty: string };
    reason: string;
    equity: number;
    actions: CycleOrderLog[];
  }): Promise<OrderResult | null> {
    const { symbol, side, sizing, reason, equity, actions } = args;
    if (!isPerpSymbol(symbol)) throw new Error(`Refusing non-perp symbol: ${symbol}`);
    if (!(equity > 0)) return null;

    let payloadSize: { notional: string } | { qty: string };
    if ('notional' in sizing) {
      const maxOrderNotional =
        equity * (MAX_ORDER_EQUITY_FRACTION - this.cfg.orderEquityBuffer);
      const capped = Math.min(sizing.notional, maxOrderNotional);
      const text = formatNotional(capped);
      if (!(Number(text) >= this.cfg.minOrderNotional)) {
        this.log.warn(`${symbol} ${reason} skipped: notional ${text} below minimum`);
        return null;
      }
      payloadSize = { notional: text };
    } else {
      const qty = Number(sizing.qty);
      if (!Number.isFinite(qty) || qty <= 0) return null;
      payloadSize = { qty: sizing.qty };
    }

    const clientOrderId = this.reserveOrderTag();
    const request: OrderRequest = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'crypto',
      side,
      type: 'market',
      time_in_force: 'gtc',
      ...payloadSize,
    };
    const action: CycleOrderLog = {
      clientOrderId,
      symbol,
      side,
      reason,
      accepted: false,
      ...payloadSize,
    };
    actions.push(action);

    if (this.cfg.dryRun) {
      action.accepted = true;
      action.status = 'dry_run';
      this.log.info(`DRY_RUN ${side} ${symbol} ${JSON.stringify(payloadSize)} id=${clientOrderId} (${reason})`);
      return { accepted: true, orderId: 'dry-run', status: 'dry_run', filledQty: '' };
    }

    try {
      const result = await this.api.placeOrder(request);
      action.accepted = result.accepted;
      action.orderId = result.orderId;
      action.status = result.status;
      this.log.info(
        `${result.accepted ? 'ORDER' : 'REFUSED'} ${side} ${symbol} ${JSON.stringify(payloadSize)} id=${clientOrderId} status=${result.status} (${reason})`,
      );
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      action.error = message;
      action.status = 'error';
      this.log.warn(`${symbol} ${side} order failed id=${clientOrderId}: ${message}`);
      return { accepted: false, orderId: '', status: 'error', filledQty: '', error: message };
    }
  }

  private async loadWindowFills(nowMs: number): Promise<number> {
    const fromIso = new Date(RACE_START_MS).toISOString();
    const toIso = new Date(nowMs).toISOString();
    try {
      return await this.api.getWindowFills(this.cfg.handle, fromIso, toIso);
    } catch (err) {
      this.log.warn(
        `window fill count failed, falling back to trade history: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      if (typeof this.api.getTrades === 'function') {
        const items = await this.api.getTrades(0, 500);
        let count = 0;
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const row = item as Record<string, unknown>;
          const assetClass = String(row.asset_class ?? row.assetClass ?? '');
          const symbol = String(row.symbol ?? '');
          const filledAt = Date.parse(String(row.filled_at ?? row.filledAt ?? row.time ?? ''));
          if (
            assetClass === 'crypto' &&
            symbol.endsWith(PERP_SUFFIX) &&
            isPerpSymbol(symbol) &&
            Number.isFinite(filledAt) &&
            filledAt >= RACE_START_MS
          ) {
            count += 1;
          }
        }
        return count;
      }
    } catch (err) {
      this.log.warn(
        `trade history fallback failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return 0;
  }

  private chooseCatchUpSymbol(
    symbols: string[],
    positions: Map<string, PositionView>,
    quotes: Map<string, MarketQuote>,
  ): string | null {
    let best: string | null = null;
    let bestAbsNotional = Number.POSITIVE_INFINITY;
    for (const symbol of symbols) {
      const quote = quotes.get(symbol);
      const position = positions.get(symbol);
      if (!quote || !position) continue;
      const exposure = Math.abs(position.qty * quote.price);
      if (exposure < bestAbsNotional) {
        bestAbsNotional = exposure;
        best = symbol;
      }
    }
    return best;
  }

  private async handleCatchUp(args: {
    nowMs: number;
    equity: number;
    windowFills: number;
    positions: Map<string, PositionView>;
    quotes: Map<string, MarketQuote>;
    actions: CycleOrderLog[];
  }): Promise<string | null> {
    const { nowMs, equity, windowFills, positions, quotes, actions } = args;
    if (nowMs >= RACE_END_MS || !(equity > 0)) return null;

    let skipSymbol: string | null = null;

    if (this.state.catchUp) {
      const pending = this.state.catchUp;
      const position = positions.get(pending.symbol);
      if (!position) {
        this.state.catchUp = null;
        return null;
      }
      const deltaQty = position.qty - pending.baselineQty;
      if (Math.abs(deltaQty) > 1e-9) {
        const side: Side = deltaQty > 0 ? 'sell' : 'buy';
        const fullClose = pending.baselineQty === 0 && Math.abs(position.qty) > 0 && deltaQty > 0;
        const qtyText = fullClose ? absQtyText(position) : formatQty(Math.abs(deltaQty), 6);
        if (Number(qtyText) > 0) {
          const result = await this.sendOrder({
            symbol: pending.symbol,
            side,
            sizing: { qty: qtyText },
            reason: 'catchup-close',
            equity,
            actions,
          });
          if (result?.accepted) {
            this.state.lastCatchUpAt = nowMs;
            if (pending.baselineQty === 0) delete this.state.entryPrices[pending.symbol];
          }
        }
      }
      this.state.catchUp = null;
      skipSymbol = pending.symbol;
    }

    if (!this.state.catchUp) {
      const status = catchUpStatus(
        nowMs,
        windowFills,
        this.state.lastCatchUpAt,
        this.cfg,
        RACE_END_MS,
      );
      if (status.due) {
        const notional = catchUpNotional(equity, this.cfg);
        if (notional >= this.cfg.minOrderNotional) {
          const symbol = this.chooseCatchUpSymbol(this.cfg.symbols, positions, quotes);
          const position = symbol ? positions.get(symbol) : undefined;
          if (symbol && position) {
            const result = await this.sendOrder({
              symbol,
              side: 'buy',
              sizing: { notional },
              reason: 'catchup-open',
              equity,
              actions,
            });
            this.state.lastCatchUpAt = nowMs;
            if (result?.accepted) {
              this.state.catchUp = {
                symbol,
                baselineQty: position.qty,
                baselineQtyText: position.qtyText,
                startedAt: nowMs,
              };
              skipSymbol = symbol;
            }
          }
        }
      }
    }

    return skipSymbol;
  }

  async runCycle(nowMs = Date.now()): Promise<CycleReport> {
    const actions: CycleOrderLog[] = [];
    const [account, positionList, windowFills] = await Promise.all([
      this.api.getAccount(),
      this.api.getPositions(),
      this.loadWindowFills(nowMs),
    ]);
    const equity = account.equity;

    const positions = new Map<string, PositionView>();
    for (const symbol of this.cfg.symbols) {
      positions.set(symbol, { symbol, qty: 0, qtyText: '0', entryPrice: null });
    }
    for (const position of positionList) {
      if (this.cfg.symbols.includes(position.symbol)) {
        positions.set(position.symbol, position);
      }
    }
    updateRiskStateFromPositions(this.state, positions);

    const quotes = await this.feed.getMarkets(this.cfg.symbols, nowMs);
    if (quotes.size === 0) throw new Error('No market quotes available');

    const candlesBySymbol = new Map<string, Candle[]>();
    const results = await Promise.allSettled(
      this.cfg.symbols.map(async (symbol) => {
        const quote = quotes.get(symbol);
        if (!quote) return;
        const candles = await this.feed.getCandles(quote.coin, nowMs);
        candlesBySymbol.set(symbol, candles);
      }),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        this.log.warn(`candle fetch failed: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
      }
    }

    const priceBySymbol = new Map<string, number>();
    const fundingBySymbol = new Map<string, number>();
    for (const [symbol, quote] of quotes) {
      priceBySymbol.set(symbol, quote.price);
      fundingBySymbol.set(symbol, quote.fundingAnnual);
    }
    const signals = buildSignals({
      candlesBySymbol,
      priceBySymbol,
      fundingBySymbol,
      settings: this.cfg,
    });
    const signalBySymbol = new Map<string, SymbolSignal>();
    for (const signal of signals) signalBySymbol.set(signal.symbol, signal);

    const risk = applyRiskGuards(this.state, equity, nowMs, this.cfg);
    const catchUpSymbol = await this.handleCatchUp({
      nowMs,
      equity,
      windowFills,
      positions,
      quotes,
      actions,
    });

    for (const symbol of this.cfg.symbols) {
      if (symbol === catchUpSymbol) continue;
      const quote = quotes.get(symbol);
      const signal = signalBySymbol.get(symbol);
      const position = positions.get(symbol);
      if (!quote || !signal || !position) continue;

      const entryPrice = position.entryPrice ?? this.state.entryPrices[symbol] ?? null;
      const stopHit = isStopTriggered(position.qty, entryPrice, quote.price, signal.stopPct);
      const closeFull = async (reason: string): Promise<void> => {
        if (!(Math.abs(position.qty) > 0)) return;
        const side: Side = position.qty > 0 ? 'sell' : 'buy';
        const result = await this.sendOrder({
          symbol,
          side,
          sizing: { qty: absQtyText(position) },
          reason,
          equity,
          actions,
        });
        if (result?.accepted) delete this.state.entryPrices[symbol];
      };

      if (risk.halted) {
        await closeFull('risk-halt');
        continue;
      }
      if (stopHit) {
        await closeFull('stop-loss');
        this.state.symbolCooldownUntil[symbol] = nowMs + this.cfg.stopCooldownMs;
        continue;
      }

      const cooldownUntil = this.state.symbolCooldownUntil[symbol] ?? 0;
      if (cooldownUntil > 0 && nowMs >= cooldownUntil) {
        delete this.state.symbolCooldownUntil[symbol];
      }
      if (position.qty === 0 && (this.state.symbolCooldownUntil[symbol] ?? 0) > nowMs) {
        continue;
      }

      let targetFraction = signal.targetFraction;
      if (Math.abs(targetFraction * equity) < this.cfg.minOrderNotional) targetFraction = 0;
      const targetQty = (targetFraction * equity) / quote.price;
      const currentNotional = position.qty * quote.price;
      const targetNotional = targetFraction * equity;
      const deltaNotional = targetNotional - currentNotional;
      const minDelta = Math.max(this.cfg.minOrderNotional, equity * this.cfg.rebalanceBandFraction);

      if (Math.abs(targetQty) < 1e-12) {
        await closeFull('target-flat');
        continue;
      }

      if (position.qty !== 0 && Math.sign(position.qty) !== Math.sign(targetQty)) {
        await closeFull('flip-close');
        continue;
      }

      if (Math.abs(deltaNotional) < minDelta) continue;

      if (Math.abs(position.qty) < 1e-12) {
        const side: Side = targetQty > 0 ? 'buy' : 'sell';
        const result = await this.sendOrder({
          symbol,
          side,
          sizing: { notional: Math.abs(targetNotional) },
          reason: 'trend-open',
          equity,
          actions,
        });
        if (result?.accepted) this.state.entryPrices[symbol] = quote.price;
        continue;
      }

      if (Math.abs(targetQty) > Math.abs(position.qty)) {
        const side: Side = targetQty > 0 ? 'buy' : 'sell';
        const addNotional = Math.abs(deltaNotional);
        const result = await this.sendOrder({
          symbol,
          side,
          sizing: { notional: addNotional },
          reason: 'trend-add',
          equity,
          actions,
        });
        if (result?.accepted) {
          const oldAbs = Math.abs(position.qty);
          const addedQty = addNotional / quote.price;
          const oldEntry = entryPrice ?? quote.price;
          const denominator = oldAbs + addedQty;
          this.state.entryPrices[symbol] =
            denominator > 0
              ? (oldEntry * oldAbs + quote.price * addedQty) / denominator
              : quote.price;
        }
        continue;
      }

      const reduceQty = Math.abs(position.qty) - Math.abs(targetQty);
      if (reduceQty <= 0) continue;
      const qtyText = formatQty(reduceQty, 6);
      if (!(Number(qtyText) > 0)) continue;
      const side: Side = position.qty > 0 ? 'sell' : 'buy';
      await this.sendOrder({
        symbol,
        side,
        sizing: { qty: qtyText },
        reason: 'trend-trim',
        equity,
        actions,
      });
    }

    this.persist();
    return {
      nowMs,
      equity,
      fills: windowFills,
      drawdown: risk.drawdown,
      dailyLoss: risk.dailyLoss,
      halted: risk.halted,
      actions,
    };
  }
}
