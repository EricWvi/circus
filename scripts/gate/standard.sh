#!/usr/bin/env bash
# The local acceptance gate for a change before it goes to CI: the CI checks
# that run quickly on one machine, one after another. The e2e race groups and
# the -race -cpu=1 run are left to the nightly workflow.
#
# Usage: scripts/gate/standard.sh [outdir]   (default .tmp/gate/<branch>)
# Run it from the root of the worktree under test, with nothing else heavy
# running on the machine.
set -u
here=$(dirname "$0")
out=${1:-.tmp/gate/$(git branch --show-current | tr / -)}
exec "$here/run.sh" "$out" \
  checkgen="task check-gen" \
  lint="task lint" \
  build="task build" \
  race="go test -race -gcflags='modernc.org/...=-d=checkptr=0' ./..." \
  e2e="task e2e" \
  worker="task worker:test" \
  webcheck="task web:check" \
  webbuild="npm -w @circus/web run build" \
  scripts="node --test scripts/*.test.mjs" \
  wpkg="task worker:package" \
  fakeworker="go test -tags dev ./cmd/circus-fakeworker/ ./internal/testutil/fakeworker/" \
  e2evet="go vet -tags e2e ./..."
