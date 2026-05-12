#!/usr/bin/env bash
# pact-umbra demo — confidential underwriting pools for Pact Network, on Umbra Privacy.
#
# Runs entirely in MOCK mode (in-memory; ledger math is real, Umbra/Solana calls
# are stubbed and printed as [MOCK]). Screen-record this.
#
# For the real thing on devnet, see README.md and `npm run smoke` with the
# PACT_UMBRA_* env vars set.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"

CFG="$DIR/.demo.config.json"
LEDGER="$DIR/.demo-ledger.json"

cyan()  { printf "\033[1;36m%s\033[0m\n" "$*"; }
dim()   { printf "\033[2m%s\033[0m\n" "$*"; }
type_cmd() {
  printf "\033[1;37m$ \033[0m"
  local s="$*"
  for ((i=0; i<${#s}; i++)); do printf "%s" "${s:$i:1}"; sleep 0.012; done
  printf "\n"
}
# subcommand first, then args; --config/--ledger are appended (and not echoed).
run() { local sub="$1"; shift; type_cmd "pact-umbra ${sub} ${*}"; npx tsx src/cli.ts "$sub" "$@" --config "$CFG" --ledger "$LEDGER"; echo; sleep 1; }

rm -f "$CFG" "$LEDGER"
clear
cyan "════════════════════════════════════════════════════════════════════"
cyan " pact-umbra — a confidential underwriting pool for Pact Network"
cyan "════════════════════════════════════════════════════════════════════"
dim  " A Pact pool is a USDC capital pool: underwriters (LPs) deposit, a"
dim  " coverage sale pays a premium in, a breach pays a refund out. Today"
dim  " all of that is public on-chain. Here the capital lives in an Umbra"
dim  " encrypted balance — amounts and cashflows are hidden."
echo
sleep 2

run init --force
run deposit alice 1000
run deposit bob 3000
dim "  → pool NAV 4000 USDC; alice owns 25%, bob 75% — but none of that is visible on-chain."
echo; sleep 1

run premium 200 --id cov-1001
dim "  → a coverage sale: 200 USDC premium shielded into the pool, accrues pro-rata."
echo; sleep 1

run breach 120 --id cov-1007
dim "  → a covered x402 call breached: 120 USDC refunded to the agent; loss socialized."
echo; sleep 1

cyan "──────────────────────────────────────────────────────────────"
cyan " What an on-chain observer sees:"
cyan "──────────────────────────────────────────────────────────────"
run public
sleep 1

cyan "──────────────────────────────────────────────────────────────"
cyan " What alice (and only alice) can compute:"
cyan "──────────────────────────────────────────────────────────────"
run view alice
run view bob
sleep 1

run withdraw alice
dim "  → alice exits to a FRESH address — her exit can't be linked to her deposit."
echo; sleep 1
run withdraw bob

run state
run verify

cyan "════════════════════════════════════════════════════════════════════"
cyan " Public chain: a handful of Umbra txs with hidden amounts."
cyan " Pool operator + each LP: full books. That's the point."
cyan "════════════════════════════════════════════════════════════════════"
rm -f "$CFG" "$LEDGER"
