import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PoolLedger } from "../src/ledger.js";
import { generateFreshKeypair } from "../src/keys.js";

function freshLedger() {
  const dir = mkdtempSync(join(tmpdir(), "pact-umbra-test-"));
  const path = join(dir, "ledger.json");
  const pool = generateFreshKeypair();
  const ledger = PoolLedger.open({
    path,
    poolSeed: pool.seed,
    poolPubkey: pool.publicKey,
    network: "devnet",
    usdcMint: "TestMint1111111111111111111111111111111111",
  });
  return { dir, path, pool, ledger, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const U = (n: number) => BigInt(Math.round(n * 1_000_000));

test("first deposit mints 1 share per base unit", () => {
  const { ledger, cleanup } = freshLedger();
  ledger.append({ kind: "deposit", lp: "alice", amount: U(1000), meta: { pubkey: "A" }, sigs: ["s"] });
  assert.equal(ledger.totalShares, U(1000));
  assert.equal(ledger.nav, U(1000));
  assert.equal(ledger.valueOf("alice"), U(1000));
  cleanup();
});

test("proportional deposits get proportional shares and value", () => {
  const { ledger, cleanup } = freshLedger();
  ledger.append({ kind: "deposit", lp: "alice", amount: U(1000), meta: { pubkey: "A" }, sigs: ["s"] });
  ledger.append({ kind: "deposit", lp: "bob", amount: U(3000), meta: { pubkey: "B" }, sigs: ["s"] });
  // NAV 4000, shares: alice 1000, bob 3000
  assert.equal(ledger.totalShares, U(4000));
  assert.equal(ledger.valueOf("alice"), U(1000));
  assert.equal(ledger.valueOf("bob"), U(3000));
  cleanup();
});

test("premium accrues pro-rata to shares", () => {
  const { ledger, cleanup } = freshLedger();
  ledger.append({ kind: "deposit", lp: "alice", amount: U(1000), meta: { pubkey: "A" }, sigs: ["s"] });
  ledger.append({ kind: "deposit", lp: "bob", amount: U(3000), meta: { pubkey: "B" }, sigs: ["s"] });
  ledger.append({ kind: "premium", amount: U(200), sigs: ["s"] }); // NAV 4200
  // alice 25% -> 1050, bob 75% -> 3150
  assert.equal(ledger.valueOf("alice"), U(1050));
  assert.equal(ledger.valueOf("bob"), U(3150));
  assert.equal(ledger.totalPremiumIn, U(200));
  cleanup();
});

test("breach loss is socialized pro-rata", () => {
  const { ledger, cleanup } = freshLedger();
  ledger.append({ kind: "deposit", lp: "alice", amount: U(1000), meta: { pubkey: "A" }, sigs: ["s"] });
  ledger.append({ kind: "deposit", lp: "bob", amount: U(3000), meta: { pubkey: "B" }, sigs: ["s"] });
  ledger.append({ kind: "premium", amount: U(200), sigs: ["s"] }); // NAV 4200
  ledger.append({ kind: "breach", amount: U(120), sigs: ["s"] }); // NAV 4080
  // alice 25% -> 1020, bob 75% -> 3060
  assert.equal(ledger.valueOf("alice"), U(1020));
  assert.equal(ledger.valueOf("bob"), U(3060));
  assert.equal(ledger.totalBreachOut, U(120));
  cleanup();
});

test("withdrawal burns the LP's shares and pays out current value", () => {
  const { ledger, cleanup } = freshLedger();
  ledger.append({ kind: "deposit", lp: "alice", amount: U(1000), meta: { pubkey: "A" }, sigs: ["s"] });
  ledger.append({ kind: "deposit", lp: "bob", amount: U(3000), meta: { pubkey: "B" }, sigs: ["s"] });
  ledger.append({ kind: "premium", amount: U(200), sigs: ["s"] });
  const aliceValue = ledger.valueOf("alice"); // 1050
  ledger.append({ kind: "withdraw", lp: "alice", amount: aliceValue, sigs: ["s"] });
  assert.equal(ledger.valueOf("alice"), 0n);
  assert.equal(ledger.entry("alice")!.shares, 0n);
  assert.equal(ledger.lpCount, 1);
  // bob now owns 100% of remaining NAV (4200 - 1050 = 3150)
  assert.equal(ledger.valueOf("bob"), U(3150));
  cleanup();
});

test("persisted ledger reloads and verifies", () => {
  const { path, pool, ledger, cleanup } = freshLedger();
  ledger.append({ kind: "deposit", lp: "alice", amount: U(500), meta: { pubkey: "A" }, sigs: ["s"] });
  ledger.append({ kind: "premium", amount: U(50), sigs: ["s"] });
  const reopened = PoolLedger.open({
    path,
    poolSeed: pool.seed,
    poolPubkey: pool.publicKey,
    network: "devnet",
    usdcMint: "TestMint1111111111111111111111111111111111",
  });
  assert.equal(reopened.nav, U(550));
  assert.doesNotThrow(() => reopened.verify());
  cleanup();
});

test("tampering with an event amount is detected", () => {
  const { path, pool, ledger, cleanup } = freshLedger();
  ledger.append({ kind: "deposit", lp: "alice", amount: U(500), meta: { pubkey: "A" }, sigs: ["s"] });
  const doc = JSON.parse(readFileSync(path, "utf8"));
  doc.events[0].amount = U(5_000_000).toString(); // attacker inflates alice's deposit
  writeFileSync(path, JSON.stringify(doc, null, 2));
  assert.throws(
    () =>
      PoolLedger.open({
        path,
        poolSeed: pool.seed,
        poolPubkey: pool.publicKey,
        network: "devnet",
        usdcMint: "TestMint1111111111111111111111111111111111",
      }),
    /tamper/i,
  );
  cleanup();
});

test("reordering events is detected", () => {
  const { path, pool, ledger, cleanup } = freshLedger();
  ledger.append({ kind: "deposit", lp: "alice", amount: U(500), meta: { pubkey: "A" }, sigs: ["s"] });
  ledger.append({ kind: "premium", amount: U(50), sigs: ["s"] });
  const doc = JSON.parse(readFileSync(path, "utf8"));
  [doc.events[0], doc.events[1]] = [doc.events[1], doc.events[0]];
  writeFileSync(path, JSON.stringify(doc, null, 2));
  assert.throws(
    () =>
      PoolLedger.open({
        path,
        poolSeed: pool.seed,
        poolPubkey: pool.publicKey,
        network: "devnet",
        usdcMint: "TestMint1111111111111111111111111111111111",
      }),
    /tamper/i,
  );
  cleanup();
});
