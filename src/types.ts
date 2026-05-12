/**
 * Shared types for pact-umbra — confidential underwriting pools for Pact Network.
 *
 * Money amounts are USDC base units (6 decimals) as `bigint` everywhere. We never
 * use floating point for balances.
 */

import type { PactPoolConfig, PactVerdict, ComputedCoverage, FacilitatorResponse } from "./pact.js";

/** USDC base units (6 decimals). e.g. 1_500_000n = 1.50 USDC. */
export type Usdc = bigint;

/** Network the pool runs against. Umbra resolves program IDs / ALTs / Arcium from this. */
export type UmbraNetwork = "devnet" | "mainnet" | "localnet";

/** Configuration for {@link UnderwritingPool.create}. */
export interface UnderwritingPoolConfig {
  /** Umbra network. The prototype targets `"devnet"`. */
  network: UmbraNetwork;
  /** Solana RPC HTTP endpoint. */
  rpcUrl: string;
  /** Solana RPC WebSocket endpoint (Umbra needs subscriptions). */
  rpcSubscriptionsUrl: string;
  /** Optional Umbra UTXO indexer endpoint. Defaults to the network's public indexer. */
  indexerApiEndpoint?: string;
  /**
   * The pool's signing identity. Either a path to a Solana keypair JSON file
   * (64-byte secret key array) or the raw 64-byte / 32-byte secret bytes.
   * This identity owns the pool's Umbra encrypted balance and signs the share ledger.
   */
  poolSecret: string | Uint8Array;
  /** USDC mint address (devnet USDC differs from mainnet). */
  usdcMint: string;
  /**
   * Pact coverage pool config — flat premium, imputed-cost ceiling, hourly
   * exposure cap, fee recipients (Treasury/affiliates). Drives {@link UnderwritingPool.settleCoverage}.
   * Defaults to a demo-legible config (premium $1) if omitted; pass `payDefaultPoolConfig(treasury)`
   * for Pact's real `pay-default` numbers.
   */
  poolConfig?: PactPoolConfig;
  /**
   * If set, {@link UnderwritingPool.coverPaidCall} also POSTs a real
   * `/v1/coverage/register` envelope here (e.g. `https://facilitator.pact.network`
   * or a staging/localhost URL). Best-effort — an outage never fails the call.
   */
  facilitatorUrl?: string;
  /** Optional `x-pact-project` header value for facilitator registration. */
  projectId?: string;
  /** Where to persist the signed share ledger. Default: `./pool-ledger.json`. */
  ledgerPath?: string;
  /**
   * If true, no real Umbra/Solana calls are made — an in-memory gateway is used and
   * every would-be on-chain action is logged as `[MOCK]`. Ledger math is still real.
   * Default: inferred (mock unless rpcUrl + poolSecret look usable).
   */
  mock?: boolean;
}

/** One liquidity provider (underwriter) participating in the pool. */
export interface Underwriter {
  /** Human label, unique within the pool (e.g. "alice"). Used as the ledger key. */
  label: string;
  /**
   * The LP's Solana keypair (path to JSON or raw secret bytes). Used to source the
   * deposit from their public USDC balance and, by default, as the *fallback*
   * withdrawal destination if `toFreshAddress` is disabled.
   */
  secret: string | Uint8Array;
}

/** A single mutation recorded in the share ledger, individually signed by the pool. */
export interface LedgerEvent {
  seq: number;
  /** ISO timestamp. */
  at: string;
  kind: "deposit" | "premium" | "breach" | "withdraw";
  /** LP label for deposit/withdraw; absent for pool-wide events. */
  lp?: string;
  /** USDC base units moved in this event (always positive). */
  amount: string;
  /** Optional opaque metadata (e.g. which coverage/breach this relates to). */
  meta?: Record<string, unknown>;
  /** On-chain signatures produced by Umbra for this event ("[MOCK]:..." in mock mode). */
  sigs: string[];
  /** Ed25519 signature by the pool key over the canonical encoding of this event + prior state hash. */
  poolSig: string;
}

/** Per-LP position derived from the ledger. */
export interface LedgerEntry {
  label: string;
  /** LP's Solana pubkey (base58). */
  pubkey: string;
  /** Pool shares held. NAV-proportional; first deposit mints 1 share per USDC base unit. */
  shares: bigint;
  /** Total principal ever deposited (gross, not reduced by losses). */
  principalDeposited: Usdc;
  /** Principal returned via withdrawals. */
  principalWithdrawn: Usdc;
}

/** The full persisted, tamper-evident ledger document. */
export interface PoolLedgerDoc {
  /** Schema version. */
  version: 1;
  /** Pool signing pubkey (base58). All `poolSig`s verify against this. */
  poolPubkey: string;
  network: UmbraNetwork;
  usdcMint: string;
  /** Total shares outstanding (stringified bigint). */
  totalShares: string;
  /** Sum of all premiums ever credited to the pool (stringified bigint USDC base units). */
  totalPremiumIn: string;
  /** Sum of all breach payouts ever made (stringified bigint USDC base units). */
  totalBreachOut: string;
  /** Per-LP entries; bigint fields are stringified for JSON. */
  entries: Record<string, { label: string; pubkey: string; shares: string; principalDeposited: string; principalWithdrawn: string }>;
  events: LedgerEvent[];
}

/** What an on-chain observer can learn by watching the pool. The whole point: not much. */
export interface PublicView {
  poolPubkey: string;
  network: UmbraNetwork;
  /** Count of Umbra deposit transactions observed (amounts hidden). */
  umbraDepositTxs: number;
  /** Count of Umbra withdrawal transactions observed (amounts + destinations rotate). */
  umbraWithdrawTxs: number;
  /** The pool's encrypted balance — opaque ciphertext on-chain. */
  encryptedBalance: "hidden";
  /** Membership: which wallets are LPs, how many LPs, who underwrites which risk. */
  membership: "hidden";
  /** Premium income / payout history at the pool. */
  cashflows: "hidden";
  /** Human-readable summary of what is and isn't visible. */
  notes: string[];
}

/** Full position view for one LP — only the LP (and the pool operator) can compute this. */
export interface LpView {
  label: string;
  pubkey: string;
  shares: bigint;
  /** Net principal still in the pool (deposited − withdrawn). */
  principalIn: Usdc;
  /** Premium accrued to this LP's shares, net of socialized breach losses. */
  netPremium: Usdc;
  /** Current redeemable value of this LP's position (principalIn + netPremium, floored at 0). */
  currentValue: Usdc;
  /** Chronological events touching this LP. */
  history: LedgerEvent[];
}

/** Pool-level state. NAV is "hidden" on-chain; `ledgerNav` is the operator/LP view. */
export interface PoolState {
  poolPubkey: string;
  network: UmbraNetwork;
  encryptedNav: "hidden";
  /** NAV per the ledger = sum of LP current values = totalPrincipalIn + totalPremiumIn − totalBreachOut (floored at 0). */
  ledgerNav: Usdc;
  totalShares: bigint;
  lpCount: number;
  totalPremiumIn: Usdc;
  totalBreachOut: Usdc;
}

/** Result of a deposit. */
export interface DepositReceipt {
  lp: string;
  amount: Usdc;
  sharesMinted: bigint;
  /** Umbra deposit signatures (queue + callback + rent-claim where applicable). */
  sigs: string[];
}

/** Result of recording a premium (coverage sale). */
export interface PremiumReceipt {
  amount: Usdc;
  /** Premium per share, integer-floored; any remainder stays in the pool. */
  perShareFloor: bigint;
  sigs: string[];
}

/** Result of a breach payout. */
export interface BreachReceipt {
  amount: Usdc;
  /** Destination the refund was unshielded to (the covered agent's USDC ATA). */
  to: string;
  /** Loss per share, integer-floored, socialized across all current shares. */
  perShareLoss: bigint;
  sigs: string[];
}

/** Result of an LP withdrawal. */
export interface WithdrawReceipt {
  lp: string;
  amount: Usdc;
  /** Where the funds were unshielded to. A fresh, single-use address by default. */
  to: string;
  /** Whether `to` is a freshly generated address (unlinkable) or the LP's own wallet. */
  freshAddress: boolean;
  sigs: string[];
}

/** Inputs to {@link UnderwritingPool.settleCoverage} — the result of an agent's paid x402 call. */
export interface CoverageInput {
  /** Stable id for this call (16-byte-ish; used as the ledger/coverage key). */
  callId: string;
  /** The covered agent — sources the premium, receives the refund on breach. */
  agentSecret: string | Uint8Array;
  /** USDC the agent paid the upstream API (the at-risk amount). */
  amountPaidBaseUnits: Usdc;
  /** Pact verdict for the call (from {@link classifyCall}, or supplied directly). */
  verdict: PactVerdict;
  /** Optional pay.sh receipt fields — make the coverage id deterministic when present. */
  payee?: string;
  resource?: string;
  paymentSignature?: string;
  /** Optional, recorded in the ledger event. */
  upstreamStatus?: number;
  latencyMs?: number;
}

/** Outcome of running Pact's coverage settlement against the encrypted pool. */
export interface SettlementResult {
  coverageId: string;
  verdict: PactVerdict;
  coverage: ComputedCoverage;
  /** False for `uncovered` verdicts (no premium, no event, no on-chain effect). */
  settled: boolean;
  /** Umbra signatures across the premium-in / fee fan-out / refund legs ("[MOCK]:..." in mock mode). */
  sigs: string[];
  /** Response from a real Pact facilitator if one was contacted via `coverPaidCall`, else absent/null. */
  facilitator?: FacilitatorResponse | null;
}
