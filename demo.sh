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
dim  " A Pact pool is a USDC capital pool: underwriters (LPs) deposit; when an"
dim  " agent buys coverage on an x402 call a flat premium goes in; if the call"
dim  " breaches the pool refunds the agent; else the premium accrues to LPs"
dim  " (Treasury takes a cut). Today all of that is public on-chain. Here the"
dim  " capital lives in an Umbra encrypted balance — amounts/cashflows hidden."
echo
sleep 2

run init --force
run deposit alice 1000
run deposit bob 3000
dim "  → pool NAV 4000 USDC; alice owns 25%, bob 75% — none of that visible on-chain."
echo; sleep 1

cyan "  An agent makes paid x402 calls; each settles through Pact's flow"
cyan "  (classifier → computeCoverage → settle_batch semantics) against this pool:"
echo
run cover 0.05 --status 200 --id call-1
dim "  → 200 OK → verdict 'ok' → \$1.00 premium charged to the agent, \$0.10 to Treasury, \$0.90 accrues to LPs."
echo; sleep 1
run cover 0.05 --status 503 --id call-2
dim "  → 503 → verdict 'server_error' → BREACH: premium charged AND the \$0.05 the agent paid is refunded."
echo; sleep 1
run cover 0.05 --slow --budget 800 --id call-3
dim "  → slow 200 → verdict 'latency_breach' → BREACH again (latency SLA missed)."
echo; sleep 1
run cover 0.05 --status 404 --id call-4
dim "  → 404 → verdict 'client_error' → UNCOVERED: the agent's mistake, pool does nothing."
echo; sleep 1

cyan "──────────────────────────────────────────────────────────────"
cyan " What an on-chain observer sees (≈ nothing):"
cyan "──────────────────────────────────────────────────────────────"
run public
sleep 1

cyan "──────────────────────────────────────────────────────────────"
cyan " What each LP (and only they) can compute:"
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
