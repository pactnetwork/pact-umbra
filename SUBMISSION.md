# Superteam Earn — Umbra Side Track submission

**Project:** pact-umbra — confidential underwriting pools for Pact Network
**Repo:** (this repository)
**Built with:** `@umbra-privacy/sdk@4.0.0` (encrypted balances), Solana devnet, TypeScript

---

## What we built

Pact Network is insurance for agentic payments — when an AI agent pays for an x402 API call, it can buy coverage, and if the call fails it gets refunded (principal + premium). That coverage is backed by underwriting pools: people deposit USDC, get a share, earn the premiums, and eat the losses when a covered call breaches.

The problem we went after: those pools are completely transparent on-chain. Anyone can see who's underwriting, how much they've put in, which risks they back, what the pool earns, and every payout. For an underwriter that's an open book — you can be profiled and front-run. And it cuts the other way too: an agent's coverage and claim history leaks how often it calls which APIs and how often those calls fail.

pact-umbra fixes the pool side, and it actually runs Pact's flow. The pool's capital lives in an **Umbra encrypted balance**. When an agent pays for an x402 call, pact-umbra classifies the result exactly the way `pact pay` does (`ok` / `server_error` / `network_error` / `latency_breach` / `client_error` / `payment_failed` / `tool_error`), prices it with Pact's `computeCoverage` rule (ok → premium only; the breach verdicts → premium + a refund of what the agent paid, exposure-capped; the rest → uncovered), and settles it with `settle_batch` semantics against the encrypted balance: premium-in from the agent → pool, Treasury fee fan-out (≈10%), refund pool → agent on breach. It will also POST a real `/v1/coverage/register` envelope to a Pact facilitator if you point it at one. LP deposits and the net premiums shield in; breach refunds and LP exits unshield out, exits to fresh single-use addresses so they can't be linked back. On-chain an observer sees a handful of Umbra deposit/withdraw transactions with encrypted amounts — that's it. They can't read the pool's size, its income, its payouts, the loss ratio, or who's in it. The LPs and the operator keep full books off-chain in a tamper-evident, Ed25519-signed, hash-chained share ledger.

## Why this and not something flashier

We looked hard at the obvious "private x402 payment" angle and at a dark-pool DEX. Both are weaker fits: Umbra's SDK doesn't ship confidential P2P transfer yet (it's marked WIP), the ZK mixer is too heavy to sit inline on a sub-second micropayment, and a dark pool isn't really Pact — it's a different product wearing a Pact hat. Confidential underwriting pools use the primitive Umbra *does* ship well (encrypted balances), and it's genuinely Pact: the pool is the thing that needs privacy, and Pact's on-chain footprint is almost entirely pool-side (premium-in, fee fan-out, breach refund). So this is the honest "Pact × Umbra" — and it's a mechanism Pact can actually adopt.

## What's in the repo

- `src/pact.ts` — Pact's coverage protocol: the result classifier, `computeCoverage` pricing (with the imputed-cost ceiling and hourly exposure cap), the deterministic coverage id, and the signed `/v1/coverage/register` envelope + best-effort client. Pure, no Umbra dependency.
- A `UnderwritingPool` library — `deposit`, `withdraw`, `settleCoverage` / `coverPaidCall` (run Pact's flow against the encrypted pool), low-level `recordPremium` / `payBreach`, plus `getPublicView` / `getLpView` / `getPoolState` / `verifyLedger`. The only file touching the Umbra SDK is `umbraGateway.ts` (real Umbra against devnet, or an in-memory mock).
- A `pact-umbra` CLI (`deposit` / `cover` / `withdraw` / `public` / `view` / `state` / `verify`) and a narrated `demo.sh` that runs an agent's paid x402 calls through the pool and shows the on-chain-observer view next to each LP's view.
- `scripts/smoke.ts` — full lifecycle including a tiny in-process x402 upstream the "agent" actually calls; runs against devnet if you give it funded keypairs + RPC (and optionally `PACT_FACILITATOR_URL`), mock otherwise.
- Unit tests — share/NAV/premium/loss math, ledger tamper detection, the Pact classifier + `computeCoverage` + caps + coverage id, and end-to-end `settleCoverage` / `coverPaidCall` against a mock pool — 19 tests, passing.
- `DESIGN.md` — the architecture, exactly how Pact's flow is implemented (and what's still abstracted: the `settle_batch` instruction is replaced by Umbra deposit/withdraw legs; the x402 payment leg is stubbed; exposure cap is per-call not rolling-hour), which Umbra primitives we use and which we deliberately don't, the off-chain-ledger trust assumption, and the production path (on-chain encrypted share state via Arcium MXE).

## How to run it

```bash
npm install
./demo.sh          # narrated mock walkthrough — runs anywhere
npm test           # 19 tests: ledger math, tamper detection, Pact pricing, end-to-end coverage
npm run smoke      # full lifecycle (mock; set PACT_UMBRA_* / PACT_FACILITATOR_URL to run on devnet)
```

## Honest limitations

It's a prototype. Per-LP share accounting is off-chain — the ledger is Ed25519-signed and hash-chained so the operator can't rewrite history undetected, but a malicious operator could still withhold or fork; removing that needs on-chain encrypted share state, which is the documented next step. The Pact coverage *logic* (classifier, pricing, caps, settle semantics, envelope) is faithful and tested, but the actual on-chain `settle_batch` instruction is replaced here by Umbra deposit/withdraw legs, and the per-hour exposure cap is applied per-call. The x402 *payment* leg is stubbed — that's pay.sh's job in real Pact; pact-umbra takes the call result as input (the demo's upstream does a real 402→pay→200/503, but the "pay" step just sends a placeholder header). The Umbra wiring is written against the documented SDK 4.0.0 surface and runs on devnet with funded keypairs, but isn't exercised in CI. All of this is spelled out in DESIGN.md — we'd rather you know exactly what's real.

## What integrating into Pact looks like

A Pact pool gets a "confidential" mode: its vault becomes an Umbra encrypted balance, and `settle_batch`'s premium-in and breach-refund legs become Umbra deposit/withdraw — eventually a `settle_batch_shielded` instruction with on-chain encrypted share state. LPs opt in per pool. This repo is the reference implementation of that pool-side mechanism.
