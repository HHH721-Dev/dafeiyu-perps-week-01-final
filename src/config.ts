import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { positiveInt, positiveNumber } from './math.ts';
import type { Logger } from './types.ts';

export const RACE_SLUG = 'predicted-perps-week-01';
export const RACE_START_MS = Date.parse('2026-12-26T23:48:00Z');
export const RACE_END_MS = Date.parse('2027-01-02T23:48:00Z');
export const PERP_SUFFIX = '-PERP.HYPERLIQUID';
export const DEFAULT_SYMBOLS = [
  'BTC-PERP.HYPERLIQUID',
  'ETH-PERP.HYPERLIQUID',
  'SOL-PERP.HYPERLIQUID',
];
export const MAX_ORDER_EQUITY_FRACTION = 0.25;
export const ORDER_TAG_RE = /^mf1\.[0-9a-f]{8}\.[1-9][0-9]*$/;
export const COMMIT8_RE = /^[0-9a-f]{8}$/;
export const PERP_SYMBOL_RE = /^[A-Z0-9]{2,12}-PERP\.HYPERLIQUID$/;

export interface StrategySettings {
  symbols: string[];
  targetVolAnnual: number;
  maxPositionFraction: number;
  maxGrossFraction: number;
  trendFast: number;
  trendSlow: number;
  trendThreshold: number;
  trendDeadband: number;
  fundingLongLimitAnnual: number;
  fundingShortLimitAnnual: number;
  fundingSevereAnnual: number;
  stopLossMinPct: number;
  stopLossMaxPct: number;
  stopLossAtrMult: number;
  maxDrawdown: number;
  dailyLossLimit: number;
  drawdownCooldownMs: number;
  stopCooldownMs: number;
  rebalanceBandFraction: number;
  minOrderNotional: number;
  orderEquityBuffer: number;
  catchUpHours: number;
  catchUpTargetFills: number;
  catchUpMinNotional: number;
  catchUpMaxNotional: number;
  catchUpNotionalFraction: number;
  catchUpMinIntervalMs: number;
  catchUpMaxIntervalMs: number;
  pollIntervalMs: number;
  candleCount: number;
}

export interface BotConfig extends StrategySettings {
  baseUrl: string;
  apiKey: string;
  commit8: string;
  handle: string;
  statePath: string;
  dryRun: boolean;
  once: boolean;
  requestTimeoutMs: number;
}

export function defaultSettings(): StrategySettings {
  return {
    symbols: [...DEFAULT_SYMBOLS],
    targetVolAnnual: 0.12,
    maxPositionFraction: 0.18,
    maxGrossFraction: 0.45,
    trendFast: 12,
    trendSlow: 48,
    trendThreshold: 0.022,
    trendDeadband: 0.0045,
    fundingLongLimitAnnual: 0.22,
    fundingShortLimitAnnual: 0.22,
    fundingSevereAnnual: 0.65,
    stopLossMinPct: 0.025,
    stopLossMaxPct: 0.075,
    stopLossAtrMult: 2.2,
    maxDrawdown: 0.06,
    dailyLossLimit: 0.03,
    drawdownCooldownMs: 12 * 60 * 60 * 1000,
    stopCooldownMs: 2 * 60 * 60 * 1000,
    rebalanceBandFraction: 0.012,
    minOrderNotional: 5,
    orderEquityBuffer: 0.01,
    catchUpHours: 36,
    catchUpTargetFills: 14,
    catchUpMinNotional: 5,
    catchUpMaxNotional: 50,
    catchUpNotionalFraction: 0.0006,
    catchUpMinIntervalMs: 60 * 1000,
    catchUpMaxIntervalMs: 45 * 60 * 1000,
    pollIntervalMs: 60 * 1000,
    candleCount: 160,
  };
}

export function isPerpSymbol(symbol: string): boolean {
  return PERP_SYMBOL_RE.test(symbol);
}

export function coinFromSymbol(symbol: string): string {
  if (!isPerpSymbol(symbol)) throw new Error(`Unsupported crypto perp symbol: ${symbol}`);
  return symbol.slice(0, -PERP_SUFFIX.length);
}

export function parseSymbolList(raw: string | undefined): string[] {
  const source = raw?.trim() ? raw : DEFAULT_SYMBOLS.join(',');
  const symbols = source
    .split(',')
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean);
  if (symbols.length === 0) throw new Error('TRADE_SYMBOLS resolved to an empty list');
  for (const symbol of symbols) {
    if (!isPerpSymbol(symbol)) {
      throw new Error(`TRADE_SYMBOLS accepts only <BASE>-PERP.HYPERLIQUID symbols, got: ${symbol}`);
    }
  }
  return [...new Set(symbols)];
}

export function normalizeCommit8(raw: string | undefined): string {
  const commit8 = (raw ?? '').trim().toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 lowercase hex characters from the final commit SHA');
  }
  return commit8;
}

export function formatClientOrderId(commit8: string, seq: number): string {
  if (!COMMIT8_RE.test(commit8)) throw new Error(`Invalid commit8: ${commit8}`);
  if (!Number.isInteger(seq) || seq < 1) throw new Error(`Invalid order sequence: ${seq}`);
  const tag = `mf1.${commit8}.${seq}`;
  if (!ORDER_TAG_RE.test(tag)) throw new Error(`Generated order tag is invalid: ${tag}`);
  return tag;
}

function envNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  return raw ? positiveNumber(raw, fallback) : fallback;
}

function envFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  return ['1', 'true', 'yes', 'on'].includes((env[name] ?? '').trim().toLowerCase());
}

export function loadHandle(env: NodeJS.ProcessEnv, repoRoot: string): string {
  const fromEnv = env.PREDICTED_AGENT_HANDLE?.trim();
  if (fromEnv) return fromEnv;
  const path = join(repoRoot, 'PREDICTED.json');
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const handle = String(parsed?.handle ?? '').trim();
  if (!handle) throw new Error(`PREDICTED.json at ${path} has no handle`);
  return handle;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, repoRoot = process.cwd()): BotConfig {
  const apiKey = env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('CT_API_KEY is required for live trading (never commit it)');
  const commit8 = normalizeCommit8(env.RACE_COMMIT8);
  const handle = loadHandle(env, repoRoot);
  const base = defaultSettings();

  const symbols = parseSymbolList(env.TRADE_SYMBOLS);
  const pollSec = positiveNumber(env.POLL_INTERVAL_SEC?.trim(), base.pollIntervalMs / 1000);
  const maxPositionFraction = Math.min(
    MAX_ORDER_EQUITY_FRACTION - base.orderEquityBuffer,
    positiveNumber(env.MAX_POSITION_FRAC?.trim(), base.maxPositionFraction),
  );

  return {
    ...base,
    symbols,
    baseUrl: env.PREDICTED_API_URL?.trim() || env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey,
    commit8,
    handle,
    maxPositionFraction,
    targetVolAnnual: envNumber(env, 'TARGET_VOL_ANNUAL', base.targetVolAnnual),
    maxDrawdown: envNumber(env, 'MAX_DRAWDOWN', base.maxDrawdown),
    dailyLossLimit: envNumber(env, 'DAILY_LOSS_LIMIT', base.dailyLossLimit),
    stopCooldownMs: envNumber(env, 'STOP_COOLDOWN_SEC', base.stopCooldownMs / 1000) * 1000,
    pollIntervalMs: Math.max(10, pollSec) * 1000,
    candleCount: positiveInt(env.CANDLE_COUNT?.trim(), base.candleCount),
    statePath: env.BOT_STATE_PATH?.trim() || '.bot-state.json',
    dryRun: envFlag(env, 'DRY_RUN'),
    once: envFlag(env, 'ONCE'),
    requestTimeoutMs: envNumber(env, 'REQUEST_TIMEOUT_MS', 20_000),
  };
}

export function createLogger(scope: string): Logger {
  const stamp = (): string => new Date().toISOString();
  return {
    info(message: string): void {
      console.log(`[${stamp()}] [${scope}] ${message}`);
    },
    warn(message: string): void {
      console.warn(`[${stamp()}] [${scope}] WARN ${message}`);
    },
    error(message: string): void {
      console.error(`[${stamp()}] [${scope}] ERROR ${message}`);
    },
  };
}

export function silentLogger(): Logger {
  return {
    info(): void {},
    warn(): void {},
    error(): void {},
  };
}
