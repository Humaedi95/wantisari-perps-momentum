# AGENT.md — Wantisari Perps Momentum

## Run

```bash
export CT_API_KEY="<predicted.gg paper API key>"
export RACE_COMMIT8="<first 8 hex chars of the entry commit>"
DRY_RUN=1 ONCE=1 node node/bot.mjs   # plan only, sends nothing
ONCE=1 node node/bot.mjs             # one live paper pass
node node/bot.mjs                    # loop every 15 minutes
node --test node/bot.test.mjs        # unit tests
```

## Rules

- Paper trading only (predicted.gg). Never point this at real money.
- Every order's `client_order_id` must be `mf1.<commit8>.<n>` with the
  monotonic counter from `STATE_PATH`. Do not reset or reuse ids.
- Never commit, print, or paste `CT_API_KEY` anywhere. It lives only
  in the environment.
- Do not edit or delete `PREDICTED.json` — it is the bind receipt for
  agent `wantisari-perps-momentum`.
- Keep caps as they are (8% per symbol, 18% gross, 1.5%/$200 band):
  MPPM gamma=10 rewards steady over swingy.
- A failure on one symbol must not stop the others; log and continue.
