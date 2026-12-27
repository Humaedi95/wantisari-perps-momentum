// Wantisari Perps Momentum — live paper-trading bot for predicted.gg.
//
// Strategy in one breath: follow the 1h trend, size small, sit out noise.
// For BTC/ETH/SOL perpetuals we compare a fast EMA(12) with a slow EMA(48)
// on hourly closes and add 24h momentum. The signed signal maps to a target
// fraction of equity per symbol (capped at 8% each, 18% gross). High
// realised volatility shrinks the target. We only rebalance when the gap
// between target and current position is at least 1.5% of equity and $200,
// so the bot trades rarely and in modest steps — steady beats swingy when
// the score punishes drawdowns hard (MPPM gamma=10).
//
// Paper trading only. The API key comes from the environment and is never
// printed. Orders are tagged mf1.<commit8>.<n> for race attribution.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const SYMBOLS = [
  { symbol: "BTC-PERP.HYPERLIQUID", coin: "BTC" },
  { symbol: "ETH-PERP.HYPERLIQUID", coin: "ETH" },
  { symbol: "SOL-PERP.HYPERLIQUID", coin: "SOL" },
];

export const CAP_PER_SYMBOL = 0.08; // 8% of equity, signed
export const CAP_GROSS = 0.18; // 18% summed absolute exposure
export const MIN_REBALANCE_FRAC = 0.015; // 1.5% of equity
export const MIN_REBALANCE_USD = 200;
export const MAX_ORDER_FRAC = 0.2; // cap one delta at 20% (under the 25% limit)

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Exponential moving average of the last value; null on empty input. */
export function ema(values, period) {
  if (!Array.isArray(values) || values.length === 0 || period < 1) return null;
  const k = 2 / (period + 1);
  let acc = values[0];
  for (let i = 1; i < values.length; i++) {
    acc = values[i] * k + acc * (1 - k);
  }
  return acc;
}

/** Population standard deviation; 0 for fewer than two values. */
export function stdev(values) {
  if (!Array.isArray(values) || values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance =
    values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

/** Hourly log/simple returns from a close series. */
export function returnsOf(closes) {
  const out = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0) out.push(closes[i] / closes[i - 1] - 1);
  }
  return out;
}

function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

/**
 * Signed target fraction of equity for one symbol.
 *
 * closes: hourly closes, oldest first (ideally >= 72).
 * Signal = 0.65 * tanh(emaGap / 0.01) + 0.35 * tanh(momentum24 / 0.03),
 * where emaGap = (EMA12 - EMA48) / price. A 1% EMA gap or 3% daily move is
 * already a strong reading, hence those scales. Weak signals (|signal| <
 * 0.18) target flat. Volatility scaling: hourly stdev above 0.4% starts
 * shrinking size, floored at 0.35x so a real trend still gets some room.
 */
export function targetFrac(closes) {
  if (!Array.isArray(closes) || closes.length < 50) {
    return { frac: 0, signal: 0, vol: 0, reason: "insufficient-history" };
  }
  const price = closes[closes.length - 1];
  if (!(price > 0)) return { frac: 0, signal: 0, vol: 0, reason: "bad-price" };

  const fast = ema(closes, 12);
  const slow = ema(closes, 48);
  const emaGap = (fast - slow) / price;
  const dayAgo = closes[Math.max(0, closes.length - 25)];
  const momentum24 = dayAgo > 0 ? price / dayAgo - 1 : 0;

  const signal =
    0.65 * Math.tanh(emaGap / 0.01) + 0.35 * Math.tanh(momentum24 / 0.03);

  const recentReturns = returnsOf(closes).slice(-48);
  const vol = stdev(recentReturns);
  const volScale = clamp(0.004 / Math.max(vol, 0.0001), 0.35, 1);

  if (Math.abs(signal) < 0.18) {
    return { frac: 0, signal, vol, emaGap, momentum24, reason: "weak-signal" };
  }
  const frac = clamp(signal * CAP_PER_SYMBOL * volScale, -CAP_PER_SYMBOL, CAP_PER_SYMBOL);
  return { frac, signal, vol, emaGap, momentum24, reason: "trend" };
}

/**
 * Scale a {symbol: frac} map down proportionally if gross exposure
 * exceeds CAP_GROSS. Returns a new map.
 */
export function applyGrossCap(fracs) {
  const gross = Object.values(fracs).reduce((a, b) => a + Math.abs(b), 0);
  if (gross <= CAP_GROSS || gross === 0) return { ...fracs };
  const scale = CAP_GROSS / gross;
  const out = {};
  for (const [k, v] of Object.entries(fracs)) out[k] = v * scale;
  return out;
}

/**
 * Plan one rebalance order, or null when no trade is warranted.
 *
 * equity: account equity in USD.
 * targetFracValue: signed fraction of equity we want in this symbol.
 * positionQty: signed current quantity (negative = short).
 * price: current mid price.
 *
 * Rules:
 * - delta = targetNotional - positionNotional.
 * - Skip unless |delta| >= 1.5% equity AND >= $200.
 * - Cap |delta| at 20% of equity (single-order limit is 25%).
 * - Closing fully (target ~0 and capped delta covers the position):
 *   send exact qty so no dust remains. Otherwise send notional.
 * - delta > 0 => buy (open/add long, or cover short);
 *   delta < 0 => sell (open/add short, or trim long).
 */
export function planOrder({ equity, targetFracValue, positionQty, price }) {
  if (!(equity > 0) || !(price > 0)) return null;
  const targetNotional = targetFracValue * equity;
  const positionNotional = positionQty * price;
  let delta = targetNotional - positionNotional;

  const threshold = Math.max(MIN_REBALANCE_FRAC * equity, MIN_REBALANCE_USD);
  if (Math.abs(delta) < threshold) return null;

  const cap = MAX_ORDER_FRAC * equity;
  delta = clamp(delta, -cap, cap);

  const side = delta > 0 ? "buy" : "sell";
  const closesFully =
    Math.abs(targetNotional) < 1 &&
    positionQty !== 0 &&
    Math.abs(delta) >= Math.abs(positionNotional) - 1e-9;

  if (closesFully) {
    return {
      side,
      qty: String(Math.abs(positionQty)),
      notional: null,
      delta,
      closesFully: true,
    };
  }
  return {
    side,
    qty: null,
    notional: Math.abs(delta).toFixed(2),
    delta,
    closesFully: false,
  };
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export function loadConfig(env = process.env) {
  const apiKey = env.CT_API_KEY || "";
  const commit8 = (env.RACE_COMMIT8 || "").trim().toLowerCase();
  if (!apiKey) throw new Error("CT_API_KEY is required");
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error("RACE_COMMIT8 must be exactly 8 hex characters");
  }
  return {
    apiKey,
    commit8,
    apiUrl: (env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/+$/, ""),
    once: env.ONCE === "1",
    dryRun: env.DRY_RUN === "1",
    statePath:
      env.STATE_PATH ||
      join(homedir(), ".makefun", "predicted-perps-week-01-bot-state.json"),
    intervalMs: Number(env.INTERVAL_MS || 15 * 60 * 1000),
  };
}

// ---------------------------------------------------------------------------
// Persistent order counter (monotonic, survives restarts)
// ---------------------------------------------------------------------------

export function loadState(statePath) {
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    if (Number.isFinite(parsed.counter) && parsed.counter > 0) {
      return { counter: Math.floor(parsed.counter) };
    }
  } catch {
    // Missing or corrupt state: start from epoch seconds so ids stay
    // unique and monotonic across fresh installs.
  }
  return { counter: Math.floor(Date.now() / 1000) };
}

export function saveState(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", "utf8");
}

export function nextClientOrderId(config, state) {
  state.counter += 1;
  return `mf1.${config.commit8}.${state.counter}`;
}

// ---------------------------------------------------------------------------
// HTTP helpers (stdlib fetch, Node 22)
// ---------------------------------------------------------------------------

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 200) };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${url}: ${JSON.stringify(body).slice(0, 200)}`);
  }
  return body;
}

function authHeaders(config) {
  return { authorization: `Bearer ${config.apiKey}` };
}

export async function getAccount(config) {
  const body = await fetchJson(`${config.apiUrl}/v1/account`, {
    headers: authHeaders(config),
  });
  const equity = Number(
    body?.equity ?? body?.account?.equity ?? body?.balance ?? body?.cash,
  );
  if (!Number.isFinite(equity)) throw new Error("account response has no equity");
  return { equity, raw: body };
}

export async function getPositions(config) {
  const body = await fetchJson(`${config.apiUrl}/v1/positions`, {
    headers: authHeaders(config),
  });
  const items = Array.isArray(body) ? body : body?.items || body?.positions || [];
  const bySymbol = new Map();
  for (const item of items) {
    const symbol = item?.symbol;
    const qty = Number(item?.qty ?? item?.quantity ?? 0);
    if (symbol && Number.isFinite(qty)) bySymbol.set(symbol, qty);
  }
  return bySymbol;
}

export async function postOrder(config, order) {
  const payload = {
    symbol: order.symbol,
    side: order.side,
    type: "market",
    time_in_force: "gtc",
    asset_class: "crypto",
    client_order_id: order.clientOrderId,
  };
  if (order.qty != null) payload.qty = order.qty;
  else payload.notional = order.notional;
  return fetchJson(`${config.apiUrl}/v1/orders`, {
    method: "POST",
    headers: authHeaders(config),
    body: JSON.stringify(payload),
  });
}

// ---------------------------------------------------------------------------
// Hyperliquid public market data (no key needed)
// ---------------------------------------------------------------------------

const HYPERLIQUID_INFO = "https://api.hyperliquid.xyz/info";

export async function getMids() {
  const body = await fetchJson(HYPERLIQUID_INFO, {
    method: "POST",
    body: JSON.stringify({ type: "allMids" }),
  });
  const mids = {};
  for (const { coin } of SYMBOLS) {
    const px = Number(body?.[coin]);
    if (Number.isFinite(px) && px > 0) mids[coin] = px;
  }
  return mids;
}

export async function getHourlyCloses(coin, count = 72) {
  const endTime = Date.now();
  const startTime = endTime - (count + 2) * 60 * 60 * 1000;
  const body = await fetchJson(HYPERLIQUID_INFO, {
    method: "POST",
    body: JSON.stringify({
      type: "candleSnapshot",
      req: { coin, interval: "1h", startTime, endTime },
    }),
  });
  if (!Array.isArray(body)) throw new Error(`candleSnapshot ${coin}: not an array`);
  return body
    .map((c) => Number(c?.c))
    .filter((v) => Number.isFinite(v) && v > 0)
    .slice(-count);
}

// ---------------------------------------------------------------------------
// One rebalance pass
// ---------------------------------------------------------------------------

function fmtPct(frac) {
  return `${(frac * 100).toFixed(2)}%`;
}

export async function runOnce(config, log = console.log) {
  const state = loadState(config.statePath);
  const [{ equity }, positions, mids] = await Promise.all([
    getAccount(config),
    getPositions(config),
    getMids(),
  ]);
  log(`equity $${equity.toFixed(2)}${config.dryRun ? " (DRY_RUN)" : ""}`);

  // First pass: signals per symbol; a failure on one coin must not
  // stop the others from being evaluated.
  const readings = [];
  for (const { symbol, coin } of SYMBOLS) {
    try {
      const closes = await getHourlyCloses(coin, 72);
      const price = mids[coin] || closes[closes.length - 1];
      if (!(price > 0)) throw new Error("no price");
      const reading = targetFrac(closes);
      readings.push({ symbol, coin, price, ...reading });
    } catch (err) {
      log(`${symbol}: skip (${err.message})`);
    }
  }

  const capped = applyGrossCap(
    Object.fromEntries(readings.map((r) => [r.symbol, r.frac])),
  );

  for (const r of readings) {
    const target = capped[r.symbol] ?? 0;
    const positionQty = positions.get(r.symbol) || 0;
    const plan = planOrder({
      equity,
      targetFracValue: target,
      positionQty,
      price: r.price,
    });
    const head =
      `${r.symbol} px=${r.price} signal=${r.signal.toFixed(3)} ` +
      `emaGap=${fmtPct(r.emaGap ?? 0)} mom24=${fmtPct(r.momentum24 ?? 0)} ` +
      `vol=${fmtPct(r.vol)} target=${fmtPct(target)} ` +
      `pos=${positionQty} (${fmtPct((positionQty * r.price) / equity)})`;
    if (!plan) {
      log(`${head} -> hold`);
      continue;
    }
    const size = plan.qty != null ? `qty=${plan.qty}` : `notional=$${plan.notional}`;
    if (config.dryRun) {
      log(`${head} -> DRY ${plan.side} ${size}${plan.closesFully ? " (close)" : ""}`);
      continue;
    }
    try {
      const clientOrderId = nextClientOrderId(config, state);
      const ack = await postOrder(config, {
        symbol: r.symbol,
        side: plan.side,
        qty: plan.qty,
        notional: plan.notional,
        clientOrderId,
      });
      saveState(config.statePath, state);
      log(
        `${head} -> ${plan.side} ${size} id=${clientOrderId} ` +
          `status=${ack?.status || ack?.order?.status || "accepted"}`,
      );
    } catch (err) {
      // Persist the counter anyway: the id may have reached the server,
      // and reusing it would collide on the next attempt.
      try {
        saveState(config.statePath, state);
      } catch {
        /* state save is best-effort on the error path */
      }
      log(`${head} -> order failed: ${err.message}`);
    }
  }
  return { equity, readings: readings.length };
}

export async function main(env = process.env) {
  const config = loadConfig(env);
  if (config.once) {
    await runOnce(config);
    return;
  }
  // Long-running mode: rebalance on an interval, never crash the loop
  // because one pass failed (network blip, venue hiccup, ...).
  for (;;) {
    try {
      await runOnce(config);
    } catch (err) {
      console.error(`pass failed: ${err.message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, config.intervalMs));
  }
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(`fatal: ${err.message}`);
    process.exitCode = 1;
  });
}
