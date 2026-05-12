# Superteam Earn — Umbra Side Track submission

**Project:** pact-umbra — confidential underwriting pools for Pact Network
**Repo:** (this repository)
**Built with:** `@umbra-privacy/sdk@4.0.0` (encrypted balances), Solana devnet, TypeScript

---

## What we built

Pact Network is insurance for agentic payments — when an AI agent pays for an x402 API call, it can buy coverage, and if the call fails it gets refunded (principal + premium). That coverage is backed by underwriting pools: people deposit USDC, get a share, earn the premiums, and eat the losses when a covered call breaches.

The problem we went after: those pools are completely transparent on-chain. Anyone can see who's underwriting, how much they've put in, which risks they back, what the pool earns, and every payout. For an underwriter that's an open book — you can be profiled and front-run. And it cuts the other way too: an agent's coverage and claim history leaks how often it calls which APIs and how often those calls fail.

pact-umbra fixes the pool side. The pool's capital lives in an **Umbra encrypted balance**. LP deposits and incoming premiums shield into it; breach refunds and LP exits unshield out, with exits going to fresh single-use addresses so they can't be linked back. On-chain an observer sees a handful of Umbra deposit/withdraw transactions with encrypted amounts — that's it. They can't read the pool's size, its income, its payouts, or who's in it. The LPs and the pool operator keep full books off-chain in a tamper-evident, Ed25519-signed, hash-chained share ledger.

## Why this and not something flashier

We looked hard at the obvious "private x402 payment" angle and at a dark-pool DEX. Both are weaker fits: Umbra's SDK doesn't ship confidential P2P transfer yet (it's marked WIP), the ZK mixer is too heavy to sit inline on a sub-second micropayment, and a dark pool isn't really Pact — it's a different product wearing a Pact hat. Confidential underwriting pools use the primitive Umbra *does* ship well (encrypted balances), and it's genuinely Pact: the pool is the thing that needs privacy, and Pact's on-chain footprint is almost entirely pool-side (premium-in, fee fan-out, breach refund). So this is the honest "Pact × Umbra" — and it's a mechanism Pact can actually adopt.

## What's in the repo

- A `UnderwritingPool` library — `deposit`, `recordPremium`, `payBreach`, `withdraw`, plus `getPublicView` / `getLpView` / `getPoolState` / `verifyLedger`. The only file that touches the Umbra SDK is `umbraGateway.ts` (real Umbra against devnet, or an in-memory mock).
- A `pact-umbra` CLI and a narrated `demo.sh` that walks the whole lifecycle and shows the on-chain-observer view next to each LP's view.
- `scripts/smoke.ts` — runs the full flow; against devnet if you give it funded keypairs + RPC, in mock mode otherwise (ledger math real, chain calls stubbed and labelled).
- Unit tests for the share/NAV/premium/loss math and for ledger tamper detection (reorders, edits) — 8 tests, passing.
- `DESIGN.md` — the architecture, exactly which Umbra primitives we use and which we deliberately don't (and why), the prototype's trust assumption (off-chain operator-maintained shares; tamper-evident but not trustless), and the production path (on-chain encrypted share state via Arcium MXE).

## How to run it

```bash
npm install
./demo.sh          # narrated mock walkthrough — runs anywhere
npm test           # ledger math + tamper detection
npm run smoke      # full lifecycle (mock; set PACT_UMBRA_* env vars to run on devnet)
```

## Honest limitations

It's a prototype. Per-LP share accounting is off-chain in this version — the ledger is signed and hash-chained so the operator can't rewrite history undetected, but a malicious operator could still withhold or fork; removing that requires on-chain encrypted share state, which is the documented next step. The Umbra wiring is written against the documented SDK 4.0.0 surface and runs on devnet with funded keypairs, but isn't exercised in CI (it needs a funded devnet wallet and Umbra's hosted indexer). The premium, in the prototype, is shielded "from the pool itself" to keep the demo self-contained; in a real integration it arrives from the Pact settler/facilitator. All of this is spelled out in DESIGN.md — we'd rather you know exactly what's real.

## What integrating into Pact looks like

A Pact pool gets a "confidential" mode: its vault becomes an Umbra encrypted balance, and `settle_batch`'s premium-in and breach-refund legs become Umbra deposit/withdraw — eventually a `settle_batch_shielded` instruction with on-chain encrypted share state. LPs opt in per pool. This repo is the reference implementation of that pool-side mechanism.
