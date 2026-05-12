/**
 * Pact Network coverage protocol — the bits pact-umbra needs to actually run
 * Pact's flow, not just gesture at it.
 *
 * What this models, faithfully (per Pact's `packages/cli/lib/pay-classifier.ts`,
 * `packages/facilitator/routes/coverage.ts`, and the on-chain `settle_batch`):
 *
 *  1. classifyCall()  — turn an HTTP result / latency / payment status into a Pact
 *     verdict (`ok` | `latency_breach` | `server_error` | `network_error` |
 *     `client_error` | `payment_failed` | `tool_error`).
 *  2. computeCoverage() — Pact's pricing rule:
 *        ok                                            → premium only (pool earns it)
 *        latency_breach | server_error | network_error → premium + refund
 *                                                        (refund = amount paid, capped
 *                                                         at the per-call imputed-cost
 *                                                         ceiling, then by the hourly
 *                                                         exposure cap)
 *        client_error | payment_failed | tool_error    → uncovered (premium 0, no event)
 *  3. settle_batch semantics — premium-in (agent → pool), fee fan-out (pool → fee
 *     recipients, `premium·bps/10_000`; Treasury ~10%, residual stays in the pool),
 *     refund on breach (pool → agent, exposure-capped). This is what
 *     `UnderwritingPool.settleCoverage` executes against the encrypted balance.
 *  4. The `/v1/coverage/register` envelope — exact header set + signing string, so
 *     `registerCoverage()` can POST to a real Pact facilitator if one is reachable.
 *
 * What this does NOT do: re-implement the x402 payment leg. In real Pact that's
 * pay.sh's job (signing `X-PAYMENT`, retrying the 402); here the caller hands us
 * the result of that leg and we run Pact's coverage lifecycle on top of it.
 *
 * Real Pact `pay-default` pool defaults (for reference; the demo uses bigger,
 * legible numbers): flat premium 1000 base units ($0.001), imputed-cost ceiling
 * 1_000_000 ($1.00), hourly exposure cap 5_000_000 ($5.00), Treasury 1000 bps.
 */

import { createHash } from "node:crypto";
import { signEd25519, toBase58, loadKeypair } from "./keys.js";

// ── verdicts ─────────────────────────────────────────────────────────────────

export type PactVerdict =
  | "ok"
  | "latency_breach"
  | "server_error"
  | "network_error"
  | "client_error"
  | "payment_failed"
  | "tool_error";

/** The three outcome buckets Pact prices on. */
export type CoverageClass = "ok" | "breach" | "uncovered";

export function verdictClass(v: PactVerdict): CoverageClass {
  switch (v) {
    case "ok":
      return "ok";
    case "latency_breach":
    case "server_error":
    case "network_error":
      return "breach";
    case "client_error":
    case "payment_failed":
    case "tool_error":
      return "uncovered";
  }
}

export interface CallResult {
  /** HTTP status of the upstream response, or undefined if the request never completed. */
  httpStatus?: number;
  /** Wall-clock latency of the upstream call, ms. */
  latencyMs?: number;
  /** Did the x402 payment leg succeed? (pay.sh's job in real Pact.) */
  paymentOk: boolean;
  /** Set if the tool/runtime itself errored (not the API). */
  toolError?: boolean;
}

export interface ClassifyOpts {
  /** Latency above this counts as a breach (ms). Default: no latency SLA. */
  latencyBudgetMs?: number;
}

/** Mirror of Pact's pay-classifier: result → verdict. */
export function classifyCall(r: CallResult, opts: ClassifyOpts = {}): PactVerdict {
  if (r.toolError) return "tool_error";
  if (!r.paymentOk) return "payment_failed";
  if (r.httpStatus === undefined) return "network_error";
  if (r.httpStatus >= 500) return "server_error";
  if (r.httpStatus >= 400) return "client_error";
  if (opts.latencyBudgetMs !== undefined && r.latencyMs !== undefined && r.latencyMs > opts.latencyBudgetMs) {
    return "latency_breach";
  }
  return "ok";
}

// ── pool / pricing config ────────────────────────────────────────────────────

export interface FeeRecipient {
  /** Human label, e.g. "treasury". */
  label: string;
  /** On-chain address the fee is paid to (USDC ATA owner). */
  address: string;
  /** Basis points of the premium. Sum of all recipients' bps must be ≤ 10_000; residual stays in the pool. */
  bps: number;
}

export interface PactPoolConfig {
  /** Endpoint slug this pool underwrites (e.g. "pay-default"). */
  endpointSlug: string;
  /** Flat premium per covered call, USDC base units. */
  flatPremiumBaseUnits: bigint;
  /** Per-call refund ceiling (imputed cost), USDC base units. */
  imputedCostCeilingBaseUnits: bigint;
  /** Rolling hourly exposure cap, USDC base units. (Prototype: applied as a per-call cap — see note in settleCoverage.) */
  exposureCapPerHourBaseUnits: bigint;
  /** Fee recipients (Treasury, affiliates, …). */
  feeRecipients: FeeRecipient[];
}

/** Pact's real `pay-default` defaults (tiny — used for fidelity, not legibility). */
export function payDefaultPoolConfig(treasuryAddress: string): PactPoolConfig {
  return {
    endpointSlug: "pay-default",
    flatPremiumBaseUnits: 1_000n, // $0.001
    imputedCostCeilingBaseUnits: 1_000_000n, // $1.00
    exposureCapPerHourBaseUnits: 5_000_000n, // $5.00
    feeRecipients: [{ label: "treasury", address: treasuryAddress, bps: 1_000 }], // 10%
  };
}

/** Same shape, but with demo-legible amounts (premium $1, ceiling $100, cap $500). */
export function demoPoolConfig(treasuryAddress: string): PactPoolConfig {
  return {
    endpointSlug: "pay-default",
    flatPremiumBaseUnits: 1_000_000n, // $1.00
    imputedCostCeilingBaseUnits: 100_000_000n, // $100
    exposureCapPerHourBaseUnits: 500_000_000n, // $500
    feeRecipients: [{ label: "treasury", address: treasuryAddress, bps: 1_000 }],
  };
}

// ── coverage computation (Pact's pricing) ────────────────────────────────────

export interface ComputedCoverage {
  verdict: PactVerdict;
  klass: CoverageClass;
  /** Premium charged to the agent (0 if uncovered). */
  premiumBaseUnits: bigint;
  /** Refund paid to the agent (0 unless breach). */
  refundBaseUnits: bigint;
  /** Per-recipient fee amounts (premium·bps/10_000), in fee-recipient order. */
  fees: { label: string; address: string; bps: number; amountBaseUnits: bigint }[];
  /** Premium minus the sum of fees — what actually accrues to the pool's LPs. */
  netToPoolBaseUnits: bigint;
  /** True if the refund was reduced by the exposure cap / imputed-cost ceiling. */
  refundClamped: boolean;
}

export function computeCoverage(
  verdict: PactVerdict,
  pool: PactPoolConfig,
  amountPaidBaseUnits: bigint,
): ComputedCoverage {
  const klass = verdictClass(verdict);
  if (klass === "uncovered") {
    return {
      verdict,
      klass,
      premiumBaseUnits: 0n,
      refundBaseUnits: 0n,
      fees: [],
      netToPoolBaseUnits: 0n,
      refundClamped: false,
    };
  }
  const premium = pool.flatPremiumBaseUnits;
  const fees = pool.feeRecipients.map((r) => ({
    label: r.label,
    address: r.address,
    bps: r.bps,
    amountBaseUnits: (premium * BigInt(r.bps)) / 10_000n,
  }));
  const totalFees = fees.reduce((s, f) => s + f.amountBaseUnits, 0n);
  let refund = 0n;
  let clamped = false;
  if (klass === "breach") {
    refund = amountPaidBaseUnits;
    if (refund > pool.imputedCostCeilingBaseUnits) {
      refund = pool.imputedCostCeilingBaseUnits;
      clamped = true;
    }
    if (refund > pool.exposureCapPerHourBaseUnits) {
      refund = pool.exposureCapPerHourBaseUnits;
      clamped = true;
    }
  }
  return {
    verdict,
    klass,
    premiumBaseUnits: premium,
    refundBaseUnits: refund,
    fees,
    netToPoolBaseUnits: premium - totalFees,
    refundClamped: clamped,
  };
}

// ── /v1/coverage/register envelope (so we can hit a real facilitator) ─────────

export interface CoverageRegistrationPayload {
  agent: string;
  payee?: string;
  resource?: string;
  scheme: string;
  paymentSignature?: string;
  amountBaseUnits?: string;
  asset?: string;
  verdict: PactVerdict;
  upstreamStatus?: number;
  latencyMs?: number;
}

/** Pact's deterministic, idempotent coverage id for verified pay.sh receipts. */
export function deterministicCoverageId(payee: string | undefined, resource: string | undefined, paymentSignature: string | undefined): string {
  const h = createHash("sha256").update(`pay.sh\n${payee ?? ""}\n${resource ?? ""}\n${paymentSignature ?? ""}`).digest("hex");
  // uuid-v4-shaped (not a real v4, just shaped like Pact does it).
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface FacilitatorEnvelope {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: string;
}

/** Build the signed `/v1/coverage/register` request exactly the way `pact pay` does. */
export function buildCoverageRegistration(opts: {
  facilitatorUrl: string;
  agentSecret: string | Uint8Array;
  payload: CoverageRegistrationPayload;
  projectId?: string;
  nonce?: string;
  timestamp?: number;
}): FacilitatorEnvelope {
  const agent = loadKeypair(opts.agentSecret);
  const path = "/v1/coverage/register";
  const body = JSON.stringify({ ...opts.payload, agent: agent.address });
  const ts = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
  const nonce = opts.nonce ?? createHash("sha256").update(`${ts}:${body}:${Math.random()}`).digest("hex").slice(0, 32);
  const bodyHash = createHash("sha256").update(body).digest("hex");
  const signingString = `v1\nPOST\n${path}\n${ts}\n${nonce}\n${bodyHash}`;
  const sig = toBase58(signEd25519(agent.seed, new TextEncoder().encode(signingString)));
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-pact-agent": agent.address,
    "x-pact-timestamp": ts,
    "x-pact-nonce": nonce,
    "x-pact-signature": sig,
  };
  if (opts.projectId) headers["x-pact-project"] = opts.projectId;
  return { url: opts.facilitatorUrl.replace(/\/$/, "") + path, method: "POST", headers, body };
}

export interface FacilitatorResponse {
  coverageId: string;
  status: string; // "settlement_pending" | "uncovered" | ...
  premiumBaseUnits?: string;
  refundBaseUnits?: string;
  [k: string]: unknown;
}

/**
 * Best-effort POST to a real Pact facilitator (matching `pact pay`'s behaviour:
 * a facilitator outage never fails the caller). Returns null if unreachable.
 */
export async function registerCoverage(env: FacilitatorEnvelope, timeoutMs = 4_000): Promise<FacilitatorResponse | null> {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    const res = await fetch(env.url, { method: env.method, headers: env.headers, body: env.body, signal: ac.signal });
    clearTimeout(t);
    if (!res.ok) return null;
    return (await res.json()) as FacilitatorResponse;
  } catch {
    return null;
  }
}
