/**
 * pact-umbra — confidential underwriting pools for Pact Network, on Umbra Privacy.
 *
 * Public API. See README.md for the pitch and DESIGN.md for the architecture and
 * the (honest) list of prototype limitations.
 */

export { UnderwritingPool } from "./UnderwritingPool.js";
export { PoolLedger } from "./ledger.js";
export {
  type UmbraGateway,
  MockUmbraGateway,
  RealUmbraGateway,
  makeGateway,
} from "./umbraGateway.js";
export {
  loadKeypair,
  generateFreshKeypair,
  signEd25519,
  verifyEd25519,
  toBase58,
  fromBase58,
  type LoadedKeypair,
} from "./keys.js";
export { fmtUsdc, parseUsdc, shortAddr } from "./format.js";
export {
  classifyCall,
  verdictClass,
  computeCoverage,
  payDefaultPoolConfig,
  demoPoolConfig,
  deterministicCoverageId,
  buildCoverageRegistration,
  registerCoverage,
  type PactVerdict,
  type CoverageClass,
  type CallResult,
  type ClassifyOpts,
  type FeeRecipient,
  type PactPoolConfig,
  type ComputedCoverage,
  type CoverageRegistrationPayload,
  type FacilitatorEnvelope,
  type FacilitatorResponse,
} from "./pact.js";
export type { CoverageInput, SettlementResult } from "./types.js";
export type {
  Usdc,
  UmbraNetwork,
  UnderwritingPoolConfig,
  Underwriter,
  LedgerEvent,
  LedgerEntry,
  PoolLedgerDoc,
  PublicView,
  LpView,
  PoolState,
  DepositReceipt,
  PremiumReceipt,
  BreachReceipt,
  WithdrawReceipt,
} from "./types.js";
