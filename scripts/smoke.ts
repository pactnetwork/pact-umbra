/**
 * Smoke flow for pact-umbra.
 *
 * Walks a full confidential-underwriting-pool lifecycle:
 *   create pool → alice deposits → bob deposits → a coverage premium comes in →
 *   a breach is paid out → alice withdraws → bob withdraws → print the public
 *   (on-chain observer) view vs. the per-LP views.
 *
 * Modes:
 *   - REAL:  set PACT_UMBRA_RPC_URL, PACT_UMBRA_WS_URL, PACT_UMBRA_POOL_KEYPAIR,
 *            PACT_UMBRA_LP_ALICE_KEYPAIR, PACT_UMBRA_LP_BOB_KEYPAIR (paths to
 *            funded devnet keypair JSON files). Optional: PACT_UMBRA_NETWORK
 *            (default "devnet"), PACT_UMBRA_USDC_MINT, PACT_UMBRA_AGENT_ADDRESS,
 *            PACT_UMBRA_INDEXER.
 *   - MOCK:  if those aren't set, runs entirely in-memory. The LEDGER MATH IS
 *            REAL; only the Umbra/Solana calls are stubbed (logged as [MOCK]).
 *
 * Run: `npm run smoke`
 */

import { existsSync, unlinkSync } from "node:fs";
import { UnderwritingPool } from "../src/UnderwritingPool.js";
import { generateFreshKeypair } from "../src/keys.js";
import { fmtUsdc, parseUsdc, shortAddr } from "../src/format.js";
import type { UmbraNetwork, Underwriter } from "../src/types.js";

const DEVNET_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const LEDGER_PATH = "./pool-ledger.smoke.json";

function envKeypairOrFresh(name: string): { secret: string | Uint8Array; address: string } {
  const p = process.env[name];
  if (p) return { secret: p, address: `(from ${name})` };
  const kp = generateFreshKeypair();
  return { secret: kp.seed, address: kp.address };
}

async function main(): Promise<void> {
  const haveRealEnv =
    !!process.env.PACT_UMBRA_RPC_URL &&
    !!process.env.PACT_UMBRA_WS_URL &&
    !!process.env.PACT_UMBRA_POOL_KEYPAIR &&
    !!process.env.PACT_UMBRA_LP_ALICE_KEYPAIR &&
    !!process.env.PACT_UMBRA_LP_BOB_KEYPAIR;

  const network = (process.env.PACT_UMBRA_NETWORK as UmbraNetwork) ?? "devnet";
  const usdcMint = process.env.PACT_UMBRA_USDC_MINT ?? DEVNET_USDC;

  const poolSecretEnv = process.env.PACT_UMBRA_POOL_KEYPAIR;
  const poolSecret: string | Uint8Array = poolSecretEnv ?? generateFreshKeypair().seed;

  const alice = envKeypairOrFresh("PACT_UMBRA_LP_ALICE_KEYPAIR");
  const bob = envKeypairOrFresh("PACT_UMBRA_LP_BOB_KEYPAIR");
  const agentDest = process.env.PACT_UMBRA_AGENT_ADDRESS ?? generateFreshKeypair().address;

  if (existsSync(LEDGER_PATH)) unlinkSync(LEDGER_PATH);

  banner(haveRealEnv ? "REAL" : "MOCK", network);

  const pool = await UnderwritingPool.create({
    network,
    rpcUrl: process.env.PACT_UMBRA_RPC_URL ?? "http://localhost:8899",
    rpcSubscriptionsUrl: process.env.PACT_UMBRA_WS_URL ?? "ws://localhost:8900",
    ...(process.env.PACT_UMBRA_INDEXER ? { indexerApiEndpoint: process.env.PACT_UMBRA_INDEXER } : {}),
    poolSecret,
    usdcMint,
    ledgerPath: LEDGER_PATH,
    mock: !haveRealEnv,
  });

  console.log(`\nPool address: ${pool.address}  (mode: ${pool.mode})\n`);

  const aliceLp: Underwriter = { label: "alice", secret: alice.secret };
  const bobLp: Underwriter = { label: "bob", secret: bob.secret };

  step("alice deposits 1000 USDC");
  log(await pool.deposit(aliceLp, parseUsdc("1000")));

  step("bob deposits 3000 USDC");
  log(await pool.deposit(bobLp, parseUsdc("3000")));
  // Pool NAV = 4000; shares alice=1000, bob=3000 (25% / 75%).

  step("a coverage sale lands a 200 USDC premium into the pool");
  log(await pool.recordPremium(parseUsdc("200"), { coverageId: "cov-demo-1" }));
  // NAV = 4200. alice's value ≈ 1050, bob's ≈ 3150.

  step(`a covered call breaches — pool refunds 120 USDC to the agent ${shortAddr(agentDest)}`);
  log(await pool.payBreach(agentDest, parseUsdc("120"), { coverageId: "cov-demo-7" }));
  // NAV = 4080. alice's value ≈ 1020, bob's ≈ 3060.

  step("alice withdraws (to a fresh, unlinkable address by default)");
  log(await pool.withdraw(aliceLp));

  step("bob withdraws");
  log(await pool.withdraw(bobLp));

  console.log("\n──────────────────────────────────────────────────────────────");
  console.log("PUBLIC / ON-CHAIN OBSERVER VIEW (what an explorer can see):");
  console.log("──────────────────────────────────────────────────────────────");
  const pv = pool.getPublicView();
  console.log(`  pool: ${pv.poolPubkey}  network: ${pv.network}`);
  console.log(`  umbra deposit txs: ${pv.umbraDepositTxs}   umbra withdraw txs: ${pv.umbraWithdrawTxs}`);
  console.log(`  encrypted balance: ${pv.encryptedBalance}   membership: ${pv.membership}   cashflows: ${pv.cashflows}`);
  for (const n of pv.notes) console.log(`    • ${n}`);

  for (const label of ["alice", "bob"]) {
    const v = pool.getLpView(label);
    console.log("\n──────────────────────────────────────────────────────────────");
    console.log(`LP VIEW — ${label} (only ${label} + the pool operator can compute this):`);
    console.log("──────────────────────────────────────────────────────────────");
    console.log(`  pubkey: ${v.pubkey}`);
    console.log(`  shares now: ${v.shares}`);
    console.log(`  net principal in pool: ${fmtUsdc(v.principalIn)} USDC`);
    console.log(`  net premium (after socialized losses): ${fmtUsdc(v.netPremium)} USDC`);
    console.log(`  current redeemable value: ${fmtUsdc(v.currentValue)} USDC`);
    console.log(`  events: ${v.history.map((e) => `${e.kind}(${fmtUsdc(BigInt(e.amount))})`).join(", ")}`);
  }

  const ps = pool.getPoolState();
  console.log("\n──────────────────────────────────────────────────────────────");
  console.log("POOL STATE (operator/LP view):");
  console.log("──────────────────────────────────────────────────────────────");
  console.log(`  NAV (ledger): ${fmtUsdc(ps.ledgerNav)} USDC   on-chain NAV: ${ps.encryptedNav}`);
  console.log(`  total shares: ${ps.totalShares}   active LPs: ${ps.lpCount}`);
  console.log(`  lifetime premium in: ${fmtUsdc(ps.totalPremiumIn)} USDC   lifetime breach out: ${fmtUsdc(ps.totalBreachOut)} USDC`);
  const enc = await pool.revealEncryptedBalance();
  console.log(`  encrypted balance (decrypted by operator): ${enc === null ? "unknown" : fmtUsdc(enc) + " USDC"}`);

  step("verify the share ledger integrity (Ed25519 + hash chain)");
  pool.verifyLedger();
  console.log("  ✓ ledger verified — no tampering detected");

  console.log("\nDone. Ledger written to", LEDGER_PATH, "(gitignored).");
  if (!haveRealEnv) {
    console.log(
      "\nThis was a MOCK run — ledger math is real, Umbra/Solana calls were stubbed.\n" +
        "To run for real on devnet, set PACT_UMBRA_RPC_URL / PACT_UMBRA_WS_URL and the three\n" +
        "*_KEYPAIR env vars to funded devnet keypair files. See README.md.",
    );
  }
}

function banner(mode: "REAL" | "MOCK", network: UmbraNetwork): void {
  console.log("═".repeat(64));
  console.log(` pact-umbra smoke — confidential underwriting pool`);
  console.log(` mode: ${mode}${mode === "MOCK" ? " (in-memory; ledger math real, chain stubbed)" : ""}   network: ${network}`);
  console.log("═".repeat(64));
}
function step(s: string): void {
  console.log(`\n▶ ${s}`);
}
function log(x: unknown): void {
  console.log("  ", JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

main().catch((e) => {
  console.error("\nsmoke failed:", e);
  process.exit(1);
});
