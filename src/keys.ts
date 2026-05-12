/**
 * Keypair loading + Ed25519 sign/verify helpers.
 *
 * We deliberately avoid pulling in the full @solana/kit signing stack here so the
 * ledger can be signed/verified with Node's built-in crypto. A Solana keypair is
 * an Ed25519 key: 32-byte seed (secret) + 32-byte public key. A "keypair file" is
 * the 64-byte concatenation as a JSON number array (Solana CLI format).
 */

import { readFileSync } from "node:fs";
import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import bs58 from "bs58";

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface LoadedKeypair {
  /** 32-byte Ed25519 seed (the "secret key" in Solana terms is seed||pubkey). */
  seed: Uint8Array;
  /** 32-byte Ed25519 public key. */
  publicKey: Uint8Array;
  /** Base58 public key (Solana address). */
  address: string;
}

/** Accepts: a path to a Solana keypair JSON, a 64-byte secret (seed||pubkey), or a 32-byte seed. */
export function loadKeypair(input: string | Uint8Array): LoadedKeypair {
  let bytes: Uint8Array;
  if (typeof input === "string") {
    const looksLikePath = !input.trim().startsWith("[");
    const raw = looksLikePath ? readFileSync(input, "utf8") : input;
    const arr = JSON.parse(raw) as number[];
    bytes = Uint8Array.from(arr);
  } else {
    bytes = input;
  }
  if (bytes.length === 64) {
    return fromSeedAndPub(bytes.slice(0, 32), bytes.slice(32, 64));
  }
  if (bytes.length === 32) {
    return fromSeed(bytes);
  }
  throw new Error(`unsupported keypair length ${bytes.length}; expected 32 (seed) or 64 (seed||pubkey)`);
}

function privKeyObjFromSeed(seed: Uint8Array): KeyObject {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seed)]),
    format: "der",
    type: "pkcs8",
  });
}

function pubBytesFromPrivObj(priv: KeyObject): Uint8Array {
  const spki = createPublicKey(priv).export({ format: "der", type: "spki" }) as Buffer;
  return Uint8Array.from(spki.subarray(SPKI_ED25519_PREFIX.length));
}

function fromSeed(seed: Uint8Array): LoadedKeypair {
  const priv = privKeyObjFromSeed(seed);
  const publicKey = pubBytesFromPrivObj(priv);
  return { seed, publicKey, address: bs58.encode(publicKey) };
}

function fromSeedAndPub(seed: Uint8Array, pub: Uint8Array): LoadedKeypair {
  // Trust the provided pubkey but sanity-check against the derived one.
  const derived = fromSeed(seed);
  if (bs58.encode(derived.publicKey) !== bs58.encode(pub)) {
    throw new Error("keypair file is inconsistent: pubkey does not match seed");
  }
  return derived;
}

export function signEd25519(seed: Uint8Array, message: Uint8Array): Uint8Array {
  return Uint8Array.from(sign(null, Buffer.from(message), privKeyObjFromSeed(seed)));
}

export function verifyEd25519(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  const spki = Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(publicKey)]);
  const pubObj = createPublicKey({ key: spki, format: "der", type: "spki" });
  return verify(null, Buffer.from(message), pubObj, Buffer.from(signature));
}

export const toBase58 = (b: Uint8Array): string => bs58.encode(b);
export const fromBase58 = (s: string): Uint8Array => bs58.decode(s);

/** Generate a fresh, single-use Ed25519 keypair (for unlinkable withdrawal destinations). */
export function generateFreshKeypair(): LoadedKeypair {
  // 32 random bytes is a valid Ed25519 seed.
  const seed = new Uint8Array(32);
  globalThis.crypto.getRandomValues(seed);
  return fromSeed(seed);
}
