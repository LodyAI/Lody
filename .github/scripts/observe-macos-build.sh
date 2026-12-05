#!/usr/bin/env bash
set -euo pipefail

# Raise the macOS open-file descriptor limit (defaults to 256 on hosted runners)
# so @electron/osx-sign's parallel bundle walk does not fail with EMFILE.
current_nofile="$(ulimit -n 2>/dev/null || echo 0)"
if [[ "${current_nofile}" =~ ^[0-9]+$ ]] && (( current_nofile < 65536 )); then
  ulimit -n 65536 2>/dev/null || ulimit -n 10240 2>/dev/null || true
fi

observe_memory() {
  echo 'macOS build memory snapshot'
  echo "ulimit -n: $(ulimit -n || true)"
  sysctl -n hw.memsize || true
  sysctl vm.swapusage || true
  vm_stat || true
}

finish_observation() {
  local build_status=$?
  observe_memory
  exit "$build_status"
}

observe_memory
trap finish_observation EXIT
/usr/bin/time -l "$@"
