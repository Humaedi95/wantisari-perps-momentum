import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ema,
  stdev,
  targetFrac,
  applyGrossCap,
  planOrder,
  loadConfig,
  nextClientOrderId,
  CAP_PER_SYMBOL,
  CAP_GROSS,
} from "./bot.mjs";

test("ema of a constant series is the constant", () => {
  assert.equal(ema([10, 10, 10, 10], 12), 10);
});

test("ema weights recent values more than a plain average", () => {
  const rising = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const value = ema(rising, 3);
  assert.ok(value > 5.5, `ema ${value} should sit above the mean 5.5`);
  assert.ok(value < 10);
});

test("ema handles empty input", () => {
  assert.equal(ema([], 12), null);
  assert.equal(ema(null, 12), null);
});

test("stdev of flat returns is zero", () => {
  assert.equal(stdev([0, 0, 0]), 0);
  assert.ok(stdev([0.01, -0.01, 0.01, -0.01]) > 0.009);
});

function trendSeries(start, hourlyPct, hours) {
  const out = [];
  let px = start;
  for (let i = 0; i < hours; i++) {
    out.push(px);
    px *= 1 + hourlyPct;
  }
  return out;
}

test("strong uptrend targets long, capped at 8%", () => {
  const { frac, signal } = targetFrac(trendSeries(100, 0.004, 72));
  assert.ok(signal > 0.5, `signal ${signal}`);
  assert.ok(frac > 0 && frac <= CAP_PER_SYMBOL, `frac ${frac}`);
});

test("strong downtrend targets short, capped at -8%", () => {
  const { frac, signal } = targetFrac(trendSeries(100, -0.004, 72));
  assert.ok(signal < -0.5, `signal ${signal}`);
  assert.ok(frac < 0 && frac >= -CAP_PER_SYMBOL, `frac ${frac}`);
});

test("flat market targets zero (weak signal)", () => {
  const flat = Array.from({ length: 72 }, (_, i) => 100 + (i % 2 ? 0.05 : -0.05));
  assert.equal(targetFrac(flat).frac, 0);
});

test("short history targets zero", () => {
  assert.equal(targetFrac([100, 101, 102]).frac, 0);
});

test("gross cap scales all symbols proportionally", () => {
  const capped = applyGrossCap({ A: 0.08, B: 0.08, C: -0.08 });
  const gross = Object.values(capped).reduce((a, b) => a + Math.abs(b), 0);
  assert.ok(Math.abs(gross - CAP_GROSS) < 1e-9, `gross ${gross}`);
  assert.ok(capped.C < 0, "sign is preserved");
});

test("gross cap leaves small books untouched", () => {
  assert.deepEqual(applyGrossCap({ A: 0.05, B: -0.04 }), { A: 0.05, B: -0.04 });
});

test("planOrder opens a long with notional", () => {
  const plan = planOrder({
    equity: 100000,
    targetFracValue: 0.06,
    positionQty: 0,
    price: 100,
  });
  assert.equal(plan.side, "buy");
  assert.equal(plan.notional, "6000.00");
  assert.equal(plan.qty, null);
});

test("planOrder opens a short with a sell notional", () => {
  const plan = planOrder({
    equity: 100000,
    targetFracValue: -0.05,
    positionQty: 0,
    price: 100,
  });
  assert.equal(plan.side, "sell");
  assert.equal(plan.notional, "5000.00");
});

test("planOrder covers a short by buying", () => {
  // Short 40 @100 = -$4,000; target -$1,000 => buy back $3,000.
  const plan = planOrder({
    equity: 100000,
    targetFracValue: -0.01,
    positionQty: -40,
    price: 100,
  });
  assert.equal(plan.side, "buy");
  assert.equal(plan.notional, "3000.00");
  assert.equal(plan.closesFully, false);
});

test("planOrder closes a long fully with exact qty", () => {
  const plan = planOrder({
    equity: 100000,
    targetFracValue: 0,
    positionQty: 25,
    price: 100,
  });
  assert.equal(plan.side, "sell");
  assert.equal(plan.qty, "25");
  assert.equal(plan.notional, null);
  assert.equal(plan.closesFully, true);
});

test("planOrder closes a short fully with exact qty", () => {
  const plan = planOrder({
    equity: 100000,
    targetFracValue: 0,
    positionQty: -10.5,
    price: 200,
  });
  assert.equal(plan.side, "buy");
  assert.equal(plan.qty, "10.5");
  assert.equal(plan.closesFully, true);
});

test("planOrder skips small gaps (no-trade band)", () => {
  // Gap $1,000 on $100k equity = 1% < 1.5% band.
  assert.equal(
    planOrder({ equity: 100000, targetFracValue: 0.05, positionQty: 40, price: 100 }),
    null,
  );
  // Gap above 1.5% but below the $200 floor on a tiny account.
  assert.equal(
    planOrder({ equity: 5000, targetFracValue: 0.03, positionQty: 0, price: 100 }),
    null,
  );
});

test("planOrder caps one delta at 20% of equity", () => {
  // Target is flat but position is huge; one order moves at most 20%,
  // so this is a partial trim by notional, not a full close.
  const plan = planOrder({
    equity: 100000,
    targetFracValue: 0,
    positionQty: 1000,
    price: 100,
  });
  assert.equal(plan.side, "sell");
  assert.equal(plan.notional, "20000.00");
  assert.equal(plan.closesFully, false);
});

test("loadConfig requires key and 8-hex commit", () => {
  assert.throws(() => loadConfig({ RACE_COMMIT8: "abcd1234" }), /CT_API_KEY/);
  assert.throws(
    () => loadConfig({ CT_API_KEY: "x", RACE_COMMIT8: "nope" }),
    /RACE_COMMIT8/,
  );
  const cfg = loadConfig({ CT_API_KEY: "x", RACE_COMMIT8: "ABCD1234" });
  assert.equal(cfg.commit8, "abcd1234");
  assert.equal(cfg.apiUrl, "https://api.predicted.gg");
});

test("client order ids are tagged and monotonic", () => {
  const cfg = { commit8: "abcd1234" };
  const state = { counter: 100 };
  assert.equal(nextClientOrderId(cfg, state), "mf1.abcd1234.101");
  assert.equal(nextClientOrderId(cfg, state), "mf1.abcd1234.102");
});
