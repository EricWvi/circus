#!/usr/bin/env bash
# Runs named commands one after another in the current directory and writes
# each one's output to <outdir>/<name>.log and a summary to
# <outdir>/summary.tsv (name, exit code, seconds). Before each command it
# waits until the 1-minute load average is below 16, so a busy machine
# delays a step instead of slowing it down.
#
# Usage: scripts/gate/run.sh <outdir> <name>=<command> ...
set -u
out=$1; shift
mkdir -p "$out"
: > "$out/summary.tsv"
for spec in "$@"; do
  name=${spec%%=*}; cmd=${spec#*=}
  until awk '{exit !($1<16)}' /proc/loadavg; do sleep 20; done
  start=$(date +%s)
  bash -c "$cmd" > "$out/$name.log" 2>&1
  rc=$?
  printf '%s\t%s\t%ss\n' "$name" "$rc" "$(( $(date +%s) - start ))" >> "$out/summary.tsv"
done
cat "$out/summary.tsv"
