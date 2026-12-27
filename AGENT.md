# AGENT.md - dafeiyu-perps-week-01-final

Operational notes for coding agents and operators maintaining this entry.

## Non-negotiables

- Trade `asset_class: "crypto"` perpetuals only, symbols ending
  `-PERP.HYPERLIQUID`. Never send a spot order such as `BTC-USD`.
- Keep `PREDICTED.json` and `.makefun/owner.json` unchanged at the repository
  root. Do not re-run bind, do not rotate the predicted.gg agent, and do not
  print or commit `CT_API_KEY` or any other credential.
- Every race order must carry `client_order_id = mf1.<commit8>.<n>`, where
  `commit8` is the first 8 lowercase hex characters of the final submitted
  commit SHA and `n` is a strictly increasing positive integer. At runtime the
  operator exports `RACE_COMMIT8` from `git rev-parse HEAD | cut -c1-8`.
- Do not add third-party dependencies. Node 22.18+ standard library only.
- Root entrypoint is `main.ts` (no `main.py`). In sandbox mode it copies
  `PREDICTED.json` from `/bot` to `/output`, byte-identically on every run.

## Architecture

`main.ts` decides between two modes:

1. **Sandbox copy mode** (default when `CT_API_KEY`/`RACE_COMMIT8` are absent or
   `MAKEFUN_SANDBOX_ONLY=1`): copies `/bot/PREDICTED.json` to
   `/output/PREDICTED.json`. No network, no writes elsewhere.
2. **Live trading mode** (when both `CT_API_KEY` and `RACE_COMMIT8` are present
   or `RUN_LIVE_BOT=1`): calls `runLiveBot()` in `src/live.ts`.

Live data flow per cycle:

1. `GET /v1/account`, `GET /v1/positions`, and
   `GET /v1/agents/<handle>/window?from=...&to=...&class=crypto&instrument_type=perp`
   (falling back to `/v1/trades` or `/v1/fills` if the window route fails).
2. Hyperliquid public `POST /info` `metaAndAssetCtxs` for prices and hourly
   funding, plus `candleSnapshot` 4h candles cached for 10 minutes.
3. Pure strategy functions in `src/strategy.ts` produce target fractions.
4. `TradingEngine` in `src/engine.ts` applies risk guards, catch-up logic, and
   order sizing, then posts market orders to `POST /v1/orders`.

All HTTP requests include an explicit `User-Agent` and Bearer auth on
predicted.gg routes. Orders are never logged with the API key.

## Strategy and risk invariants

- 4h EMA trend (12/48) with deadband; score clipped to `[-1, 1]`.
- Volatility target uses annualized 4h log-return volatility, per-symbol cap
  18% of equity and gross exposure cap 45%, with a 24%-of-equity order cap
  (leaving buffer under the venue's 25% `size_cap`).
- Funding filter: adverse annualized funding above 22% dampens the signal and
  at 65% blocks it. Longs are adverse to positive funding; shorts to negative.
- Stop loss: ATR(14)-based, clamped between 2.5% and 7.5% from entry.
- Drawdown guard: 6% peak-to-trough or 3% UTC-day loss triggers a 12-hour halt
  (`risk-halt` closes positions; no new trend entries during the halt).
- Catch-up: in the final 36 hours before `2027-01-02T23:48:00Z`, while signed
  window fills are below 14, tiny $5-$50 notional round trips alternate
  buy/close. Pending state stores the pre-trade baseline quantity so closing
  only removes the catch-up delta and never touches an existing strategy
  position. Catch-up remains allowed during a risk halt solely to satisfy the
  minimum-fill gate.

## Order sequencing and state

`src/state.ts` stores `seq`, high-water equity, day equity baseline, halt time,
entry prices, and pending catch-up state in `.bot-state.json` (or
`BOT_STATE_PATH`). The state file is gitignored. Sequence numbers are persisted
before each order request and advance even when a request is refused, so
restarts cannot reuse a `client_order_id`.

## Local checks

```bash
npm test
npm run scan:secrets
```

Tests run offline with injected fake API/feed doubles. The test suite validates
order tags, perp-only symbols, max order size, stops, drawdown/daily-loss
halts, funding blocks, final-36h catch-up timing and sizing, sequence
persistence, and the duplicate sandbox copy behavior.

## Files

- `main.ts` - entrypoint
- `src/config.ts` - competition constants and env parsing/validation
- `src/math.ts` - numeric helpers and fixed-decimal formatting
- `src/strategy.ts` - pure strategy/risk/catch-up functions
- `src/client.ts` - predicted.gg and Hyperliquid HTTP adapters
- `src/engine.ts` - trading cycle and order execution
- `src/state.ts` - local JSON state load/save
- `src/live.ts` - long-running process loop
- `test/` - node:test suites
- `scripts/secret-scan.mjs` - repository secret scan
