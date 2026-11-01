#!/usr/bin/env bash
# Record a greedy-episode GIF from the training save every N episodes, at low
# priority, while the training process lives. Gallery: logs/gifs/index.html
#   scripts/gif_watch.sh TRAIN_PID [ROOMFILE] [EVERY_EPISODES] [TICKS]
cd "$(dirname "$0")/.."
PID=$1; ROOM=${2:-rooms/W47N5.live.json}; EVERY=${3:-20}; TICKS=${4:-20000}
SAVE=policies/extract.$(basename "$ROOM" | sed -E 's/\.live\.json$|\.json$//').json
last=-999999
while true; do
  alive=0; kill -0 "$PID" 2>/dev/null && alive=1
  eps=$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$SAVE')).episodesDone||0)}catch(e){console.log(-1)}")
  if [ "$eps" -ge 0 ] && { [ $((eps - last)) -ge "$EVERY" ] || [ $alive = 0 ]; } && [ "$eps" != "$last" ]; then
    nice -n 19 npx tsx src/rl/record_extract.ts "$ROOM" --ticks "$TICKS" --every 100 2>&1 | grep -v "npm notice"
    if [ -z "$opened" ] && [ -z "$GIF_NO_OPEN" ] && ls logs/gifs/*.gif >/dev/null 2>&1; then
      # explicit browser: this desktop maps text/html to Slack, so xdg-open on a file goes nowhere useful
      (command -v firefox >/dev/null && firefox --new-tab "file://$PWD/logs/gifs/index.html" || xdg-open "file://$PWD/logs/gifs/index.html") >/dev/null 2>&1 &
      opened=1
    fi
    last=$eps
  fi
  [ $alive = 0 ] && break
  sleep 30
done
echo "gif_watch: training process $PID ended"
