/**
 * The pool share ledger.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * PROTOTYPE TRUST ASSUMPTION — READ THIS.
 *
 * Umbra encrypted balances hide *amounts* and *flows* on-chain, but they do not,
 * by themselves, give you a multi-party "pool" with per-LP share accounting. In
 * this prototype the pool operator maintains share accounting OFF-CHAIN in this
 * ledger. To keep it honest we make it tamper-evident: every mutation is
 * Ed25519-signed by the pool key and hash-chained to the previous event, so any
 * reordering, insertion, or edit is detectable by anyone holding the pool pubkey
 * (i.e. every LP).
 *
 * In a production design this state would live on-chain as encrypted state
 * (Arcium MXE / confidential SPL-style accounts), removing the operator's ability
 * to lie about shares at all. That is explicitly out of scope for this hackathon
 * submission — see DESIGN.md.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Accounting model (all amounts are USDC base units, integers):
 *   - First deposit of `a` mints `a` shares (1 share = 1 base unit at genesis).
 *   - Later deposit of `a` into a pool with NAV `n` and `S` shares mints
 *     floor(a * S / n) shares; if NAV is 0 it mints `a` shares (pool was empty).
 *   - A premium of `a` raises NAV by `a`; no shares minted → accrues pro-rata.
 *   - A breach payout of `a` lowers NAV by `a` (floored at 0); no shares burned →
 *     the loss is socialized pro-rata across all current shares.
 *   - An LP withdrawal burns all of that LP's shares and pays out
 *     floor(shares_lp * NAV / S); NAV and S drop accordingly.
 *
 * NAV and totalShares are always RECOMPUTED from the signed event log on load —
 * the snapshot stored in the file is only a convenience cache and is re-derived
 * and checked.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { signEd25519, verifyEd25519, toBase58, fromBase58 } from "./keys.js";
import type { LedgerEvent, LedgerEntry, PoolLedgerDoc, UmbraNetwork } from "./types.js";

const GENESIS_HASH = "genesis";

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** Canonical bytes that the pool key signs for an event (everything except `poolSig`). */
function eventSigningPayload(e: Omit<LedgerEvent, "poolSig">, prevHash: string): Uint8Array {
  const canonical = JSON.stringify({
    seq: e.seq,
    at: e.at,
    kind: e.kind,
    lp: e.lp ?? null,
    amount: e.amount,
    meta: e.meta ?? null,
    sigs: e.sigs,
    prevHash,
  });
  return new TextEncoder().encode(canonical);
}

interface DerivedState {
  nav: bigint;
  totalShares: bigint;
  entries: Map<string, LedgerEntry>;
  totalPremiumIn: bigint;
  totalBreachOut: bigint;
}

function emptyState(): DerivedState {
  return { nav: 0n, totalShares: 0n, entries: new Map(), totalPremiumIn: 0n, totalBreachOut: 0n };
}

function applyEvent(st: DerivedState, e: LedgerEvent): void {
  const amt = BigInt(e.amount);
  switch (e.kind) {
    case "deposit": {
      if (!e.lp) throw new Error(`deposit event ${e.seq} missing lp`);
      const minted = st.nav <= 0n || st.totalShares === 0n ? amt : (amt * st.totalShares) / st.nav;
      st.nav += amt;
      st.totalShares += minted;
      const cur = st.entries.get(e.lp);
      if (cur) {
        cur.shares += minted;
        cur.principalDeposited += amt;
      } else {
        st.entries.set(e.lp, {
          label: e.lp,
          pubkey: (e.meta?.pubkey as string) ?? "",
          shares: minted,
          principalDeposited: amt,
          principalWithdrawn: 0n,
        });
      }
      break;
    }
    case "premium": {
      st.nav += amt;
      st.totalPremiumIn += amt;
      break;
    }
    case "breach": {
      st.nav = st.nav > amt ? st.nav - amt : 0n;
      st.totalBreachOut += amt;
      break;
    }
    case "withdraw": {
      if (!e.lp) throw new Error(`withdraw event ${e.seq} missing lp`);
      const cur = st.entries.get(e.lp);
      if (!cur) throw new Error(`withdraw event ${e.seq} for unknown lp ${e.lp}`);
      // `amount` is the cash paid out; shares burned = all of the LP's shares.
      st.nav = st.nav > amt ? st.nav - amt : 0n;
      st.totalShares -= cur.shares;
      cur.shares = 0n;
      cur.principalWithdrawn += amt;
      break;
    }
    default: {
      const _exhaustive: never = e.kind;
      throw new Error(`unknown event kind ${String(_exhaustive)}`);
    }
  }
  if (st.nav < 0n) st.nav = 0n;
  if (st.totalShares < 0n) st.totalShares = 0n;
}

export class PoolLedger {
  private constructor(
    private readonly path: string,
    readonly poolPubkey: Uint8Array,
    private readonly poolSeed: Uint8Array,
    readonly network: UmbraNetwork,
    readonly usdcMint: string,
    private events: LedgerEvent[],
  ) {}

  /** Open an existing ledger file (verifying it) or create a fresh one. */
  static open(opts: {
    path: string;
    poolSeed: Uint8Array;
    poolPubkey: Uint8Array;
    network: UmbraNetwork;
    usdcMint: string;
  }): PoolLedger {
    if (existsSync(opts.path)) {
      const doc = JSON.parse(readFileSync(opts.path, "utf8")) as PoolLedgerDoc;
      if (doc.poolPubkey !== toBase58(opts.poolPubkey)) {
        throw new Error(`ledger ${opts.path} belongs to pool ${doc.poolPubkey}, not ${toBase58(opts.poolPubkey)}`);
      }
      const ledger = new PoolLedger(opts.path, opts.poolPubkey, opts.poolSeed, doc.network, doc.usdcMint, doc.events);
      ledger.verify(); // throws on tampering
      return ledger;
    }
    return new PoolLedger(opts.path, opts.poolPubkey, opts.poolSeed, opts.network, opts.usdcMint, []);
  }

  /** Verify the full signature + hash chain. Throws with the offending seq on failure. */
  verify(): void {
    let prevHash = GENESIS_HASH;
    let expectedSeq = 0;
    for (const e of this.events) {
      if (e.seq !== expectedSeq) throw new Error(`ledger tamper: expected seq ${expectedSeq}, got ${e.seq}`);
      const { poolSig, ...rest } = e;
      const ok = verifyEd25519(this.poolPubkey, eventSigningPayload(rest, prevHash), fromBase58(poolSig));
      if (!ok) throw new Error(`ledger tamper: bad signature on event seq ${e.seq}`);
      prevHash = sha256Hex(poolSig);
      expectedSeq += 1;
    }
  }

  private derive(): DerivedState {
    const st = emptyState();
    for (const e of this.events) applyEvent(st, e);
    return st;
  }

  /** Append a signed event and persist. Returns the stored event. */
  append(input: { kind: LedgerEvent["kind"]; lp?: string; amount: bigint; meta?: Record<string, unknown>; sigs: string[] }): LedgerEvent {
    const prevHash = this.events.length === 0 ? GENESIS_HASH : sha256Hex(this.events[this.events.length - 1]!.poolSig);
    const base: Omit<LedgerEvent, "poolSig"> = {
      seq: this.events.length,
      at: new Date().toISOString(),
      kind: input.kind,
      ...(input.lp !== undefined ? { lp: input.lp } : {}),
      amount: input.amount.toString(),
      ...(input.meta !== undefined ? { meta: input.meta } : {}),
      sigs: input.sigs,
    };
    const poolSig = toBase58(signEd25519(this.poolSeed, eventSigningPayload(base, prevHash)));
    const event: LedgerEvent = { ...base, poolSig };
    // Validate it applies cleanly before committing.
    const probe = this.derive();
    applyEvent(probe, event);
    this.events.push(event);
    this.persist(probe);
    return event;
  }

  private persist(st?: DerivedState): void {
    const s = st ?? this.derive();
    const entries: PoolLedgerDoc["entries"] = {};
    for (const [k, v] of s.entries) {
      entries[k] = {
        label: v.label,
        pubkey: v.pubkey,
        shares: v.shares.toString(),
        principalDeposited: v.principalDeposited.toString(),
        principalWithdrawn: v.principalWithdrawn.toString(),
      };
    }
    const doc: PoolLedgerDoc = {
      version: 1,
      poolPubkey: toBase58(this.poolPubkey),
      network: this.network,
      usdcMint: this.usdcMint,
      totalShares: s.totalShares.toString(),
      totalPremiumIn: s.totalPremiumIn.toString(),
      totalBreachOut: s.totalBreachOut.toString(),
      entries,
      events: this.events,
    };
    writeFileSync(this.path, JSON.stringify(doc, null, 2) + "\n");
  }

  // ── read helpers ──────────────────────────────────────────────────────────

  get nav(): bigint {
    return this.derive().nav;
  }
  get totalShares(): bigint {
    return this.derive().totalShares;
  }
  get totalPremiumIn(): bigint {
    return this.derive().totalPremiumIn;
  }
  get totalBreachOut(): bigint {
    return this.derive().totalBreachOut;
  }
  get lpCount(): number {
    let n = 0;
    for (const v of this.derive().entries.values()) if (v.shares > 0n) n += 1;
    return n;
  }
  entry(label: string): LedgerEntry | undefined {
    return this.derive().entries.get(label);
  }
  allEntries(): LedgerEntry[] {
    return [...this.derive().entries.values()];
  }
  eventsFor(label: string): LedgerEvent[] {
    return this.events.filter((e) => e.lp === label || e.kind === "premium" || e.kind === "breach");
  }
  allEvents(): LedgerEvent[] {
    return [...this.events];
  }

  /** Current redeemable value of an LP's shares, in USDC base units. */
  valueOf(label: string): bigint {
    const st = this.derive();
    const e = st.entries.get(label);
    if (!e || e.shares === 0n || st.totalShares === 0n) return 0n;
    return (e.shares * st.nav) / st.totalShares;
  }

  /** How many shares a deposit of `amount` would mint right now. */
  sharesForDeposit(amount: bigint): bigint {
    const st = this.derive();
    return st.nav <= 0n || st.totalShares === 0n ? amount : (amount * st.totalShares) / st.nav;
  }

  countByKind(kind: LedgerEvent["kind"]): number {
    return this.events.reduce((n, e) => (e.kind === kind ? n + 1 : n), 0);
  }
}
