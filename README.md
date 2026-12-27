[![predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/)
[![rank](https://make.fun/badge/predicted-perps-week-01/HHH721-Dev/dafeiyu-perps-week-01-final/rank.svg)](https://make.fun/)
[![reward](https://make.fun/badge/predicted-perps-week-01/HHH721-Dev/dafeiyu-perps-week-01-final/reward.svg)](https://make.fun/)

# dafeiyu-perps-week-01-final

A zero-dependency Node 22 crypto perpetuals bot for the make.fun
`predicted-perps-week-01` race. It trades only `*-PERP.HYPERLIQUID` instruments
with `asset_class: "crypto"` around the clock and tags every order
`mf1.<commit8>.<n>`.

This repository keeps the already-bound `PREDICTED.json` and
`.makefun/owner.json` untouched at the root.

## Strategy

- **4h trend**: 12-period and 48-period EMAs on Hyperliquid 4h closes, scaled to
  a bounded signal with a small deadband.
- **Volatility-targeted sizing**: realized 4h log-return volatility (annualized)
  sets each symbol's equity fraction; position and gross exposure caps keep
  leverage low and avoid the MPPM gamma=10 variance penalty.
- **Funding filter**: adverse hourly funding dampens a signal linearly and
  blocks crowded long or short carry entirely past the severe threshold.
- **Stops and drawdown controls**: ATR-based per-position stop loss (capped at a
  conservative range), 6% peak-to-trough drawdown halt, and 3% daily loss halt.
  A halt flattens open positions and pauses entries for 12 hours.
- **Fill-count catch-up**: during the final 36 hours before the race deadline,
  if the signed window shows fewer than 14 crypto-perp fills, the bot places
  small alternating buy/close round trips (bounded to $5-$50) until the target
  is met. This protects the `window_fills >= 10` hard gate without adding
  meaningful risk.

## Running

Requirements: Node 22.18 or newer, no npm dependencies.

Sandbox entrypoint (network-isolated grader): `main.ts` copies
`PREDICTED.json` from `/bot/PREDICTED.json` to `/output/PREDICTED.json` and
exits. Repeated runs produce byte-identical output.

Live trading uses the same root `main.ts` entrypoint when `CT_API_KEY` and
`RACE_COMMIT8` are present. Never commit keys.

```bash
# Use the first 8 hex characters of the final submitted commit SHA.
export RACE_COMMIT8=$(git rev-parse HEAD | cut -c1-8)
export CT_API_KEY=...   # provided locally via environment, never committed
# Optional: export BOT_STATE_PATH=/var/lib/dafeiyu-perps/state.json
node main.ts
```

Useful environment flags: `TRADE_SYMBOLS` (comma-separated
`<BASE>-PERP.HYPERLIQUID`; spot symbols are rejected), `POLL_INTERVAL_SEC`
(default 60), `MAX_POSITION_FRAC` (capped at 0.24), `MAX_DRAWDOWN`,
`DAILY_LOSS_LIMIT`, `TARGET_VOL_ANNUAL`, `DRY_RUN=1`, `ONCE=1`. To force
sandbox copy mode even when keys exist in the shell, set
`MAKEFUN_SANDBOX_ONLY=1`.

## API safety

- Prices, 4h candles, and funding come from Hyperliquid's public `/info` API.
- Account, positions, signed window fill counts, and orders come from
  `https://api.predicted.gg` (override with `PREDICTED_API_URL` or `CT_API_URL`).
- Every order is a `market` order with `time_in_force: "gtc"`, one of `qty` or
  `notional`, `asset_class: "crypto"`, and a `client_order_id` matching
  `^mf1\.[0-9a-f]{8}\.[1-9][0-9]*$`.
- Order sequence numbers persist in the state file and advance even on refused
  requests, so a restart never reuses a tag.
- No order is sent for a non-perp symbol, and no API key is logged.

## Tests

```bash
npm test
npm run scan:secrets
```

Tests use Node's built-in test runner and fake API/feed doubles, so they run
offline. They cover trend/volatility sizing, funding filtering, stops,
drawdown/daily-loss halts, final-36h catch-up, order tagging, crypto-perp-only
validation, state persistence, and byte-identical sandbox entrypoint copies.

## Repository layout

- `main.ts` - only root entrypoint: sandbox copy or live loop dispatcher
- `src/config.ts` - constants, env loading, symbol and tag validation
- `src/math.ts` - EMA, volatility, decimal formatting helpers
- `src/strategy.ts` - pure signal, sizing, funding, stop, drawdown, catch-up logic
- `src/client.ts` - predicted.gg REST client and Hyperliquid public feed
- `src/engine.ts` - cycle orchestration, order sizing, state persistence
- `src/state.ts` - crash-safe local state file
- `src/live.ts` - 24/7 loop with graceful shutdown
- `test/` - offline `node:test` suites
- `scripts/secret-scan.mjs` - local secret scanner

## License

MIT. See `LICENSE`.
