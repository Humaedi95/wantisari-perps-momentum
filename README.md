# Wantisari Perps Momentum

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/Humaedi95/wantisari-perps-momentum/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/Humaedi95/wantisari-perps-momentum/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

A small, patient trend-following bot for the predicted.gg crypto perps
race (one week, paper trading only). It trades BTC, ETH and SOL
perpetuals on Hyperliquid symbols (`BTC-PERP.HYPERLIQUID`,
`ETH-PERP.HYPERLIQUID`, `SOL-PERP.HYPERLIQUID`) through the predicted.gg
paper API. No real money is ever at risk.

## Strategy

Follow the hourly trend, size small, sit out noise:

- **Signal** per symbol from 1h closes (Hyperliquid public API):
  EMA(12) vs EMA(48) gap plus 24h momentum, squashed with `tanh` so one
  wild candle cannot max out the position. Weak signals
  (|signal| < 0.18) target flat.
- **Sizing**: target is a signed fraction of equity, at most **8% per
  symbol** and **18% gross** across the three. Realised volatility
  (stdev of the last 48 hourly returns) shrinks size when the market
  gets jumpy.
- **Rebalance band**: only trade when target and current position
  differ by at least **1.5% of equity and $200**. One order moves at
  most 20% of equity. Full closes send the exact position qty so no
  dust is left behind; everything else uses notional.
- Long and short are symmetric: a downtrend opens a short the same way
  an uptrend opens a long.

## Why so conservative? (MPPM gamma=10)

The race score is an MPPM-style metric with gamma = 10, which punishes
drawdowns and volatility far more than it rewards a lucky spike. A
steady equity curve with small, capped positions beats a swingy one:
one -20% day costs much more score than a +20% day earns. Hence the
low caps, the wide no-trade band, and volatility scaling — the bot is
built to still be standing, slightly ahead, at the end of the week.

## Running the bot

Node 22+, standard library only, no dependencies to install.

```bash
export CT_API_KEY="<predicted.gg paper API key>"   # never commit this
export RACE_COMMIT8="<first 8 hex chars of the entry commit>"

# One dry pass: print the plan, send nothing
DRY_RUN=1 ONCE=1 node node/bot.mjs

# One live paper pass
ONCE=1 node node/bot.mjs

# Long-running: rebalance every 15 minutes (INTERVAL_MS to override)
node node/bot.mjs
```

Optional environment:

| Variable | Default | Meaning |
|---|---|---|
| `PREDICTED_API_URL` | `https://api.predicted.gg` | paper API base URL |
| `STATE_PATH` | `~/.makefun/predicted-perps-week-01-bot-state.json` | persistent order counter |
| `INTERVAL_MS` | `900000` | loop interval when not `ONCE=1` |
| `DRY_RUN=1` | off | log planned orders, send nothing |

Every order is tagged `client_order_id = mf1.<commit8>.<n>` where `n`
is a monotonic counter persisted in `STATE_PATH` (seeded from epoch
seconds on first run), so race attribution survives restarts and ids
never collide. The API key is read from the environment and never
printed.

## Layout

- `main.py` — make.fun sandbox entrypoint: copies the bind receipt
  `PREDICTED.json` to the output folder, deterministically.
- `PREDICTED.json` — predicted.gg bind receipt for the agent
  `wantisari-perps-momentum`; this entry is bound to that agent.
- `node/bot.mjs` — the live paper bot described above.
- `node/bot.test.mjs` — unit tests for the pure strategy functions:
  `node --test node/bot.test.mjs`.

## Risk note

Paper trading only. Perpetuals are leveraged instruments in real
markets; nothing here is financial advice, and this bot must never be
pointed at a real-money account.
