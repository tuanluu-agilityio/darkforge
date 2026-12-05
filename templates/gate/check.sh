#!/usr/bin/env bash
# Quality gate skeleton. Replace each not_configured with the project's real command
# (use `true` for a step the project does not have). Until then the gate fails.
# Prints the success marker as a whole line only when every step passed.
set -u
fail=0
step() {
  name=$1
  echo "== $name"
  shift
  "$@" || { echo "CHECK FAILED: $name"; fail=1; }
}
not_configured() {
  echo "GATE_NOT_CONFIGURED: this step is a placeholder; put the real command in scripts/check.sh"
  return 1
}
step build not_configured
step test not_configured
step lint not_configured
if [ "$fail" -ne 0 ]; then exit 1; fi
echo "{{successMarker}}"
