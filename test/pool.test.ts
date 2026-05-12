import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnderwritingPool } from "../src/UnderwritingPool.js";
import { generateFreshKeypair } from "../src/keys.js";
import { demoPoolConfig } from "../src/pact.js";

const U = (n: number) => BigInt(Math.round(n * 1_000_000));

async function mockPool() {
  const dir = mkdtempSync(join(tmpdir(), "pact-umbra-pool-"));
  const treasury = generateFreshKeypair().address;
  const pool = await UnderwritingPool.create({
    network: "devnet",
    rpcUrl: "http://localhost:8899",
    rpcSubscriptionsUrl: "ws://localhost:8900",
    poolSecret: generateFreshKeypair().seed,
    usdcMint: "TestMint1111111111111111111111111111111111",
    poolConfig: demoPoolConfig(treasury),
    ledgerPath: join(dir, "ledger.json"),
    mock: true,
  });
  return { pool, treasury, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("settleCoverage(ok): premium-in + Treasury fee fan-out, net accrues to LPs", async () => {
  const { pool, cleanup } = await mockPool();
  const alice = { label: "alice", secret: generateFreshKeypair().seed };
  const bob = { label: "bob", secret: generateFreshKeypair().seed };
  const agent = generateFreshKeypair().seed;
  await pool.deposit(alice, U(1000));
  await pool.deposit(bob, U(3000)); // NAV 4000

  const r = await pool.settleCoverage({ callId: "c1", agentSecret: agent, amountPaidBaseUnits: U(0.05), verdict: "ok", payee: "p", resource: "r", paymentSignature: "s1" });
  assert.equal(r.settled, true);
  assert.equal(r.coverage.premiumBaseUnits, U(1));
  assert.equal(r.coverage.netToPoolBaseUnits, U(0.9));
  assert.equal(r.coverage.refundBaseUnits, 0n);

  // NAV up by net premium $0.90; encrypted balance (mock) = gross in - fee out = 4000 + 1 - 0.1 = 4000.9
  assert.equal(pool.getPoolState().ledgerNav, U(4000.9));
  assert.equal(await pool.revealEncryptedBalance(), U(4000.9));
  // alice 25% of 4000.9 = 1000.225
  assert.equal(pool.getLpView("alice").currentValue, U(1000.225));
  pool.verifyLedger();
  cleanup();
});

test("settleCoverage(server_error): premium charged AND amount-paid refunded to the agent", async () => {
  const { pool, cleanup } = await mockPool();
  const alice = { label: "alice", secret: generateFreshKeypair().seed };
  const agent = generateFreshKeypair().seed;
  await pool.deposit(alice, U(1000)); // NAV 1000

  const r = await pool.settleCoverage({ callId: "c2", agentSecret: agent, amountPaidBaseUnits: U(0.05), verdict: "server_error", payee: "p", resource: "r", paymentSignature: "s2" });
  assert.equal(r.settled, true);
  assert.equal(r.coverage.refundBaseUnits, U(0.05));
  // NAV = 1000 + 0.9 (net premium) - 0.05 (refund) = 1000.85
  assert.equal(pool.getPoolState().ledgerNav, U(1000.85));
  assert.equal(pool.getPoolState().totalPremiumIn, U(0.9));
  assert.equal(pool.getPoolState().totalBreachOut, U(0.05));
  assert.equal(await pool.revealEncryptedBalance(), U(1000.85));
  pool.verifyLedger();
  cleanup();
});

test("settleCoverage(client_error): uncovered — no premium, no event, no effect", async () => {
  const { pool, cleanup } = await mockPool();
  const alice = { label: "alice", secret: generateFreshKeypair().seed };
  const agent = generateFreshKeypair().seed;
  await pool.deposit(alice, U(1000));
  const before = pool.getPoolState().ledgerNav;
  const r = await pool.settleCoverage({ callId: "c3", agentSecret: agent, amountPaidBaseUnits: U(0.05), verdict: "client_error" });
  assert.equal(r.settled, false);
  assert.equal(r.coverage.premiumBaseUnits, 0n);
  assert.equal(pool.getPoolState().ledgerNav, before);
  cleanup();
});

test("coverPaidCall classifies a 503 result into a breach and settles it", async () => {
  const { pool, cleanup } = await mockPool();
  const alice = { label: "alice", secret: generateFreshKeypair().seed };
  const agent = generateFreshKeypair().seed;
  await pool.deposit(alice, U(1000));
  const r = await pool.coverPaidCall({ callId: "c4", agentSecret: agent, amountPaidBaseUnits: U(0.05), result: { paymentOk: true, httpStatus: 503, latencyMs: 30 }, resource: "r", paymentSignature: "s4" });
  assert.equal(r.verdict, "server_error");
  assert.equal(r.settled, true);
  assert.equal(r.coverage.refundBaseUnits, U(0.05));
  cleanup();
});
