#!/bin/sh
# Connects the mod to the two journals of its run, in $RELAY_RUN_DIR:
#   commands.jsonl  written by the relay, printed here
#   events.jsonl    written here from what the mod sends
# First it prints which commands were taken before and which inputs were taken
# back, so that a reloaded mod skips them.
cd "$RELAY_RUN_DIR" || exit 1
touch commands.jsonl events.jsonl
echo $$ > bridge
grep -hE '"type":"(taken|input-recalled)"' events.jsonl
tail --pid=$$ -n +1 -F commands.jsonl 2>/dev/null &
tail=$!
trap 'kill $tail 2>/dev/null' EXIT
cat >> events.jsonl
# The mod is gone. That is normal if Claude Code is ending or has loaded the mod
# again; otherwise the relay has to know that nobody listens any more.
kill $tail
for i in 1 2 3 4 5; do
  sleep 1
  [ "$(cat bridge)" = $$ ] && kill -0 "$PPID" 2>/dev/null || exit 0
done
printf '\n{"type":"detached","reason":"The relay mod stopped inside Claude Code."}\n' >> events.jsonl
