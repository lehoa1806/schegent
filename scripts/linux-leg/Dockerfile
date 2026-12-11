# Review gap GC-18 (2026-11-12) — the local Linux verification leg's image.
#
# A one-shot verification container, not a service: it runs the steps in `run-steps.sh` against a
# tree piped in on stdin and exits. There is nothing to health-check, so HEALTHCHECK is NONE.
# It is one stage on purpose: nothing is built here to be shipped, so a second stage would copy
# the same toolchain into itself.
#
# The Node version matches `.nvmrc`; `scripts/linux-leg.sh` refuses to build when they differ.
# Reproducibility caveat (FR-R7-14 / 14-13): this base image uses a versioned floating tag
# (`node:24.19.0-bookworm-slim`, not a pinned manifest digest) and installs OS packages from live
# Debian apt repositories at container build time. A fresh `docker build` therefore tracks upstream
# Debian/base-image security rebuilds rather than reproducing bit-identical OS layers; local runs
# remain an observed Linux arm64 unit-tier check, not a hermetic reproducible build.
FROM node:24.19.0-bookworm-slim

# FR-R9-05 (FR-009): opt-in Xvfb/Electron extension-host dependencies (default 0 keeps the unit-tier
# image lean and unchanged).
ARG WITH_HOST=0

# git: the host suite drives real repositories (lanes, checkpoints, diff bases).
# procps: `ps` and `pgrep`. The product reads process start times and resource use with `ps`
# (src/services/process-liveness.ts, src/telemetry/platform/platform-ps.ts) and the process-tree
# tests count strays with `pgrep`; the slim image ships neither, which a desktop Linux does.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates procps \
  && if [ "$WITH_HOST" = "1" ]; then \
       apt-get install -y --no-install-recommends \
         xvfb xauth \
         libasound2 libatk-bridge2.0-0 libatk1.0-0 libcups2 libdbus-1-3 \
         libdrm2 libgbm1 libgtk-3-0 libnspr4 libnss3 libsecret-1-0 \
         libxcomposite1 libxdamage1 libxfixes3 libxkbcommon0 libxkbfile1 \
         libxrandr2 libxshmfence1 libxss1 xdg-utils; \
     fi \
  && rm -rf /var/lib/apt/lists/*

# The image's own non-root user; the suite never needs root.
USER node
WORKDIR /home/node

COPY --chown=node:node run-steps.sh /home/node/run-steps.sh

HEALTHCHECK NONE
ENTRYPOINT ["/bin/sh", "/home/node/run-steps.sh"]
