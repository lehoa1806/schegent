#!/bin/sh
# Review gap GC-18 (2026-11-12) — a second platform for the unit tier, run locally.
#
# Hosted CI was retired by operator decision (FR-R3-099), so every gate ran on one macOS machine.
# This builds `scripts/linux-leg/Dockerfile` and runs the install, the build, the SBOM, both
# typechecks, lint, `contracts:check` and `test:host` (scripts/linux-leg/run-steps.sh) on Linux
# against a commit (default HEAD), piped in with `git archive`. It refuses to
# run while its own files differ from HEAD, so neither the tree under test nor the harness that
# judges it can carry uncommitted work.
#
# Usage: scripts/linux-leg.sh [--with-host] [<commit>]       (npm run verify:linux)
#
# By default, runs the unit tier only and records `host-extension-run ran=false reason=not-requested`.
# Pass `--with-host` to build the opt-in Xvfb/Electron host image and run `test:integration` inside
# `xvfb-run`, recording `host-extension-run ran=true reason=executed rc=<n>` (or `ran=false
# reason=xvfb-missing` on missing prerequisite). Even with `--with-host`, a container leg without
# a real Linux desktop/CLI observation does not by itself move Linux out of `unobserved` in
# `docs/release/qualification-matrix.md` (`docs/operations/platform-observation-record.md`).
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
WITH_HOST=0
REV=""
for arg in "$@"; do
  case "$arg" in
    --with-host)
      WITH_HOST=1
      ;;
    -h|--help)
      echo "usage: sh scripts/linux-leg.sh [--with-host] [<commit>]" >&2
      exit 0
      ;;
    -*)
      echo "linux-leg: unknown option '$arg' (usage: sh scripts/linux-leg.sh [--with-host] [<commit>])" >&2
      exit 2
      ;;
    *)
      if [ -n "$REV" ]; then
        echo "linux-leg: unexpected extra argument '$arg' (usage: sh scripts/linux-leg.sh [--with-host] [<commit>])" >&2
        exit 2
      fi
      REV=$arg
      ;;
  esac
done
REV=${REV:-HEAD}
PINNED_NODE=24.19.0
if [ "$WITH_HOST" -eq 1 ]; then
  IMAGE=schegent-linux-leg:node-24.19.0-host
else
  IMAGE=schegent-linux-leg:node-24.19.0
fi
HARNESS_PATHS='scripts/linux-leg.sh scripts/linux-leg'

COMMIT=$(git -C "$ROOT" rev-parse --verify "${REV}^{commit}")

# The pin is checked against the commit under test, not the working tree.
COMMIT_NODE=$(git -C "$ROOT" show "${COMMIT}:.nvmrc" | tr -d '[:space:]')
if [ "$COMMIT_NODE" != "$PINNED_NODE" ]; then
  echo "linux-leg: $COMMIT pins Node $COMMIT_NODE in .nvmrc but the image pins $PINNED_NODE; update scripts/linux-leg/Dockerfile and this script together." >&2
  exit 2
fi

# The image is built from the working tree's harness, so that harness must be HEAD's.
# shellcheck disable=SC2086 # HARNESS_PATHS is a fixed list of pathspecs.
if ! git -C "$ROOT" diff --quiet HEAD -- $HARNESS_PATHS \
  || [ -n "$(git -C "$ROOT" status --porcelain --untracked-files=all -- $HARNESS_PATHS)" ]; then
  echo "linux-leg: the harness ($HARNESS_PATHS) has uncommitted changes; commit them and run again." >&2
  exit 2
fi

if ! docker info >/dev/null 2>&1; then
  echo "linux-leg: no Docker daemon answered; start Docker (or OrbStack) and run again." >&2
  exit 2
fi

# The archive is written to a file first: piped straight into `docker run`, a failed `git archive`
# would hand the container an empty or truncated tree and only the container's exit would show.
TAR=$(mktemp "${TMPDIR:-/tmp}/linux-leg.XXXXXX")
trap 'rm -f "$TAR"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
git -C "$ROOT" archive --format=tar --output="$TAR" "$COMMIT"

echo "linux-leg: building $IMAGE (WITH_HOST=$WITH_HOST)"
docker build --quiet --build-arg "WITH_HOST=$WITH_HOST" --tag "$IMAGE" "$ROOT/scripts/linux-leg" >/dev/null
echo "linux-leg: running against $COMMIT (LINUX_LEG_RUN_HOST=$WITH_HOST)"
# --init: PID 1 forwards signals and reaps the orphans the process-tree tests leave behind.
# --cap-drop=ALL / no-new-privileges: defense-in-depth containment, especially when --with-host
# runs Electron with --no-sandbox inside the container.
docker run --rm -i --init --cap-drop=ALL --security-opt=no-new-privileges:true -e "LINUX_LEG_RUN_HOST=$WITH_HOST" "$IMAGE" < "$TAR"
