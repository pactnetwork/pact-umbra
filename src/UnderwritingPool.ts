/**
 * UnderwritingPool — a confidential underwriting pool for Pact Network.
 *
 * A Pact pool is a USDC capital pool: underwriters (LPs) deposit USDC and get a
 * share; when an agent pays for an x402 API call it can buy coverage, which puts
 * a flat premium into the pool; if the covered call breaches (server/network
 * error, latency-SLA miss) the pool refunds the agent the amount it paid;
 * otherwise the premium accrues to LPs (minus a Treasury/affiliate fee fan-out).
 * In Pact today all of that is public on-chain — who underwrites, how much, which
 * pool, premium income, payouts.
 *
 * This class:
 *   - holds the pool's capital as an Umbra **encrypted balance** (amounts/cashflows
 *     hidden on-chain; off-chain a tamper-evident signed share ledger — see
 *     ledger.ts and DESIGN.md), and
 *   - runs **Pact's actual coverage flow** on top of it: `settleCoverage()` and
 *     `coverPaidCall()` apply Pact's classifier (`pact.ts`) + `computeCoverage`
 *     pricing + `settle_batch` semantics (premium-in from the agent → pool, fee
 *     fan-out pool → Treasury/affiliates, refund pool → agent on breach), and will
 *     optionally POST a real `/v1/coverage/register` envelope to a Pact facilitator.
 *
 * This is a standalone reference prototype — it does NOT modify Pact's on-chain
 * program. The point is to show, end to end, what a confidential Pact pool does.
 */

import {
  loadKeypair,
  generateFreshKeypair,
  toBase58,
  type LoadedKeypair,
} from "./keys.js";
import { PoolLedger } from "./ledger.js";
import { makeGateway, type UmbraGateway } from "./umbraGateway.js";
import {
  classifyCall,
  computeCoverage,
  buildCoverageRegistration,
  registerCoverage,
  deterministicCoverageId,
  demoPoolConfig,
  type PactPoolConfig,
  type PactVerdict,
  type CallResult,
  type FacilitatorResponse,
} from "./pact.js";
import type {
  BreachReceipt,
  CoverageInput,
  DepositReceipt,
  LpView,
  PoolState,
  PremiumReceipt,
  PublicView,
  SettlementResult,
  Underwriter,
  UnderwritingPoolConfig,
  WithdrawReceipt,
} from "./types.js";

const DEFAULT_LEDGER_PATH = "./pool-ledger.json";

export class UnderwritingPool {
  private constructor(
    private readonly cfg: Required<Pick<UnderwritingPoolConfig, "network" | "usdcMint">> & UnderwritingPoolConfig,
    private readonly pool: LoadedKeypair,
    private readonly gateway: UmbraGateway,
    private readonly ledger: PoolLedger,
    readonly poolConfig: PactPoolConfig,
  ) {}

  /** Connect to Umbra (or a mock), ensure the pool identity is registered, and load the ledger. */
  static async create(cfg: UnderwritingPoolConfig): Promise<UnderwritingPool> {
    const pool = loadKeypair(cfg.poolSecret);
    const mock = cfg.mock ?? !looksRunnable(cfg);
    const ledger = PoolLedger.open({
      path: cfg.ledgerPath ?? DEFAULT_LEDGER_PATH,
      poolSeed: pool.seed,
      poolPubkey: pool.publicKey,
      network: cfg.network,
      usdcMint: cfg.usdcMint,
    });
    const hadEvents = ledger.allEvents().length > 0;
    const gateway = await makeGateway({
      mock,
      network: cfg.network,
      rpcUrl: cfg.rpcUrl,
      rpcSubscriptionsUrl: cfg.rpcSubscriptionsUrl,
      ...(cfg.indexerApiEndpoint ? { indexerApiEndpoint: cfg.indexerApiEndpoint } : {}),
      pool,
      usdcMint: cfg.usdcMint,
      ...(mock ? { mockInitialBalance: ledger.nav, mockInitialRegistered: hadEvents } : {}),
    });
    await gateway.ensureRegistered();
    const poolConfig = cfg.poolConfig ?? demoPoolConfig(generateFreshKeypair().address);
    return new UnderwritingPool(
      { ...cfg, network: cfg.network, usdcMint: cfg.usdcMint },
      pool,
      gateway,
      ledger,
      poolConfig,
    );
  }

  get mode(): "real" | "mock" {
    return this.gateway.mode;
  }
  get address(): string {
    return this.pool.address;
  }

  // ── LP capital ─────────────────────────────────────────────────────────────

  /** An LP deposits `amountUsdc` (base units) of capital into the pool. */
  async deposit(lp: Underwriter, amountUsdc: bigint): Promise<DepositReceipt> {
    requirePositive(amountUsdc, "deposit amount");
    const lpKp = loadKeypair(lp.secret);
    const sharesMinted = this.ledger.sharesForDeposit(amountUsdc);
    const { sigs } = await this.gateway.shieldFromInto(lpKp, amountUsdc);
    this.ledger.append({ kind: "deposit", lp: lp.label, amount: amountUsdc, meta: { pubkey: lpKp.address }, sigs });
    return { lp: lp.label, amount: amountUsdc, sharesMinted, sigs };
  }

  /**
   * An LP exits: their shares are burned and their current value (principal ±
   * premium ∓ socialized losses) is unshielded out — by default to a freshly
   * generated, single-use address so the exit can't be linked to the deposit.
   * Pass `{ toFreshAddress: false }` to send to the LP's own wallet instead.
   */
  async withdraw(lp: Underwriter, opts?: { toFreshAddress?: boolean }): Promise<WithdrawReceipt> {
    const lpKp = loadKeypair(lp.secret);
    const entry = this.ledger.entry(lp.label);
    if (!entry || entry.shares === 0n) throw new Error(`LP "${lp.label}" has no active position to withdraw`);
    const value = this.ledger.valueOf(lp.label);
    const fresh = opts?.toFreshAddress !== false;
    const dest = fresh ? generateFreshKeypair() : lpKp;
    const { sigs } = await this.gateway.unshieldToPublic(dest.address, value);
    this.ledger.append({ kind: "withdraw", lp: lp.label, amount: value, meta: { to: dest.address, freshAddress: fresh }, sigs });
    return { lp: lp.label, amount: value, to: dest.address, freshAddress: fresh, sigs };
  }

  // ── Pact coverage flow ─────────────────────────────────────────────────────

  /**
   * Run Pact's coverage settlement for one paid x402 call against the encrypted
   * pool — i.e. `computeCoverage(verdict, poolConfig, amountPaid)` followed by
   * `settle_batch` semantics:
   *   - premium-in : shield the flat premium from the agent → pool encrypted balance
   *   - fee fan-out: unshield `premium·bps/10_000` pool → each fee recipient (Treasury, …)
   *   - refund     : on breach, unshield the (exposure-capped) amount-paid pool → agent
   * Uncovered verdicts (`client_error`, `payment_failed`, `tool_error`) do nothing.
   *
   * NOTE: the prototype applies the hourly exposure cap as a per-call cap; real
   * Pact tracks a rolling 1-hour window per endpoint.
   */
  async settleCoverage(input: CoverageInput): Promise<SettlementResult> {
    const agentKp = loadKeypair(input.agentSecret);
    const coverageId = deterministicCoverageId(input.payee, input.resource, input.paymentSignature);
    const cov = computeCoverage(input.verdict, this.poolConfig, input.amountPaidBaseUnits);

    if (cov.klass === "uncovered") {
      return { coverageId, verdict: input.verdict, coverage: cov, settled: false, sigs: [] };
    }

    const sigs: string[] = [];
    // 1. premium-in: agent → pool encrypted balance.
    sigs.push(...(await this.gateway.shieldFromInto(agentKp, cov.premiumBaseUnits)).sigs);
    // 2. fee fan-out: pool → each fee recipient.
    for (const f of cov.fees) {
      if (f.amountBaseUnits > 0n) sigs.push(...(await this.gateway.unshieldToPublic(f.address, f.amountBaseUnits)).sigs);
    }
    // Ledger: the net premium (premium − fees) accrues pro-rata to LP shares.
    this.ledger.append({
      kind: "premium",
      amount: cov.netToPoolBaseUnits,
      meta: {
        coverageId,
        callId: input.callId,
        endpoint: this.poolConfig.endpointSlug,
        verdict: input.verdict,
        grossPremium: cov.premiumBaseUnits.toString(),
        fees: cov.fees.map((f) => ({ label: f.label, bps: f.bps, amount: f.amountBaseUnits.toString() })),
        ...(input.upstreamStatus !== undefined ? { upstreamStatus: input.upstreamStatus } : {}),
        ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
      },
      sigs: [...sigs],
    });
    // 3. refund (breach only): pool → agent.
    if (cov.refundBaseUnits > 0n) {
      const r = await this.gateway.unshieldToPublic(agentKp.address, cov.refundBaseUnits);
      sigs.push(...r.sigs);
      this.ledger.append({
        kind: "breach",
        amount: cov.refundBaseUnits,
        meta: { coverageId, callId: input.callId, verdict: input.verdict, to: agentKp.address, clamped: cov.refundClamped },
        sigs: r.sigs,
      });
    }
    return { coverageId, verdict: input.verdict, coverage: cov, settled: true, sigs };
  }

  /**
   * Higher-level: classify a paid call's result the way `pact pay` does, optionally
   * register it with a real Pact facilitator (if `facilitatorUrl` was configured —
   * best-effort, an outage never fails this), then settle coverage against the pool.
   */
  async coverPaidCall(input: {
    callId: string;
    agentSecret: string | Uint8Array;
    amountPaidBaseUnits: bigint;
    result: CallResult;
    latencyBudgetMs?: number;
    payee?: string;
    resource?: string;
    paymentSignature?: string;
  }): Promise<SettlementResult> {
    const verdict: PactVerdict = classifyCall(input.result, input.latencyBudgetMs !== undefined ? { latencyBudgetMs: input.latencyBudgetMs } : {});

    let facilitator: FacilitatorResponse | null | undefined;
    if (this.cfg.facilitatorUrl) {
      const env = buildCoverageRegistration({
        facilitatorUrl: this.cfg.facilitatorUrl,
        agentSecret: input.agentSecret,
        payload: {
          agent: "",
          scheme: "exact",
          verdict,
          ...(input.payee ? { payee: input.payee } : {}),
          ...(input.resource ? { resource: input.resource } : {}),
          ...(input.paymentSignature ? { paymentSignature: input.paymentSignature } : {}),
          amountBaseUnits: input.amountPaidBaseUnits.toString(),
          ...(input.result.httpStatus !== undefined ? { upstreamStatus: input.result.httpStatus } : {}),
          ...(input.result.latencyMs !== undefined ? { latencyMs: input.result.latencyMs } : {}),
        },
        ...(this.cfg.projectId ? { projectId: this.cfg.projectId } : {}),
      });
      facilitator = await registerCoverage(env);
    }

    const res = await this.settleCoverage({
      callId: input.callId,
      agentSecret: input.agentSecret,
      amountPaidBaseUnits: input.amountPaidBaseUnits,
      verdict,
      ...(input.payee ? { payee: input.payee } : {}),
      ...(input.resource ? { resource: input.resource } : {}),
      ...(input.paymentSignature ? { paymentSignature: input.paymentSignature } : {}),
      ...(input.result.httpStatus !== undefined ? { upstreamStatus: input.result.httpStatus } : {}),
      ...(input.result.latencyMs !== undefined ? { latencyMs: input.result.latencyMs } : {}),
    });
    return facilitator !== undefined ? { ...res, facilitator } : res;
  }

  // ── lower-level pool ops (used by the simple demo path) ────────────────────

  /** Shield a bare premium into the pool (no Pact pricing). Prefer {@link settleCoverage}. */
  async recordPremium(amountUsdc: bigint, meta?: Record<string, unknown>): Promise<PremiumReceipt> {
    requirePositive(amountUsdc, "premium amount");
    const shares = this.ledger.totalShares;
    const perShareFloor = shares > 0n ? amountUsdc / shares : 0n;
    const { sigs } = await this.gateway.shieldFromInto(this.pool, amountUsdc);
    this.ledger.append({ kind: "premium", amount: amountUsdc, ...(meta ? { meta } : {}), sigs });
    return { amount: amountUsdc, perShareFloor, sigs };
  }

  /** Unshield a bare refund from the pool to an address (no Pact pricing). Prefer {@link settleCoverage}. */
  async payBreach(toAddress: string, amountUsdc: bigint, meta?: Record<string, unknown>): Promise<BreachReceipt> {
    requirePositive(amountUsdc, "breach amount");
    const shares = this.ledger.totalShares;
    const perShareLoss = shares > 0n ? amountUsdc / shares : 0n;
    const { sigs } = await this.gateway.unshieldToPublic(toAddress, amountUsdc);
    this.ledger.append({ kind: "breach", amount: amountUsdc, meta: { to: toAddress, ...(meta ?? {}) }, sigs });
    return { amount: amountUsdc, to: toAddress, perShareLoss, sigs };
  }

  // ── views ──────────────────────────────────────────────────────────────────

  /** What an on-chain observer can see by watching this pool. Deliberately almost nothing. */
  getPublicView(): PublicView {
    const deposits = this.ledger.countByKind("deposit");
    const withdraws = this.ledger.countByKind("withdraw");
    return {
      poolPubkey: this.pool.address,
      network: this.cfg.network,
      umbraDepositTxs: deposits,
      umbraWithdrawTxs: withdraws,
      encryptedBalance: "hidden",
      membership: "hidden",
      cashflows: "hidden",
      notes: [
        `On-chain you see ${deposits} Umbra deposit tx(s) and ${withdraws} Umbra withdraw tx(s) involving this pool.`,
        "Deposit/withdraw/premium/refund AMOUNTS are encrypted — the pool's size, premium income and payout sizes are unreadable.",
        "Coverage settlements (premium-in, Treasury fee fan-out, breach refunds) move funds inside the encrypted balance — invisible.",
        "Withdrawals default to fresh, single-use destination addresses, so an exit can't be linked back to an LP.",
        "Bottom line: you can't tell who underwrites, how much, which endpoint they back, the loss ratio, or the pool's P&L.",
      ],
    };
  }

  /** Full position view for one LP — only the LP and the pool operator can compute this. */
  getLpView(label: string): LpView {
    const e = this.ledger.entry(label);
    if (!e) throw new Error(`unknown LP "${label}"`);
    const currentValue = this.ledger.valueOf(label);
    const principalIn = e.principalDeposited - e.principalWithdrawn;
    const netPremium = currentValue - principalIn;
    return { label, pubkey: e.pubkey, shares: e.shares, principalIn, netPremium, currentValue, history: this.ledger.eventsFor(label) };
  }

  getPoolState(): PoolState {
    return {
      poolPubkey: this.pool.address,
      network: this.cfg.network,
      encryptedNav: "hidden",
      ledgerNav: this.ledger.nav,
      totalShares: this.ledger.totalShares,
      lpCount: this.ledger.lpCount,
      totalPremiumIn: this.ledger.totalPremiumIn,
      totalBreachOut: this.ledger.totalBreachOut,
    };
  }

  /** The pool's encrypted balance as the pool operator can decrypt it (sanity check vs ledger NAV). */
  async revealEncryptedBalance(): Promise<bigint | null> {
    return this.gateway.encryptedBalance();
  }

  /** Verify the integrity of the share ledger (signature + hash chain). Throws on tampering. */
  verifyLedger(): void {
    this.ledger.verify();
  }
}

function looksRunnable(cfg: UnderwritingPoolConfig): boolean {
  return Boolean(cfg.rpcUrl && cfg.rpcSubscriptionsUrl && cfg.poolSecret);
}
function requirePositive(n: bigint, what: string): void {
  if (n <= 0n) throw new Error(`${what} must be positive, got ${n}`);
}

export { toBase58, loadKeypair, generateFreshKeypair };
