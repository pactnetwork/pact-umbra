# pact-umbra — design notes

## The idea in one paragraph

[Pact Network](https://pactnetwork.io) is insurance/refund rails for agentic (x402) payments — "chargebacks for x402." Its capital comes from **underwriting pools**: liquidity providers (LPs) deposit USDC and get a share; when an agent buys coverage on an API call, a flat premium flows into the pool; if the covered call breaches (fails), the pool refunds the agent (principal + premium); otherwise the premium accrues to LPs (minus protocol/affiliate fees). In Pact today, **all of that is public on-chain** — anyone can see who underwrites, how much, which pool, the premium income, and the payouts. That's a real problem: underwriters can be profiled and front-run, and an agent's coverage/claim history leaks its API usage and failure rate. `pact-umbra` makes the pool's **capital and cashflows confidential** by holding the pool's USDC as an [Umbra Privacy](https://docs.umbraprivacy.com) **encrypted balance**.

This repo is a **standalone reference prototype** for the Superteam Earn *Umbra Side Track*. It does **not** modify Pact's on-chain program — it shows the mechanism end-to-end so the design can be folded into Pact later.

## What Umbra primitives we use (and which we don't)

We use only the **stable** slice of `@umbra-privacy/sdk@4.0.0`:

- **Confidential-only user registration** (`getUserRegistrationFunction`, `{ confidential: true, anonymous: false }`). We deliberately do *not* register `anonymous: true`, because that path requires a ZK prover dependency (`IZkProverForUserRegistration`) and we want this to run with zero extra proving infrastructure.
- **Direct public↔encrypted balance deposit/withdraw** (`getPublicBalanceToEncryptedBalanceDirectDepositorFunction`, `getEncryptedBalanceToPublicBalanceDirectWithdrawerFunction`). LPs *shield* USDC into the pool's encrypted balance; the pool *unshields* to pay breach refunds and LP exits.
- **Encrypted balance query** (`getEncryptedBalanceQuerierFunction`) — so the pool operator can decrypt and reconcile the pool's balance against the ledger.

We **do not** use:

- The **ZK mixer / claimable-UTXO flows**. They're shipped, but they're heavy: they need the browser/native ZK prover package (downloads zkeys), Umbra's hosted indexer + relayer, and a two-phase async MPC callback. Overkill for this prototype, and not needed to demonstrate the privacy property. (A future "unlinkable LP exit via mixer" is noted under *Future work*.)
- **Confidential P2P transfer.** As of SDK 4.0.0 this isn't shipped — the docs mark it "work in progress" even though the on-chain program supports it. If it ships, it would let premiums and refunds move *between* encrypted balances without ever touching a public balance, which is strictly better than the shield→public→unshield pattern we use today.

Network: the prototype targets **devnet** (Umbra resolves program IDs / ALTs / Arcium cluster from the `network: "devnet"` string; devnet program ID `DSuKkyqGVGgo4QtPABfxKJKygUDACbUhirnuv63mEpAJ`, devnet UTXO indexer `https://utxo-indexer.api-devnet.umbraprivacy.com`). `mainnet` and `localnet` are accepted by the config too.

## Architecture

```
                         ┌──────────────────────────────┐
   LP "alice" ──shield──▶ │  Umbra encrypted balance     │ ◀──shield── coverage premium
   LP "bob"   ──shield──▶ │  owned by the POOL identity  │
                          │  (amount hidden on-chain)    │
   breach refund ◀─unshield┤                              ├─unshield──▶ LP exit (→ fresh addr)
   (→ covered agent ATA)   └──────────────┬───────────────┘
                                          │
                       ┌──────────────────┴───────────────────┐
                       │  PoolLedger (off-chain, Ed25519-signed,│
                       │  hash-chained): per-LP shares, NAV,    │
                       │  premium accrual, loss socialization   │
                       └────────────────────────────────────────┘
```

- `src/keys.ts` — keypair loading + Ed25519 sign/verify (Node `crypto`), base58 (`bs58`), fresh-keypair generation for unlinkable withdrawal destinations.
- `src/umbraGateway.ts` — the only file that touches `@umbra-privacy/sdk`. `UmbraGateway` interface with `RealUmbraGateway` (dynamic `import()` of the SDK, typed loosely at this seam on purpose) and `MockUmbraGateway` (in-memory; logs `[MOCK]`).
- `src/ledger.ts` — the share ledger (see *Trust assumption* below).
- `src/UnderwritingPool.ts` — orchestration: `create`, `deposit`, `recordPremium`, `payBreach`, `withdraw`, `getPublicView`, `getLpView`, `getPoolState`, `revealEncryptedBalance`, `verifyLedger`.
- `src/cli.ts` — `pact-umbra` CLI. `scripts/smoke.ts` — full lifecycle. `demo.sh` — narrated mock run.

### Share/NAV accounting

All integer math on USDC base units (6 decimals):

- First deposit of `a` mints `a` shares (1 share = 1 base unit at genesis).
- Later deposit of `a` into a pool with NAV `n`, `S` shares → mints `floor(a · S / n)` shares (if `n = 0` it mints `a` shares — pool was empty).
- A premium of `a` raises NAV by `a`, mints no shares → accrues pro-rata.
- A breach payout of `a` lowers NAV by `a` (floored at 0), burns no shares → loss socialized pro-rata.
- An LP exit burns *all* that LP's shares and pays `floor(shares_lp · NAV / S)`; NAV and `S` drop accordingly.

NAV and `totalShares` are always recomputed from the signed event log; the snapshot in the file is a convenience cache.

## Trust assumption (important — be clear-eyed)

Umbra encrypted balances hide *amounts* and *flows*, but they don't, by themselves, give you a multi-party pool with per-LP share accounting. In this prototype the **pool operator maintains share accounting off-chain** in `pool-ledger.json`. To keep that honest, the ledger is **tamper-evident**: every mutation is Ed25519-signed by the pool key and hash-chained to the previous event, so any reordering, insertion, or edit is detectable by anyone holding the pool's public key (i.e. every LP). What this does *not* prevent: a malicious operator simply *refusing* to record a deposit, or running two divergent ledgers. So the prototype's guarantee is "the operator cannot retroactively rewrite history undetected," not "the operator is trustless."

The production path removes the operator from the trust base entirely: the share state lives **on-chain as encrypted state** (Arcium MXE / a confidential SPL-style token account that represents pool shares), so deposits, accrual, socialization, and redemption are enforced by the program, not the operator. That's out of scope for a hackathon submission, but it's the obvious next step and the SDK surface (Arcium integration is already wired through `getUmbraClient`) makes it plausible.

## What's real vs. prototype-grade

| Piece | Status |
| --- | --- |
| Share/NAV/premium/loss math | Real, unit-tested (`test/ledger.test.ts`). |
| Tamper-evident signed ledger (Ed25519 + hash chain) | Real, unit-tested. |
| Umbra SDK wiring (`RealUmbraGateway`) | Written against the documented SDK 4.0.0 surface; runs against devnet when given funded keypairs + RPC. Not exercised in CI (needs a funded devnet wallet + Umbra's hosted indexer). |
| `MockUmbraGateway` + `npm run smoke` / `demo.sh` | Real and runnable anywhere — ledger math real, chain calls stubbed and labelled `[MOCK]`. |
| Per-LP off-chain accounting | Prototype: trusts the operator not to withhold/fork (see above). Production: on-chain encrypted state. |
| LP exit unlinkability | Via fresh single-use destination addresses. Stronger unlinkability (mixer) is future work. |
| Premium source | In the prototype the premium is shielded "from the pool itself" to keep things self-contained; in a real integration it arrives from the Pact settler/facilitator. |

## How this folds into Pact

Per the recon, Pact's only on-chain money movements are in `settle_batch` (premium-in, fee fan-out, breach refund) executed by the settler; the actual API-provider payment happens inside pay.sh, not in Pact code. So the natural integration point is **the pool side, not the payment side**: a Pact pool gains a "confidential" mode where its vault is an Umbra encrypted balance and `settle_batch`'s premium-in / breach-refund legs become Umbra deposit/withdraw (eventually `settle_batch_shielded` with on-chain encrypted share state). LPs opt in per pool. This repo is the reference implementation of that pool-side mechanism.

## Future work

- On-chain encrypted share state (Arcium MXE) to remove operator trust.
- LP exit via the Umbra mixer for unlinkability beyond fresh addresses.
- Switch premium/refund legs to confidential P2P transfer once Umbra ships it (no public-balance hop).
- A `settle_batch_shielded` instruction in the Pact program + settler support.
