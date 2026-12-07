#!/usr/bin/env bash
# The local gate for a change that touches only web/.
#
# Usage: scripts/gate/web.sh [outdir]   (default .tmp/gate/<branch>)
set -u
here=$(dirname "$0")
out=${1:-.tmp/gate/$(git branch --show-current | tr / -)}
exec "$here/run.sh" "$out" \
  webcheck="task web:check" \
  webbuild="npm -w @circus/web run build" \
  lint="task lint"
