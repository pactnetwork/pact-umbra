/**
 * UnderwritingPool — a confidential underwriting pool for Pact Network.
 *
 * A Pact pool is a USDC capital pool: underwriters (LPs) deposit USDC and get a
 * share; a coverage sale on an x402 API call pushes a flat premium into the pool;
 * on a "breach" (the covered call failed) the pool refunds the agent
 * (principal + premium); otherwise the premium accrues to LPs. In Pact today all
 * of that is public on-chain — who underwrites, how much, which pool, premium
 * income, payouts.
 *
 * This class makes the *capital and cashflows* confidential by holding the pool's
 * capital as an Umbra encrypted balance. On-chain an observer sees Umbra
 * deposit/withdraw transactions with hidden amounts; off-chain the pool keeps a
 * tamper-evident signed share ledger (see ledger.ts for the trust-assumption note
 * and DESIGN.md for the production path). This is a standalone reference
 * prototype — it does NOT modify Pact's on-chain program.
 */

import {
  loadKeypair,
  generateFreshKeypair,
  toBase58,
  type LoadedKeypair,
} from "./keys.js";
import { PoolLedger } from "./ledger.js";
import { makeGateway, type UmbraGateway } from "./umbraGateway.js";
import type {
  BreachReceipt,
  DepositReceipt,
  LpView,
  PoolState,
  PremiumReceipt,
  PublicView,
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
    return new UnderwritingPool({ ...cfg, network: cfg.network, usdcMint: cfg.usdcMint }, pool, gateway, ledger);
  }

  get mode(): "real" | "mock" {
    return this.gateway.mode;
  }
  get address(): string {
    return this.pool.address;
  }

  // ── mutations ──────────────────────────────────────────────────────────────

  /** An LP deposits `amountUsdc` (base units) of capital into the pool. */
  async deposit(lp: Underwriter, amountUsdc: bigint): Promise<DepositReceipt> {
    requirePositive(amountUsdc, "deposit amount");
    const lpKp = loadKeypair(lp.secret);
    const sharesMinted = this.ledger.sharesForDeposit(amountUsdc);
    const { sigs } = await this.gateway.shieldFromInto(lpKp, amountUsdc);
    this.ledger.append({
      kind: "deposit",
      lp: lp.label,
      amount: amountUsdc,
      meta: { pubkey: lpKp.address },
      sigs,
    });
    return { lp: lp.label, amount: amountUsdc, sharesMinted, sigs };
  }

  /**
   * Record a coverage sale: a flat premium of `amountUsdc` flows into the pool's
   * encrypted balance and accrues pro-rata to current shares. (Here the premium
   * is shielded "from the pool itself" to keep the prototype self-contained; in a
   * full integration it would arrive from the Pact settler / facilitator.)
   */
  async recordPremium(amountUsdc: bigint, meta?: Record<string, unknown>): Promise<PremiumReceipt> {
    requirePositive(amountUsdc, "premium amount");
    const shares = this.ledger.totalShares;
    const perShareFloor = shares > 0n ? amountUsdc / shares : 0n;
    const { sigs } = await this.gateway.shieldFromInto(this.pool, amountUsdc);
    this.ledger.append({ kind: "premium", amount: amountUsdc, ...(meta ? { meta } : {}), sigs });
    return { amount: amountUsdc, perShareFloor, sigs };
  }

  /**
   * Pay a breach refund: unshield `amountUsdc` from the pool to the covered
   * agent's USDC account. The loss is socialized pro-rata across current shares.
   */
  async payBreach(toAddress: string, amountUsdc: bigint, meta?: Record<string, unknown>): Promise<BreachReceipt> {
    requirePositive(amountUsdc, "breach amount");
    const shares = this.ledger.totalShares;
    const perShareLoss = shares > 0n ? amountUsdc / shares : 0n;
    const { sigs } = await this.gateway.unshieldToPublic(toAddress, amountUsdc);
    this.ledger.append({ kind: "breach", amount: amountUsdc, meta: { to: toAddress, ...(meta ?? {}) }, sigs });
    return { amount: amountUsdc, to: toAddress, perShareLoss, sigs };
  }

  /**
   * An LP exits: their shares are burned and their current value (principal ±
   * premium ∓ socialized losses) is unshielded out. By default it goes to a
   * freshly generated, single-use address so the withdrawal can't be linked to
   * the LP's deposit; pass `{ toFreshAddress: false }` to send to the LP's own wallet.
   */
  async withdraw(lp: Underwriter, opts?: { toFreshAddress?: boolean }): Promise<WithdrawReceipt> {
    const lpKp = loadKeypair(lp.secret);
    const entry = this.ledger.entry(lp.label);
    if (!entry || entry.shares === 0n) {
      throw new Error(`LP "${lp.label}" has no active position to withdraw`);
    }
    const value = this.ledger.valueOf(lp.label);
    const fresh = opts?.toFreshAddress !== false;
    const dest = fresh ? generateFreshKeypair() : lpKp;
    const { sigs } = await this.gateway.unshieldToPublic(dest.address, value);
    this.ledger.append({
      kind: "withdraw",
      lp: lp.label,
      amount: value,
      meta: { to: dest.address, freshAddress: fresh },
      sigs,
    });
    return { lp: lp.label, amount: value, to: dest.address, freshAddress: fresh, sigs };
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
        "Deposit/withdraw AMOUNTS are encrypted — you cannot read the pool's size, premium income, or payout sizes.",
        "Premium credits and breach socialization happen inside the encrypted balance / off-chain ledger — invisible.",
        "Withdrawals default to fresh, single-use destination addresses, so you cannot link an exit back to an LP.",
        "Bottom line: you cannot tell who underwrites, how much, which risks they back, or how the pool is performing.",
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
    return {
      label,
      pubkey: e.pubkey,
      shares: e.shares,
      principalIn,
      netPremium,
      currentValue,
      history: this.ledger.eventsFor(label),
    };
  }

  getPoolState(): PoolState {
    const nav = this.ledger.nav;
    return {
      poolPubkey: this.pool.address,
      network: this.cfg.network,
      encryptedNav: "hidden",
      ledgerNav: nav,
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
