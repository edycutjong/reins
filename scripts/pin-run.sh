#!/usr/bin/env bash
# Reproduce the policy-pin proof: pin → plan shows "match" → the policy file changes → "mismatch" → owner revokes →
# "revoked". NETWORK=local needs `solana-test-validator` running; NETWORK=devnet needs a funded devnet owner key.
#   OWNER_KEY=~/.config/solana/devnet.json NETWORK=local scripts/pin-run.sh [out.json]
set -euo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
NETWORK=${NETWORK:-local}; OWNER_KEY=${OWNER_KEY:?owner keypair path}
OUT=${1:-$HERE/evidence/pin/$NETWORK.json}
WORK=$(mktemp -d); mkdir -p "$(dirname "$OUT")"
cp "$HERE/policies/page.json" "$WORK/policy.json"
OWNER=$(node -e 'import("@solana/kit").then(async k=>console.log((await k.createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))))).address))' "$OWNER_KEY")
export REINS_POLICY="$WORK/policy.json" REINS_JOURNAL="$WORK/journal.jsonl" REINS_TIERB_DIR="$WORK/no-tier-b" REINS_PIN_OWNER="$OWNER" REINS_PIN_NETWORK="$NETWORK"
cli() { node "$HERE/src/cli.mjs" "$@"; }
planpin() { cli plan SOL long 250 --lev 5 --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);console.log(JSON.stringify({verdict:r.verdict,pin:r.pin}))})'; }
step() { echo "{\"step\":\"$1\",\"at\":\"$(date -u +%FT%TZ)\",\"out\":$2}"; }
{
  echo "["
  step "1 owner pins the policy" "$(cli pin --owner-key "$OWNER_KEY" --network "$NETWORK")"; echo ","
  step "2 plan: pin status" "$(planpin)"; echo ","
  node -e 'const f=process.argv[1],p=JSON.parse(require("fs").readFileSync(f));p.minLiqDistancePct=5;require("fs").writeFileSync(f,JSON.stringify(p,null,2))' "$WORK/policy.json"
  step "3 the policy file is loosened (floor 15 % -> 5 %), plan again in a fresh process" "$(planpin)"; echo ","
  step "4 owner revokes" "$(cli pin --owner-key "$OWNER_KEY" --network "$NETWORK" --revoke)"; echo ","
  step "5 plan: pin status" "$(planpin)"
  echo "]"
} | sed "s#$WORK#<run>#g; s#$HOME#~#g" > "$OUT"
echo "saved $OUT"
