#!/usr/bin/env bash
# Class-by-class refinement (Dennis, 2026-11-01): colony knobs held (--knob-eps 0),
# one class learns while the others play frozen. Phase 1 miners, phase 2 haulers.
cd "$(dirname "$0")/.."
set -e
EXTRACT_FREEZE=hauler,builder npx tsx src/rl/train_extract.ts rooms/W47N5.live.json ${MINER_EPS:-600} --ticks 20000 --knob-eps 0 > logs/train_solo_miner.log 2>&1
cp policies/miner_extract_q.json policies/miner_extract_q.solo-phase1.json
# phase 2: haulers re-open exploration a little (eps ~0.2), keep what they know
node -e 'const fs=require("fs"),f="policies/hauler_extract_q.json",s=JSON.parse(fs.readFileSync(f)); s.episodes=Math.min(s.episodes,100); fs.writeFileSync(f,JSON.stringify(s))'
EXTRACT_FREEZE=miner,builder npx tsx src/rl/train_extract.ts rooms/W47N5.live.json ${HAULER_EPS:-300} --ticks 20000 --knob-eps 0 > logs/train_solo_hauler.log 2>&1
echo "solo pipeline done"
