/**
 * R-24 — Default production `AcpRuntimePorts` binding wired from `src/activation/`
 * (and integration/unit tests) into `AcpBackedRunner`, decoupling `src/runner/` from
 * `src/services/`.
 *
 * Zero `vscode` imports.
 */

import type { AcpRuntimePorts } from '../../contracts/acp-runner-ports';
import { openAcpConnection } from './acp-client';
import { createRunnerObservationBridge } from './client-guards';
import { resolveAcpProfileLaunch } from './profiles';
import { spawnStdioTransport } from './stdio-transport';
import { verifyAcpTransportTeardown } from '../containment-qualification/acp-authority-gate';
import { verifyNegotiatedHandoffCapabilities } from '../phase-context/phase-context-helpers';

export const DEFAULT_ACP_RUNTIME_PORTS: AcpRuntimePorts = Object.freeze({
  openAcpConnection,
  spawnStdioTransport,
  verifyAcpTransportTeardown,
  resolveAcpProfileLaunch,
  createRunnerObservationBridge,
  verifyNegotiatedHandoffCapabilities
});
