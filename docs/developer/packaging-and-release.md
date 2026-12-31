# Packaging and Release

This guide explains how local VSIX packaging, SBOM and third-party notices generation, license verification, local gate recording, backend canaries, and dependency advisory comparison work inside this repository. For the end-to-end candidate release checklist, see [RELEASE.md](../../RELEASE.md).

<!-- Source: ../../RELEASE.md -->
<!-- Source: ../../scripts/check-vsix-smoke.mjs -->
<!-- Source: ../../scripts/check-licenses.mjs -->
<!-- Source: ../../scripts/record-gate-run.mjs -->
<!-- Source: ../../scripts/advisory-diff.mjs -->

## VSIX packaging and allowlist ceilings

To build a local trial VSIX from a clean checkout:

```bash
nvm use
npm ci
npm --prefix webview-ui ci
npm run build
npm run package
```

`npm run package` (which requires `npm run build` first so `dist/module-graph/*.json` exists) runs:
1. `npm run sbom` (`scripts/generate-sbom.mjs`) — generates CycloneDX SBOM `schegent-sbom.cdx.json` from `package-lock.json`, `webview-ui/package-lock.json`, and `dist/module-graph/*.json`.
2. `npm run notices` (`scripts/third-party-notices.mjs`) — generates `THIRD-PARTY-NOTICES.md` from installed module graphs and package license files.
3. `vsce package --no-dependencies` — packages only files permitted by `.vscodeignore`.

`npm run package:smoke` (`scripts/check-vsix-smoke.mjs`) verifies the packaged archive against the strict allowlist:
- Required packaged files include `extension/LICENSE.md`, `extension/RELEASE.md`, `extension/SECURITY.md`, `extension/readme.md`, `extension/THIRD-PARTY-NOTICES.md`, `extension/schegent-sbom.cdx.json`, `extension/package.json`, `extension/dist/extension.js`, `extension/dist/acp-stdio-bridge.js`, `extension/dist/webview/`, and `extension/assets/`.
- Hard size ceilings: **2 MiB compressed** VSIX archive and **8 MiB uncompressed** total contents.
- Refuses to package if build module-graph outputs are missing (`npm run build` must run first).

## License review and structural `license:check`

Schegent is distributed under the MIT License (`LICENSE.md`, matching `"license": "MIT"` in `package.json`).

`npm run license:check` (`scripts/check-licenses.mjs`) verifies three structural facts: `LICENSE.md` exists, this license record exists, and the manifest `license` field matches. It does **not** audit transitive npm dependency licenses; third-party dependency license attribution is generated at package time into `THIRD-PARTY-NOTICES.md` by `npm run notices`.

## Local gate recording (`gate:record` and `gate:distance`)

Because no hosted GitHub Actions CI runs on pull requests or tags, verification evidence is recorded locally at a clean commit head:

```bash
npm run gate:record
```

- Runs `npm run gate` with the live wall clock (refuses deterministic clock overrides `SCHEGENT_DETERMINISTIC_CLOCK` / `SCHEGENT_REFERENCE_TIME`).
- Writes untracked `.gate-attestation.json` recording the exact `HEAD` commit hash, clean-tree status, exact command (`npm run gate`), Node/npm versions, lockfile SHA-256 digests, and exit code.
- Check how many commits `HEAD` has moved past the newest local gate record anytime via:

```bash
npm run gate:distance
```

(`gate:distance` is report-only and always exits `0`.)

## Backend canary qualification

- **Offline fixture canary (zero provider cost):**

  ```bash
  npm run build
  npm run canary -- --fixture
  ```

- **Live backend qualification:** Requires installed, authenticated `claude`, `codex`, and/or `agy` CLIs and writes untracked `.backend-qualification.json` (14-day freshness window bound to CLI versions and build/source fingerprints):

  ```bash
  npm run canary
  npm run qualification:status
  ```

  Live qualification records observed results in [Backend qualification log](../reference/backend-qualification-log.md).

## Dependency advisory comparison (`security:advisory-diff`)

`npm run security:audit` queries the npm registry for current advisories in both root and `webview-ui` lockfiles. `npm run security:advisory-diff` (`scripts/advisory-diff.mjs`, report-only and not part of `npm run gate`) captures deterministic advisory snapshots and diffs a candidate commit against an explicit base commit:

```bash
mkdir -p .release/advisories
npm run security:advisory-diff -- capture --tree root --commit HEAD --out .release/advisories/root.capture.json
npm run security:advisory-diff -- capture --tree webview-ui --commit HEAD --out .release/advisories/webview.capture.json
```

Tracked advisory dispositions live in [Advisory dispositions](../reference/advisory-dispositions.md) and [advisory-dispositions.json](../reference/advisory-dispositions.json). Advisory captures must be complete and at most 7 days old when preparing a release candidate; pass both captures explicitly to `npm run release`:

```bash
npm run release -- --advisory-capture root=.release/advisories/root.capture.json --advisory-capture webview-ui=.release/advisories/webview.capture.json
```
