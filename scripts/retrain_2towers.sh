#!/usr/bin/env bash
# Retrain after a regime change (second tower, 2026-11-01): colony knobs first
# with every class frozen, then miners alone, then haulers alone.
cd "$(dirname "$0")/.."
set -e
node -e '
const fs=require("fs"); const f="policies/extract.W47N5.json"; const s=JSON.parse(fs.readFileSync(f));
for (const k of s.knobs) if (["upgraders","haulers","miners","reserve","linkSend"].includes(k.name)) for (const a of k.arms) a.n=Math.min(a.n,2);
fs.writeFileSync(f, JSON.stringify(s,null,1));'
EXTRACT_FREEZE=miner,hauler,builder EXTRACT_EXPLORE=upgraders,haulers,miners,reserve,linkSend \
  npx tsx src/rl/train_extract.ts rooms/W47N5.live.json 300 --ticks 20000 > logs/train_2t_colony.log 2>&1
# reopen some exploration for the classes (keep what they know)
for t in miner hauler; do [ -f policies/${t}_extract_q.json ] && node -e 'const fs=require("fs"),f=process.argv[1],s=JSON.parse(fs.readFileSync(f)); s.episodes=Math.min(s.episodes,100); fs.writeFileSync(f,JSON.stringify(s))' policies/${t}_extract_q.json; done
scripts/solo_pipeline.sh
echo "retrain done"
