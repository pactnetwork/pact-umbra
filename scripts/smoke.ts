/**
 * Smoke flow for pact-umbra — runs Pact's coverage flow against a confidential pool.
 *
 *   1. two LPs (alice, bob) deposit capital → shielded into the pool's Umbra encrypted balance
 *   2. a tiny in-process x402 upstream is started; an "agent" makes four paid calls:
 *        • a 200          → verdict ok            → premium accrues to LPs (Treasury takes its bps)
 *        • a 503          → verdict server_error  → breach: pool refunds the agent what it paid
 *        • a slow 200     → verdict latency_breach→ breach: refund again
 *        • a 404          → verdict client_error  → uncovered: pool does nothing
 *      Each settles through Pact's classifier + computeCoverage + settle_batch semantics
 *      (premium-in agent→pool, fee fan-out pool→Treasury, refund pool→agent on breach).
 *   3. print the on-chain-observer view next to each LP's view
 *   4. LPs withdraw (to fresh, unlinkable addresses) → pool state → verify the ledger
 *
 * Modes:
 *   REAL — set PACT_UMBRA_RPC_URL, PACT_UMBRA_WS_URL, PACT_UMBRA_POOL_KEYPAIR,
 *          PACT_UMBRA_LP_ALICE_KEYPAIR, PACT_UMBRA_LP_BOB_KEYPAIR, PACT_UMBRA_AGENT_KEYPAIR
 *          (paths to funded devnet keypair JSON). Optional: PACT_UMBRA_NETWORK (default "devnet"),
 *          PACT_UMBRA_USDC_MINT, PACT_UMBRA_INDEXER, PACT_FACILITATOR_URL (registers each call
 *          with a real Pact facilitator — best-effort).
 *   MOCK — otherwise: in-memory. The ledger math + Pact pricing are real; the Umbra/Solana
 *          calls and the x402 *payment* leg are stubbed (the payment leg is pay.sh's job in
 *          real Pact). Stubbed Umbra actions are logged as [MOCK].
 *
 * Run: `npm run smoke`
 */

import { existsSync, unlinkSync } from "node:fs";
import http from "node:http";
import { UnderwritingPool } from "../src/UnderwritingPool.js";
import { generateFreshKeypair } from "../src/keys.js";
import { demoPoolConfig } from "../src/pact.js";
import { fmtUsdc, parseUsdc, shortAddr } from "../src/format.js";
import type { CallResult } from "../src/pact.js";
import type { UmbraNetwork, Underwriter } from "../src/types.js";

const DEVNET_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const LEDGER_PATH = "./pool-ledger.smoke.json";
const PER_CALL_PAID = parseUsdc("0.05"); // what the agent pays the upstream per call (the at-risk amount)
const LATENCY_BUDGET_MS = 800;

// ── tiny in-process x402-ish upstream ───────────────────────────────────────
function startUpstream(): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://localhost");
      const fail = u.searchParams.get("fail") ?? "ok";
      if (!req.headers["x-payment"]) {
        res.writeHead(402, { "content-type": "application/json", "x-accepts-payment": "solana-usdc" });
        res.end(JSON.stringify({ error: "payment required", price: "0.05 USDC" }));
        return;
      }
      const respond = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (fail === "503") return respond(503, { error: "upstream exploded" });
      if (fail === "404") return respond(404, { error: "no such resource" });
      if (fail === "slow") return void setTimeout(() => respond(200, { data: "ok (but slow)" }), LATENCY_BUDGET_MS + 400);
      return respond(200, { data: "here is your data" });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) });
    });
  });
}

/** The "agent": does the x402 dance (payment leg stubbed — pay.sh's job in real Pact). */
async function paidCall(base: string, kind: "ok" | "503" | "404" | "slow"): Promise<CallResult & { resource: string; paymentSignature?: string }> {
  const resource = `${base}/data?fail=${kind}`;
  const t0 = Date.now();
  try {
    let res = await fetch(resource);
    let paymentSignature: string | undefined;
    if (res.status === 402) {
      paymentSignature = "stubpay-" + Math.random().toString(16).slice(2, 12); // pay.sh would sign a real X-PAYMENT here
      res = await fetch(resource, { headers: { "x-payment": paymentSignature } });
    }
    return { httpStatus: res.status, latencyMs: Date.now() - t0, paymentOk: true, resource, ...(paymentSignature ? { paymentSignature } : {}) };
  } catch {
    return { latencyMs: Date.now() - t0, paymentOk: true, resource }; // httpStatus undefined → network_error
  }
}

function envSecret(name: string): string | Uint8Array {
  const p = process.env[name];
  return p ?? generateFreshKeypair().seed;
}

async function main(): Promise<void> {
  const haveRealEnv =
    !!process.env.PACT_UMBRA_RPC_URL &&
    !!process.env.PACT_UMBRA_WS_URL &&
    !!process.env.PACT_UMBRA_POOL_KEYPAIR &&
    !!process.env.PACT_UMBRA_LP_ALICE_KEYPAIR &&
    !!process.env.PACT_UMBRA_LP_BOB_KEYPAIR;
  const network = (process.env.PACT_UMBRA_NETWORK as UmbraNetwork | undefined) ?? "devnet";
  const usdcMint = process.env.PACT_UMBRA_USDC_MINT ?? DEVNET_USDC;
  const facilitatorUrl = process.env.PACT_FACILITATOR_URL;

  const poolSecret = process.env.PACT_UMBRA_POOL_KEYPAIR ?? generateFreshKeypair().seed;
  const aliceSecret = envSecret("PACT_UMBRA_LP_ALICE_KEYPAIR");
  const bobSecret = envSecret("PACT_UMBRA_LP_BOB_KEYPAIR");
  const agentSecret = envSecret("PACT_UMBRA_AGENT_KEYPAIR");
  const treasury = generateFreshKeypair().address;

  if (existsSync(LEDGER_PATH)) unlinkSync(LEDGER_PATH);

  console.log("═".repeat(72));
  console.log(" pact-umbra smoke — Pact's coverage flow on a confidential underwriting pool");
  console.log(` mode: ${haveRealEnv ? "REAL" : "MOCK (in-memory; ledger math + Pact pricing real, chain & x402-pay stubbed)"}   network: ${network}`);
  if (facilitatorUrl) console.log(` real facilitator: ${facilitatorUrl} (best-effort registration)`);
  console.log("═".repeat(72));

  const pool = await UnderwritingPool.create({
    network,
    rpcUrl: process.env.PACT_UMBRA_RPC_URL ?? "http://localhost:8899",
    rpcSubscriptionsUrl: process.env.PACT_UMBRA_WS_URL ?? "ws://localhost:8900",
    ...(process.env.PACT_UMBRA_INDEXER ? { indexerApiEndpoint: process.env.PACT_UMBRA_INDEXER } : {}),
    poolSecret,
    usdcMint,
    poolConfig: demoPoolConfig(treasury),
    ...(facilitatorUrl ? { facilitatorUrl } : {}),
    ledgerPath: LEDGER_PATH,
    mock: !haveRealEnv,
  });
  console.log(`\nPool ${pool.address}  (mode ${pool.mode})  endpoint "${pool.poolConfig.endpointSlug}"  flat premium ${fmtUsdc(pool.poolConfig.flatPremiumBaseUnits)} USDC  treasury ${shortAddr(treasury)} (${pool.poolConfig.feeRecipients[0]!.bps} bps)\n`);

  const alice: Underwriter = { label: "alice", secret: aliceSecret };
  const bob: Underwriter = { label: "bob", secret: bobSecret };

  step("alice deposits 1000 USDC; bob deposits 3000 USDC");
  log(await pool.deposit(alice, parseUsdc("1000")));
  log(await pool.deposit(bob, parseUsdc("3000")));
  console.log("  → pool NAV 4000 USDC; alice 25%, bob 75% — none of this visible on-chain.\n");

  const up = await startUpstream();
  try {
    for (const [n, kind, note] of [
      ["call-1", "ok", "200 OK → verdict ok → premium accrues to LPs"],
      ["call-2", "503", "503 → verdict server_error → BREACH: pool refunds the agent what it paid"],
      ["call-3", "slow", "slow 200 → verdict latency_breach → BREACH: refund again"],
      ["call-4", "404", "404 → verdict client_error → UNCOVERED: pool does nothing"],
    ] as const) {
      const r = await paidCall(up.url, kind);
      step(`agent makes a paid x402 call (${kind}) and pays ${fmtUsdc(PER_CALL_PAID)} USDC — ${note}`);
      const res = await pool.coverPaidCall({
        callId: n,
        agentSecret,
        amountPaidBaseUnits: PER_CALL_PAID,
        result: { paymentOk: r.paymentOk, ...(r.httpStatus !== undefined ? { httpStatus: r.httpStatus } : {}), ...(r.latencyMs !== undefined ? { latencyMs: r.latencyMs } : {}) },
        latencyBudgetMs: LATENCY_BUDGET_MS,
        resource: r.resource,
        ...(r.paymentSignature ? { paymentSignature: r.paymentSignature } : {}),
      });
      console.log(
        `   verdict=${res.verdict} settled=${res.settled} coverageId=${res.coverageId.slice(0, 13)}…` +
          (res.settled ? ` premium=${fmtUsdc(res.coverage.premiumBaseUnits)} netToPool=${fmtUsdc(res.coverage.netToPoolBaseUnits)} refund=${fmtUsdc(res.coverage.refundBaseUnits)}${res.coverage.refundClamped ? " (clamped)" : ""}` : "") +
          (res.facilitator !== undefined ? ` facilitator=${res.facilitator ? JSON.stringify(res.facilitator) : "(unreachable)"}` : ""),
      );
    }
  } finally {
    await up.close();
  }

  hr("PUBLIC / ON-CHAIN OBSERVER VIEW");
  const pv = pool.getPublicView();
  console.log(`  pool ${pv.poolPubkey} (${pv.network}) — umbra deposit txs: ${pv.umbraDepositTxs}  withdraw txs: ${pv.umbraWithdrawTxs}`);
  console.log(`  encryptedBalance: ${pv.encryptedBalance}  membership: ${pv.membership}  cashflows: ${pv.cashflows}`);
  for (const x of pv.notes) console.log(`    • ${x}`);

  for (const label of ["alice", "bob"]) {
    const v = pool.getLpView(label);
    hr(`LP VIEW — ${label} (only ${label} + the pool operator can compute this)`);
    console.log(`  pubkey ${v.pubkey}  shares ${v.shares}`);
    console.log(`  net principal in pool: ${fmtUsdc(v.principalIn)} USDC   net premium (after socialized losses): ${fmtUsdc(v.netPremium)} USDC`);
    console.log(`  current redeemable value: ${fmtUsdc(v.currentValue)} USDC`);
    console.log(`  events: ${v.history.map((e) => `${e.kind}(${fmtUsdc(BigInt(e.amount))})`).join(", ")}`);
  }

  step("alice withdraws (to a fresh, unlinkable address); then bob withdraws");
  log(await pool.withdraw(alice));
  log(await pool.withdraw(bob));

  hr("POOL STATE");
  const ps = pool.getPoolState();
  console.log(`  NAV (ledger): ${fmtUsdc(ps.ledgerNav)} USDC   on-chain NAV: ${ps.encryptedNav}`);
  console.log(`  total shares: ${ps.totalShares}   active LPs: ${ps.lpCount}`);
  console.log(`  lifetime net premium to pool: ${fmtUsdc(ps.totalPremiumIn)} USDC   lifetime breach refunds out: ${fmtUsdc(ps.totalBreachOut)} USDC`);
  const enc = await pool.revealEncryptedBalance();
  console.log(`  encrypted balance (operator-decrypted): ${enc === null ? "unknown" : fmtUsdc(enc) + " USDC"}`);

  step("verify the share ledger integrity (Ed25519 + hash chain)");
  pool.verifyLedger();
  console.log("  ✓ ledger verified — no tampering detected");

  console.log("\nDone. Ledger at", LEDGER_PATH, "(gitignored).");
  if (!haveRealEnv) {
    console.log(
      "\nMOCK run — ledger math + Pact coverage pricing are real; Umbra/Solana calls and the x402\n" +
        "payment leg were stubbed. For the real thing on devnet, set PACT_UMBRA_RPC_URL / PACT_UMBRA_WS_URL\n" +
        "and the *_KEYPAIR env vars (and optionally PACT_FACILITATOR_URL). See README.md.",
    );
  }
}

function step(s: string): void {
  console.log(`\n▶ ${s}`);
}
function hr(title: string): void {
  console.log("\n" + "─".repeat(72) + `\n${title}\n` + "─".repeat(72));
}
function log(x: unknown): void {
  console.log("  ", JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

main().catch((e) => {
  console.error("\nsmoke failed:", e);
  process.exit(1);
});
