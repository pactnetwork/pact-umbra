/**
 * The boundary between pact-umbra and the Umbra Privacy SDK.
 *
 * Everything the underwriting pool needs from Umbra is expressed by the
 * {@link UmbraGateway} interface. There are two implementations:
 *
 *   - {@link RealUmbraGateway}  — talks to `@umbra-privacy/sdk@4` against a real
 *     Solana cluster (devnet by default). It uses only the *stable* slice of the
 *     SDK: confidential-only user registration (no ZK prover required) and the
 *     "direct" public↔encrypted balance depositor/withdrawer. It does NOT use the
 *     ZK mixer / claimable-UTXO flows (heavy: hosted relayer + async MPC) or the
 *     confidential P2P transfer (not shipped in the SDK as of 4.0.0).
 *
 *   - {@link MockUmbraGateway} — an in-memory stand-in. Real ledger math still
 *     runs; every would-be on-chain action is logged as `[MOCK]` and returns a
 *     fake signature. This is what `npm run smoke` uses unless real-mode env vars
 *     are provided.
 *
 * The Umbra SDK is loaded via dynamic `import()` and typed loosely at this seam
 * on purpose — the SDK leans on branded numeric types and generic factory deps;
 * pinning all of that here would add a lot of noise for a prototype. The contract
 * we rely on is the documented one (see pact-umbra-recon-umbra.md).
 */

import { loadKeypair, type LoadedKeypair } from "./keys.js";
import type { UmbraNetwork } from "./types.js";

export interface UmbraGateway {
  readonly mode: "real" | "mock";
  /** Idempotent: register the pool's Umbra user (confidential-only). */
  ensureRegistered(): Promise<{ alreadyRegistered: boolean; sigs: string[] }>;
  /**
   * Shield `amount` USDC base units from `source`'s public balance into the
   * POOL's encrypted balance. (In real mode this is an Umbra deposit signed by
   * `source`, with destination = the pool address.)
   */
  shieldFromInto(source: LoadedKeypair, amount: bigint): Promise<{ sigs: string[] }>;
  /**
   * Unshield `amount` USDC base units from the POOL's encrypted balance to a
   * public destination address (an LP's fresh address, or a covered agent's ATA).
   */
  unshieldToPublic(destAddress: string, amount: bigint): Promise<{ sigs: string[] }>;
  /** The pool's current encrypted balance in USDC base units, or null if unknown. */
  encryptedBalance(): Promise<bigint | null>;
}

const DEVNET_INDEXER = "https://utxo-indexer.api-devnet.umbraprivacy.com";

export interface RealUmbraGatewayOpts {
  network: UmbraNetwork;
  rpcUrl: string;
  rpcSubscriptionsUrl: string;
  indexerApiEndpoint?: string;
  pool: LoadedKeypair;
  usdcMint: string;
}

export class RealUmbraGateway implements UmbraGateway {
  readonly mode = "real" as const;
  private constructor(
    private readonly opts: RealUmbraGatewayOpts,
    // Loosely-typed handles into @umbra-privacy/sdk — see file header.
    private readonly sdk: any,
    private readonly poolClient: any,
  ) {}

  static async connect(opts: RealUmbraGatewayOpts): Promise<RealUmbraGateway> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sdk: any = await import("@umbra-privacy/sdk");
    const signer = await sdk.createSignerFromPrivateKeyBytes(opts.pool.seed);
    const poolClient = await sdk.getUmbraClient({
      signer,
      network: opts.network,
      rpcUrl: opts.rpcUrl,
      rpcSubscriptionsUrl: opts.rpcSubscriptionsUrl,
      indexerApiEndpoint:
        opts.indexerApiEndpoint ?? (opts.network === "devnet" ? DEVNET_INDEXER : undefined),
    });
    return new RealUmbraGateway(opts, sdk, poolClient);
  }

  async ensureRegistered(): Promise<{ alreadyRegistered: boolean; sigs: string[] }> {
    const query = this.sdk.getUserAccountQuerierFunction({ client: this.poolClient });
    const res = await query(this.poolClient.signer.address ?? this.opts.pool.address);
    if (res?.state === "exists") return { alreadyRegistered: true, sigs: [] };
    const register = this.sdk.getUserRegistrationFunction({ client: this.poolClient });
    // confidential-only: no ZK prover dependency required.
    const sigs: string[] = await register({ confidential: true, anonymous: false });
    return { alreadyRegistered: false, sigs: sigs.map(String) };
  }

  async shieldFromInto(source: LoadedKeypair, amount: bigint): Promise<{ sigs: string[] }> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sdk: any = this.sdk;
    const sourceSigner = await sdk.createSignerFromPrivateKeyBytes(source.seed);
    const sourceClient = await sdk.getUmbraClient({
      signer: sourceSigner,
      network: this.opts.network,
      rpcUrl: this.opts.rpcUrl,
      rpcSubscriptionsUrl: this.opts.rpcSubscriptionsUrl,
      indexerApiEndpoint:
        this.opts.indexerApiEndpoint ?? (this.opts.network === "devnet" ? DEVNET_INDEXER : undefined),
    });
    const deposit = sdk.getPublicBalanceToEncryptedBalanceDirectDepositorFunction({ client: sourceClient });
    const r = await deposit(this.opts.pool.address, this.opts.usdcMint, sdk.assertU64(amount));
    return { sigs: collectSigs(r) };
  }

  async unshieldToPublic(destAddress: string, amount: bigint): Promise<{ sigs: string[] }> {
    const withdraw = this.sdk.getEncryptedBalanceToPublicBalanceDirectWithdrawerFunction({ client: this.poolClient });
    const r = await withdraw(destAddress, this.opts.usdcMint, this.sdk.assertU64(amount));
    return { sigs: collectSigs(r) };
  }

  async encryptedBalance(): Promise<bigint | null> {
    const q = this.sdk.getEncryptedBalanceQuerierFunction({ client: this.poolClient });
    const map = await q([this.opts.usdcMint]);
    const res = map?.get?.(this.opts.usdcMint);
    if (res?.state === "shared") return BigInt(res.balance);
    return null;
  }
}

function collectSigs(r: unknown): string[] {
  if (!r || typeof r !== "object") return [];
  const o = r as Record<string, unknown>;
  return [o["queueSignature"], o["callbackSignature"], o["rentClaimSignature"]]
    .filter((x): x is string => typeof x === "string" && x.length > 0);
}

// ── Mock ────────────────────────────────────────────────────────────────────

let mockSigCounter = 0;
function mockSig(label: string): string {
  mockSigCounter += 1;
  return `[MOCK]:${label}:${mockSigCounter.toString().padStart(4, "0")}`;
}

export class MockUmbraGateway implements UmbraGateway {
  readonly mode = "mock" as const;
  private registered: boolean;
  private encBal: bigint;
  private readonly log: (m: string) => void;

  /**
   * `initialBalance` lets a per-invocation caller (e.g. the CLI) reconstruct the
   * pool's encrypted balance from persisted ledger NAV, since the mock gateway
   * itself holds no on-disk state. In a real system the encrypted balance *is*
   * the NAV, so this stays consistent.
   */
  constructor(opts?: { log?: (m: string) => void; initialBalance?: bigint; initialRegistered?: boolean }) {
    this.log = opts?.log ?? ((m) => console.log(m));
    this.encBal = opts?.initialBalance ?? 0n;
    this.registered = opts?.initialRegistered ?? false;
  }

  async ensureRegistered(): Promise<{ alreadyRegistered: boolean; sigs: string[] }> {
    if (this.registered) return { alreadyRegistered: true, sigs: [] };
    this.registered = true;
    this.log(`[MOCK] register pool Umbra user (confidential-only)`);
    return { alreadyRegistered: false, sigs: [mockSig("register")] };
  }

  async shieldFromInto(source: LoadedKeypair, amount: bigint): Promise<{ sigs: string[] }> {
    this.encBal += amount;
    this.log(`[MOCK] shield ${fmt(amount)} USDC from ${short(source.address)} → pool encrypted balance (now ${fmt(this.encBal)})`);
    return { sigs: [mockSig("deposit-queue"), mockSig("deposit-callback")] };
  }

  async unshieldToPublic(destAddress: string, amount: bigint): Promise<{ sigs: string[] }> {
    if (amount > this.encBal) throw new Error(`mock: insufficient encrypted balance (${fmt(this.encBal)}) for unshield of ${fmt(amount)}`);
    this.encBal -= amount;
    this.log(`[MOCK] unshield ${fmt(amount)} USDC → ${short(destAddress)} (encrypted balance now ${fmt(this.encBal)})`);
    return { sigs: [mockSig("withdraw-queue"), mockSig("withdraw-callback")] };
  }

  async encryptedBalance(): Promise<bigint | null> {
    return this.encBal;
  }
}

function fmt(baseUnits: bigint): string {
  const neg = baseUnits < 0n;
  const v = neg ? -baseUnits : baseUnits;
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}
function short(addr: string): string {
  return addr.length > 12 ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : addr;
}

/** Build the appropriate gateway from config. */
export async function makeGateway(opts: {
  mock: boolean;
  network: UmbraNetwork;
  rpcUrl: string;
  rpcSubscriptionsUrl: string;
  indexerApiEndpoint?: string;
  pool: LoadedKeypair;
  usdcMint: string;
  log?: (m: string) => void;
  /** Mock only: seed the in-memory encrypted balance (e.g. from persisted ledger NAV). */
  mockInitialBalance?: bigint;
  /** Mock only: treat the pool as already registered (e.g. when the ledger is non-empty). */
  mockInitialRegistered?: boolean;
}): Promise<UmbraGateway> {
  if (opts.mock)
    return new MockUmbraGateway({
      ...(opts.log ? { log: opts.log } : {}),
      ...(opts.mockInitialBalance !== undefined ? { initialBalance: opts.mockInitialBalance } : {}),
      ...(opts.mockInitialRegistered !== undefined ? { initialRegistered: opts.mockInitialRegistered } : {}),
    });
  return RealUmbraGateway.connect({
    network: opts.network,
    rpcUrl: opts.rpcUrl,
    rpcSubscriptionsUrl: opts.rpcSubscriptionsUrl,
    ...(opts.indexerApiEndpoint ? { indexerApiEndpoint: opts.indexerApiEndpoint } : {}),
    pool: opts.pool,
    usdcMint: opts.usdcMint,
  });
}

export { loadKeypair };
