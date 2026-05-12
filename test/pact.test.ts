import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyCall, verdictClass, computeCoverage, demoPoolConfig, deterministicCoverageId } from "../src/pact.js";

const U = (n: number) => BigInt(Math.round(n * 1_000_000));
const POOL = demoPoolConfig("Treasury111111111111111111111111111111111111");

test("classifier maps results to Pact verdicts", () => {
  assert.equal(classifyCall({ paymentOk: true, httpStatus: 200, latencyMs: 50 }), "ok");
  assert.equal(classifyCall({ paymentOk: true, httpStatus: 200, latencyMs: 2000 }, { latencyBudgetMs: 800 }), "latency_breach");
  assert.equal(classifyCall({ paymentOk: true, httpStatus: 200, latencyMs: 700 }, { latencyBudgetMs: 800 }), "ok");
  assert.equal(classifyCall({ paymentOk: true, httpStatus: 503 }), "server_error");
  assert.equal(classifyCall({ paymentOk: true, httpStatus: 404 }), "client_error");
  assert.equal(classifyCall({ paymentOk: true }), "network_error"); // no httpStatus
  assert.equal(classifyCall({ paymentOk: false, httpStatus: 200 }), "payment_failed");
  assert.equal(classifyCall({ paymentOk: true, httpStatus: 200, toolError: true }), "tool_error");
});

test("verdict classes match Pact's pricing buckets", () => {
  assert.equal(verdictClass("ok"), "ok");
  for (const v of ["latency_breach", "server_error", "network_error"] as const) assert.equal(verdictClass(v), "breach");
  for (const v of ["client_error", "payment_failed", "tool_error"] as const) assert.equal(verdictClass(v), "uncovered");
});

test("computeCoverage: ok → premium only, Treasury fee fanned out", () => {
  const c = computeCoverage("ok", POOL, U(0.05));
  assert.equal(c.premiumBaseUnits, U(1)); // demo flat premium $1
  assert.equal(c.refundBaseUnits, 0n);
  assert.equal(c.fees.length, 1);
  assert.equal(c.fees[0]!.amountBaseUnits, U(0.1)); // 1000 bps of $1 = $0.10
  assert.equal(c.netToPoolBaseUnits, U(0.9));
  assert.equal(c.refundClamped, false);
});

test("computeCoverage: server_error → premium + refund (= amount paid)", () => {
  const c = computeCoverage("server_error", POOL, U(0.05));
  assert.equal(c.premiumBaseUnits, U(1));
  assert.equal(c.refundBaseUnits, U(0.05));
  assert.equal(c.netToPoolBaseUnits, U(0.9));
});

test("computeCoverage: refund clamped to the imputed-cost ceiling", () => {
  const c = computeCoverage("server_error", POOL, U(250)); // demo ceiling is $100
  assert.equal(c.refundBaseUnits, POOL.imputedCostCeilingBaseUnits);
  assert.equal(c.refundClamped, true);
});

test("computeCoverage: client_error / payment_failed → uncovered", () => {
  for (const v of ["client_error", "payment_failed", "tool_error"] as const) {
    const c = computeCoverage(v, POOL, U(0.05));
    assert.equal(c.premiumBaseUnits, 0n);
    assert.equal(c.refundBaseUnits, 0n);
    assert.equal(c.fees.length, 0);
    assert.equal(c.netToPoolBaseUnits, 0n);
  }
});

test("deterministicCoverageId is stable and uuid-shaped", () => {
  const a = deterministicCoverageId("payeeX", "https://api.example/data", "sig123");
  const b = deterministicCoverageId("payeeX", "https://api.example/data", "sig123");
  const c = deterministicCoverageId("payeeY", "https://api.example/data", "sig123");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});
