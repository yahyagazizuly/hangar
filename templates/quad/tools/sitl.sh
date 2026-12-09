#!/usr/bin/env bash
# Start ArduCopter SITL configured like the real drone (sitl/hangar.parm).
#   mission code  → tcp:127.0.0.1:5760
#   Hangar viewer → tcp:127.0.0.1:5762
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
AP="${HANGAR_ARDUPILOT:-$HOME/Hangar/ardupilot}"
BIN="$AP/build/sitl/bin/arducopter"
if [ ! -x "$BIN" ]; then
  echo "ArduCopter SITL not found at $BIN"
  echo "Build it: cd $AP && ./waf configure --board sitl && ./waf copter"
  exit 1
fi
# Ports are fixed, so only one SITL can run: stop a previous one (e.g. from a closed terminal tab).
pkill -f "build/sitl/bin/arducopter" 2>/dev/null && sleep 1 || true
mkdir -p "$ROOT/.sitl"
cd "$ROOT/.sitl"
echo "ArduCopter SITL — mission: tcp:127.0.0.1:5760 · Hangar: tcp:127.0.0.1:5762"
exec "$BIN" --model quad --speedup "${SPEEDUP:-1}" \
  --home "${SITL_HOME:--35.363261,149.165230,584,0}" \
  --defaults "$AP/Tools/autotest/default_params/copter.parm,$ROOT/sitl/hangar.parm" \
  --serial0 tcp:0 --wipe -I0
