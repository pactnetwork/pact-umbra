# pact-umbra

**Confidential underwriting pools for [Pact Network](https://pactnetwork.io), built on [Umbra Privacy](https://docs.umbraprivacy.com).** Submission for the Superteam Earn *Umbra Side Track*.

Pact is insurance/refund rails for agentic (x402) payments — its capital comes from underwriting pools where LPs deposit USDC, coverage sales pay premiums in, and breaches pay refunds out. Today that's all public on-chain: who underwrites, how much, which pool, premium income, payouts. `pact-umbra` holds the pool's capital as an **Umbra encrypted balance** so amounts and cashflows are hidden — on-chain you see a few Umbra deposit/withdraw transactions with encrypted amounts; off-chain the pool keeps a tamper-evident signed share ledger. An observer can't tell who underwrites, how much, which risks they back, or how the pool is doing. The LPs and the operator can.

This is a **standalone reference prototype** — it does not modify Pact's on-chain program. See [`DESIGN.md`](./DESIGN.md) for the architecture, the exact Umbra primitives used, and an honest list of what's real vs prototype-grade (notably: per-LP share accounting is off-chain in this prototype; the production path puts it on-chain as encrypted state).

## Quick start (mock mode — runs anywhere)

```bash
npm install
npm run smoke      # full lifecycle: deposits → premium → breach → withdrawals → views
# or, narrated:
./demo.sh
```

Mock mode runs entirely in-memory: **the ledger math is real**; the Umbra/Solana calls are stubbed and printed as `[MOCK]`.

You can also drive it step by step:

```bash
npx tsx src/cli.ts init --force          # writes pact-umbra.config.json (mock) + a pool keypair + demo LPs
npx tsx src/cli.ts deposit alice 1000
npx tsx src/cli.ts deposit bob 3000
npx tsx src/cli.ts premium 200 --id cov-1
npx tsx src/cli.ts breach 120 --id cov-7
npx tsx src/cli.ts public                # what an on-chain observer sees (≈ nothing)
npx tsx src/cli.ts view alice            # what alice can compute (full P&L)
npx tsx src/cli.ts withdraw alice        # exits to a fresh, unlinkable address
npx tsx src/cli.ts state
npx tsx src/cli.ts verify                # Ed25519 + hash-chain integrity check
```

## Running for real on devnet

You need three funded devnet keypairs (SOL for fees + devnet USDC for capital) and an RPC endpoint with WebSocket support:

```bash
export PACT_UMBRA_RPC_URL="https://api.devnet.solana.com"          # or your provider
export PACT_UMBRA_WS_URL="wss://api.devnet.solana.com"
export PACT_UMBRA_POOL_KEYPAIR=./keys/pool.json                    # solana-keygen new -o keys/pool.json
export PACT_UMBRA_LP_ALICE_KEYPAIR=./keys/alice.json
export PACT_UMBRA_LP_BOB_KEYPAIR=./keys/bob.json
# optional:
export PACT_UMBRA_NETWORK=devnet                                   # default
export PACT_UMBRA_USDC_MINT=4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU  # devnet USDC (default)
export PACT_UMBRA_INDEXER=https://utxo-indexer.api-devnet.umbraprivacy.com  # default for devnet
export PACT_UMBRA_AGENT_ADDRESS=...                                # breach-refund destination; default: a fresh address

npm run smoke    # now runs against devnet — it will register the pool's Umbra user, shield, unshield, etc.
```

Fund devnet SOL with `solana airdrop 2 <pubkey> --url devnet`; get devnet USDC from a faucet for that mint, or mint your own and pass it via `PACT_UMBRA_USDC_MINT`.

The same env vars work for the CLI: `npx tsx src/cli.ts init --real --rpc "$PACT_UMBRA_RPC_URL" --ws "$PACT_UMBRA_WS_URL"` writes a real-mode config (you'll then point its `poolSeed`/`lps` at your funded keypairs, or just use `npm run smoke` which reads the env vars directly).

## Scripts

| command | what |
| --- | --- |
| `npm run smoke` | full lifecycle demo (mock unless real-mode env vars are set) |
| `./demo.sh` | narrated mock run, screen-record-friendly |
| `npm test` | ledger math + tamper-detection unit tests |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | compile to `dist/` |
| `npx tsx src/cli.ts help` | CLI usage |

## Library API

```ts
import { UnderwritingPool, parseUsdc } from "pact-umbra"; // (after build; or import from "./src/index.ts" in-repo)

const pool = await UnderwritingPool.create({
  network: "devnet",
  rpcUrl, rpcSubscriptionsUrl,
  poolSecret: "./keys/pool.json",          // path | 32-byte seed | 64-byte secret
  usdcMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  // mock: true,                            // omit to auto-detect; true = in-memory
});

await pool.deposit({ label: "alice", secret: "./keys/alice.json" }, parseUsdc("1000"));
await pool.recordPremium(parseUsdc("200"), { coverageId: "cov-1" });
await pool.payBreach(agentUsdcAddress, parseUsdc("120"), { coverageId: "cov-7" });
await pool.withdraw({ label: "alice", secret: "./keys/alice.json" }); // → fresh address

pool.getPublicView();   // what an on-chain observer can see
pool.getLpView("alice"); // full position (only the LP / operator can compute this)
pool.getPoolState();
pool.verifyLedger();    // throws on tampering
```

## Status

Prototype. Ledger math + tamper-evident signing are real and tested. The Umbra SDK wiring is written against the documented `@umbra-privacy/sdk@4.0.0` surface and runs against devnet with funded keypairs, but isn't exercised in CI. Per-LP share accounting is off-chain in this prototype (tamper-evident, but trusts the operator not to withhold/fork) — the production path is on-chain encrypted share state. Full details, including which Umbra primitives are and aren't used and why, are in [`DESIGN.md`](./DESIGN.md).

## License

MIT.
