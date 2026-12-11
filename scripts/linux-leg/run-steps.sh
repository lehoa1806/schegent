#!/bin/sh
# Review gap GC-18 (2026-11-12) — what the Linux leg runs, inside the container.
#
# stdin is a tar of the tree under test (`git archive`, so a commit, never a dirty worktree). Each
# step's exit status is printed as `linux-leg: <step> rc=<n>`, and the container exits non-zero when
# any step failed, after running every step, so one run reports every red.
set -u
run_host="${LINUX_LEG_RUN_HOST:-0}"
case "$run_host" in
  0|1) ;;
  *)
    echo "linux-leg: invalid LINUX_LEG_RUN_HOST=${run_host} (expected 0 or 1)" >&2
    echo "linux-leg: host-extension-run ran=false reason=invalid-config"
    exit 2
    ;;
esac

mkdir -p work
# An empty or truncated archive must stop the leg, not run the steps against nothing.
tar -x -C work || exit 2
test -f work/package.json || { echo 'linux-leg: the archive carried no package.json' >&2; exit 2; }
cd work || exit 2

git config --global user.name 'Linux Leg'
git config --global user.email 'linux-leg@localhost'
git config --global init.defaultBranch main
git config --global maintenance.auto false
git config --global gc.auto 0
# `git archive` carries no history, and the census gates read `git ls-files`: commit the tree as
# extracted, before any install, so tracked means exactly what the archived commit tracked.
git init -q . && git add -A && git commit -q -m 'linux-leg: tree under test' || exit 2

failed=0
step() {
  name=$1
  shift
  "$@"
  rc=$?
  echo "linux-leg: ${name} rc=${rc}"
  if [ "$rc" -ne 0 ]; then failed=1; fi
}

step install npm ci --no-audit --no-fund
step install-webview npm --prefix webview-ui ci --no-audit --no-fund
# The host suite reads the built webview bundle and the generated SBOM; a fresh tree has neither, and
# the SBOM is generated from the host module graph that only the full build writes.
step build npm run build
step sbom npm run sbom
step typecheck npm run typecheck
step typecheck-tests npm run typecheck:tests
step lint npm run lint
step contracts npm run contracts:check
step test-host npm run test:host

# FR-R9-05 (FR-009, FR-010): optional Xvfb/Electron extension-host leg, always recording
# explicitly whether the extension host actually ran.
case "$run_host" in
  0)
    echo "linux-leg: host-extension-run ran=false reason=not-requested"
    ;;
  1)
    if command -v xvfb-run >/dev/null 2>&1; then
      xvfb-run -a -s "-screen 0 1280x1024x24" npm run test:integration
      host_rc=$?
      echo "linux-leg: test-integration rc=${host_rc}"
      echo "linux-leg: host-extension-run ran=true reason=executed rc=${host_rc}"
      if [ "$host_rc" -ne 0 ]; then failed=1; fi
    else
      echo "linux-leg: test-integration rc=127"
      echo "linux-leg: host-extension-run ran=false reason=xvfb-missing"
      failed=1
    fi
    ;;
esac

echo "linux-leg: $(uname -srm) node $(node --version)"
exit "$failed"
