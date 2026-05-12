#!/usr/bin/env node
/**
 * pact-umbra CLI — drive a confidential underwriting pool from the shell.
 *
 * State lives in two files (paths configurable):
 *   - pact-umbra.config.json : pool keypair, network/RPC, demo LP keypairs, mode
 *   - pool-ledger.json       : the tamper-evident signed share ledger
 *
 * Commands:
 *   init [--real]                       create config + a pool keypair (+ demo LPs alice/bob)
 *   deposit <lp> <usdc>                 LP deposits capital
 *   premium <usdc> [--id <coverageId>]  record a coverage-sale premium
 *   breach  <usdc> [--to <addr>] [--id <coverageId>]   pay a breach refund out
 *   withdraw <lp> [--to-own]            LP exits (to a fresh address unless --to-own)
 *   public                              print the on-chain observer view
 *   view <lp>                           print an LP's full position
 *   state                               print pool state
 *   verify                              verify the ledger integrity
 *
 * `--config <path>` overrides the config file; `--ledger <path>` overrides the ledger path.
 *
 * For a guided narration, see ./demo.sh, or just `npm run smoke`.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { UnderwritingPool } from "./UnderwritingPool.js";
import { generateFreshKeypair, loadKeypair } from "./keys.js";
import { demoPoolConfig, type CallResult } from "./pact.js";
import { fmtUsdc, parseUsdc, shortAddr } from "./format.js";
import type { UmbraNetwork, Underwriter } from "./types.js";

const DEVNET_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

interface CliConfig {
  network: UmbraNetwork;
  rpcUrl: string;
  rpcSubscriptionsUrl: string;
  indexerApiEndpoint?: string;
  facilitatorUrl?: string;
  projectId?: string;
  usdcMint: string;
  ledgerPath: string;
  mock: boolean;
  poolSeed: number[];
  /** Treasury identity (fee recipient); used to build the demo pool config deterministically. */
  treasurySeed: number[];
  /** A demo "agent" identity used by the `cover` command. */
  agentSeed: number[];
  lps: Record<string, number[]>;
}

function parseArgs(argv: string[]): { cmd: string; pos: string[]; flags: Record<string, string | boolean> } {
  const [cmd, ...rest] = argv;
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { cmd: cmd ?? "", pos, flags };
}

function configPath(flags: Record<string, string | boolean>): string {
  return typeof flags.config === "string" ? flags.config : "./pact-umbra.config.json";
}
function loadConfig(flags: Record<string, string | boolean>): CliConfig {
  const p = configPath(flags);
  if (!existsSync(p)) {
    throw new Error(`no config at ${p} — run "pact-umbra init" first`);
  }
  const cfg = JSON.parse(readFileSync(p, "utf8")) as CliConfig;
  if (typeof flags.ledger === "string") cfg.ledgerPath = flags.ledger;
  return cfg;
}

async function poolFromConfig(cfg: CliConfig): Promise<UnderwritingPool> {
  const treasury = loadKeypair(Uint8Array.from(cfg.treasurySeed)).address;
  return UnderwritingPool.create({
    network: cfg.network,
    rpcUrl: cfg.rpcUrl,
    rpcSubscriptionsUrl: cfg.rpcSubscriptionsUrl,
    ...(cfg.indexerApiEndpoint ? { indexerApiEndpoint: cfg.indexerApiEndpoint } : {}),
    ...(cfg.facilitatorUrl ? { facilitatorUrl: cfg.facilitatorUrl } : {}),
    ...(cfg.projectId ? { projectId: cfg.projectId } : {}),
    poolSecret: Uint8Array.from(cfg.poolSeed),
    usdcMint: cfg.usdcMint,
    poolConfig: demoPoolConfig(treasury),
    ledgerPath: cfg.ledgerPath,
    mock: cfg.mock,
  });
}

function lpFromConfig(cfg: CliConfig, label: string): Underwriter {
  const seed = cfg.lps[label];
  if (!seed) throw new Error(`unknown LP "${label}" — known: ${Object.keys(cfg.lps).join(", ") || "(none)"}`);
  return { label, secret: Uint8Array.from(seed) };
}

function jlog(x: unknown): void {
  console.log(JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
}

async function main(): Promise<void> {
  const { cmd, pos, flags } = parseArgs(process.argv.slice(2));

  switch (cmd) {
    case "init": {
      const p = configPath(flags);
      if (existsSync(p) && !flags.force) throw new Error(`${p} already exists — pass --force to overwrite`);
      const pool = generateFreshKeypair();
      const treasury = generateFreshKeypair();
      const agent = generateFreshKeypair();
      const real = flags.real === true;
      const cfg: CliConfig = {
        network: (typeof flags.network === "string" ? (flags.network as UmbraNetwork) : "devnet"),
        rpcUrl: typeof flags.rpc === "string" ? flags.rpc : "http://localhost:8899",
        rpcSubscriptionsUrl: typeof flags.ws === "string" ? flags.ws : "ws://localhost:8900",
        ...(typeof flags.facilitator === "string" ? { facilitatorUrl: flags.facilitator } : {}),
        ...(typeof flags.project === "string" ? { projectId: flags.project } : {}),
        usdcMint: typeof flags["usdc-mint"] === "string" ? (flags["usdc-mint"] as string) : DEVNET_USDC,
        ledgerPath: typeof flags.ledger === "string" ? flags.ledger : "./pool-ledger.json",
        mock: !real,
        poolSeed: Array.from(pool.seed),
        treasurySeed: Array.from(treasury.seed),
        agentSeed: Array.from(agent.seed),
        lps: {
          alice: Array.from(generateFreshKeypair().seed),
          bob: Array.from(generateFreshKeypair().seed),
        },
      };
      writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
      const pc = demoPoolConfig(treasury.address);
      console.log(`wrote ${p}`);
      console.log(`pool address: ${pool.address}`);
      console.log(`mode: ${cfg.mock ? "mock (in-memory)" : "real (" + cfg.network + ")"}`);
      console.log(`pact pool: endpoint "${pc.endpointSlug}"  flat premium ${fmtUsdc(pc.flatPremiumBaseUnits)} USDC  treasury ${treasury.address} (${pc.feeRecipients[0]!.bps} bps)`);
      console.log(`demo agent: ${agent.address}`);
      console.log(`demo LPs: alice=${loadKeypair(Uint8Array.from(cfg.lps.alice!)).address} bob=${loadKeypair(Uint8Array.from(cfg.lps.bob!)).address}`);
      if (cfg.facilitatorUrl) console.log(`facilitator: ${cfg.facilitatorUrl} (cover will best-effort POST /v1/coverage/register)`);
      if (!cfg.mock) console.log("NOTE: fund the pool + LP + agent keypairs with SOL and USDC before use.");
      return;
    }

    case "deposit": {
      const [lpLabel, amt] = pos;
      if (!lpLabel || !amt) throw new Error("usage: pact-umbra deposit <lp> <usdc>");
      const cfg = loadConfig(flags);
      const pool = await poolFromConfig(cfg);
      jlog(await pool.deposit(lpFromConfig(cfg, lpLabel), parseUsdc(amt)));
      return;
    }

    case "premium": {
      const [amt] = pos;
      if (!amt) throw new Error("usage: pact-umbra premium <usdc> [--id <coverageId>]");
      const cfg = loadConfig(flags);
      const pool = await poolFromConfig(cfg);
      const meta = typeof flags.id === "string" ? { coverageId: flags.id } : undefined;
      jlog(await pool.recordPremium(parseUsdc(amt), meta));
      return;
    }

    case "breach": {
      const [amt] = pos;
      if (!amt) throw new Error("usage: pact-umbra breach <usdc> [--to <addr>] [--id <coverageId>]");
      const cfg = loadConfig(flags);
      const pool = await poolFromConfig(cfg);
      const to = typeof flags.to === "string" ? flags.to : generateFreshKeypair().address;
      const meta = typeof flags.id === "string" ? { coverageId: flags.id } : undefined;
      const r = await pool.payBreach(to, parseUsdc(amt), meta);
      console.log(`refunded ${fmtUsdc(r.amount)} USDC to ${shortAddr(r.to)}`);
      jlog(r);
      return;
    }

    case "cover": {
      const [amt] = pos;
      if (!amt) {
        throw new Error(
          "usage: pact-umbra cover <amount-paid-usdc> [--status <code>] [--slow] [--network] [--payment-failed]\n" +
            "                          [--budget <ms>] [--resource <url>] [--payee <addr>] [--id <callId>] [--sig <paymentSig>]",
        );
      }
      const cfg = loadConfig(flags);
      const pool = await poolFromConfig(cfg);
      const status = typeof flags.status === "string" ? Number(flags.status) : 200;
      const budget = typeof flags.budget === "string" ? Number(flags.budget) : 800;
      const slow = flags.slow === true;
      const result: CallResult =
        flags.network === true
          ? { paymentOk: true } // httpStatus undefined → network_error
          : { paymentOk: flags["payment-failed"] !== true, httpStatus: status, latencyMs: slow ? budget + 250 : 45 };
      const callId = typeof flags.id === "string" ? flags.id : `cli-${Date.now()}`;
      const res = await pool.coverPaidCall({
        callId,
        agentSecret: Uint8Array.from(cfg.agentSeed),
        amountPaidBaseUnits: parseUsdc(amt),
        result,
        latencyBudgetMs: budget,
        ...(typeof flags.resource === "string" ? { resource: flags.resource } : {}),
        ...(typeof flags.payee === "string" ? { payee: flags.payee } : {}),
        paymentSignature: typeof flags.sig === "string" ? flags.sig : `stubpay-${callId}`,
      });
      console.log(`verdict=${res.verdict}  settled=${res.settled}  coverageId=${res.coverageId}`);
      if (res.settled) {
        console.log(
          `  premium=${fmtUsdc(res.coverage.premiumBaseUnits)} USDC  netToPool=${fmtUsdc(res.coverage.netToPoolBaseUnits)} USDC  ` +
            `refund=${fmtUsdc(res.coverage.refundBaseUnits)} USDC${res.coverage.refundClamped ? " (clamped)" : ""}  ` +
            `fees=[${res.coverage.fees.map((f) => `${f.label}:${fmtUsdc(f.amountBaseUnits)}`).join(", ")}]`,
        );
      } else {
        console.log(`  uncovered — pool does nothing (no premium, no event, no on-chain effect).`);
      }
      if (res.facilitator !== undefined) {
        console.log(`  facilitator: ${res.facilitator ? JSON.stringify(res.facilitator) : "(unreachable — best-effort, ignored)"}`);
      }
      return;
    }

    case "withdraw": {
      const [lpLabel] = pos;
      if (!lpLabel) throw new Error("usage: pact-umbra withdraw <lp> [--to-own]");
      const cfg = loadConfig(flags);
      const pool = await poolFromConfig(cfg);
      jlog(await pool.withdraw(lpFromConfig(cfg, lpLabel), { toFreshAddress: flags["to-own"] !== true }));
      return;
    }

    case "public": {
      const cfg = loadConfig(flags);
      const pool = await poolFromConfig(cfg);
      const pv = pool.getPublicView();
      console.log(`pool ${pv.poolPubkey} (${pv.network}) — what an on-chain observer sees:`);
      console.log(`  umbra deposit txs: ${pv.umbraDepositTxs}   umbra withdraw txs: ${pv.umbraWithdrawTxs}`);
      console.log(`  encrypted balance: ${pv.encryptedBalance}   membership: ${pv.membership}   cashflows: ${pv.cashflows}`);
      for (const n of pv.notes) console.log(`  • ${n}`);
      return;
    }

    case "view": {
      const [lpLabel] = pos;
      if (!lpLabel) throw new Error("usage: pact-umbra view <lp>");
      const cfg = loadConfig(flags);
      const pool = await poolFromConfig(cfg);
      const v = pool.getLpView(lpLabel);
      console.log(`LP ${v.label} (${v.pubkey}):`);
      console.log(`  shares: ${v.shares}`);
      console.log(`  net principal in: ${fmtUsdc(v.principalIn)} USDC`);
      console.log(`  net premium: ${fmtUsdc(v.netPremium)} USDC`);
      console.log(`  redeemable value: ${fmtUsdc(v.currentValue)} USDC`);
      console.log(`  history: ${v.history.map((e) => `${e.kind}(${fmtUsdc(BigInt(e.amount))})`).join(", ")}`);
      return;
    }

    case "state": {
      const cfg = loadConfig(flags);
      const pool = await poolFromConfig(cfg);
      const ps = pool.getPoolState();
      console.log(`pool ${ps.poolPubkey} (${ps.network}) mode=${pool.mode}`);
      console.log(`  NAV (ledger): ${fmtUsdc(ps.ledgerNav)} USDC   on-chain NAV: ${ps.encryptedNav}`);
      console.log(`  total shares: ${ps.totalShares}   active LPs: ${ps.lpCount}`);
      console.log(`  lifetime premium in: ${fmtUsdc(ps.totalPremiumIn)} USDC   lifetime breach out: ${fmtUsdc(ps.totalBreachOut)} USDC`);
      const enc = await pool.revealEncryptedBalance();
      console.log(`  encrypted balance (operator-decrypted): ${enc === null ? "unknown" : fmtUsdc(enc) + " USDC"}`);
      return;
    }

    case "verify": {
      const cfg = loadConfig(flags);
      const pool = await poolFromConfig(cfg);
      pool.verifyLedger();
      console.log("✓ ledger verified — Ed25519 signature + hash chain intact");
      return;
    }

    case "":
    case "help":
    case "--help":
    case "-h": {
      console.log(usage());
      return;
    }

    default:
      throw new Error(`unknown command "${cmd}"\n\n${usage()}`);
  }
}

function usage(): string {
  return [
    "pact-umbra — confidential underwriting pools for Pact Network (on Umbra Privacy)",
    "",
    "  pact-umbra init [--real] [--network devnet] [--rpc URL] [--ws URL] [--facilitator URL] [--project ID]",
    "  pact-umbra deposit <lp> <usdc>",
    "  pact-umbra cover <amount-paid-usdc> [--status <code>] [--slow] [--network] [--payment-failed]",
    "                  [--budget <ms>] [--resource <url>] [--payee <addr>] [--id <callId>]",
    "                  # runs Pact's classifier + computeCoverage + settle_batch semantics against the pool",
    "  pact-umbra withdraw <lp> [--to-own]",
    "  pact-umbra public | view <lp> | state | verify",
    "  pact-umbra premium <usdc> | breach <usdc> [--to <addr>]   # low-level pool ops (prefer `cover`)",
    "",
    "  global: --config <path>  --ledger <path>",
    "",
    "Quick demo: ./demo.sh   (or: npm run smoke)",
  ].join("\n");
}

main().catch((e) => {
  console.error("error:", e instanceof Error ? e.message : e);
  process.exit(1);
});
