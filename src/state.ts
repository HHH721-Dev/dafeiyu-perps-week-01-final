import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BotState } from './types.ts';

export function freshState(nowMs: number): BotState {
  const seed = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();
  return {
    seq: seed,
    highWaterEquity: 0,
    dayKey: '',
    dayStartEquity: 0,
    haltUntil: 0,
    entryPrices: {},
    symbolCooldownUntil: {},
    lastCatchUpAt: 0,
    catchUp: null,
  };
}

export function normalizeState(raw: unknown, nowMs: number): BotState {
  const base = freshState(nowMs);
  if (!raw || typeof raw !== 'object') return base;
  const doc = raw as Record<string, unknown>;
  const entryPrices: Record<string, number> = {};
  if (doc.entryPrices && typeof doc.entryPrices === 'object') {
    for (const [symbol, value] of Object.entries(doc.entryPrices as Record<string, unknown>)) {
      const price = Number(value);
      if (Number.isFinite(price) && price > 0) entryPrices[symbol] = price;
    }
  }
  const symbolCooldownUntil: Record<string, number> = {};
  if (doc.symbolCooldownUntil && typeof doc.symbolCooldownUntil === 'object') {
    for (const [symbol, value] of Object.entries(doc.symbolCooldownUntil as Record<string, unknown>)) {
      const until = Number(value);
      if (Number.isFinite(until) && until > 0) symbolCooldownUntil[symbol] = until;
    }
  }
  const catchUpRaw = doc.catchUp as Record<string, unknown> | null | undefined;
  const catchUp =
    catchUpRaw && typeof catchUpRaw === 'object' && typeof catchUpRaw.symbol === 'string'
      ? {
          symbol: catchUpRaw.symbol,
          baselineQty: Number(catchUpRaw.baselineQty) || 0,
          baselineQtyText: String(catchUpRaw.baselineQtyText ?? '0'),
          startedAt: Number(catchUpRaw.startedAt) || 0,
        }
      : null;
  const seq = Number(doc.seq);
  return {
    seq: Number.isInteger(seq) && seq > 0 ? seq : base.seq,
    highWaterEquity: Number(doc.highWaterEquity) > 0 ? Number(doc.highWaterEquity) : 0,
    dayKey: typeof doc.dayKey === 'string' ? doc.dayKey : '',
    dayStartEquity: Number(doc.dayStartEquity) > 0 ? Number(doc.dayStartEquity) : 0,
    haltUntil: Number(doc.haltUntil) > 0 ? Number(doc.haltUntil) : 0,
    entryPrices,
    symbolCooldownUntil,
    lastCatchUpAt: Number(doc.lastCatchUpAt) > 0 ? Number(doc.lastCatchUpAt) : 0,
    catchUp,
  };
}

export function loadBotState(path: string, nowMs: number): BotState {
  if (!path || path === ':memory:') return freshState(nowMs);
  try {
    if (!existsSync(path)) return freshState(nowMs);
    return normalizeState(JSON.parse(readFileSync(path, 'utf8')), nowMs);
  } catch {
    return freshState(nowMs);
  }
}

export function saveBotState(path: string, state: BotState): void {
  if (!path || path === ':memory:') return;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}
