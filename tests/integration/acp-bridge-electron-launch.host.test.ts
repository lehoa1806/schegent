import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { openAcpConnection } from '../../src/services/acp-runtime/acp-client';
import { getBuiltinAcpProfile, resolveAcpProfileLaunch } from '../../src/services/acp-runtime/profiles';
import { spawnStdioTransport } from '../../src/services/acp-runtime/stdio-transport';

const EXTENSION_ID = 'schegent.schegent';

/**
 * 312 BUG-001 (FR-004, FR-015, SC-007) — real Electron extension-host launch proof for
 * `claude-acp-bridge` (`dist/acp-stdio-bridge.js`) via live `process.execPath`.
 *
 * Inside an Electron-based IDE extension host, `process.execPath` is an Electron helper binary.
 * Without `ELECTRON_RUN_AS_NODE=1` on the bridge env, spawning `process.execPath` fails immediately
 * before executing `dist/acp-stdio-bridge.js`. Conversely, the bridge must strip
 * `ELECTRON_RUN_AS_NODE` before spawning downstream provider CLIs.
 */
export async function run(): Promise<void> {
  assert.ok(
    typeof process.versions.electron === 'string' && process.versions.electron.length > 0,
    `expected Electron extension host (process.versions.electron missing; execPath=${process.execPath})`
  );

  const ext = vscode.extensions.getExtension(EXTENSION_ID);
  assert.ok(ext, `extension '${EXTENSION_ID}' not found in test host`);
  const bridgeScriptPath = path.join(ext.extensionPath, 'dist', 'acp-stdio-bridge.js');
  assert.ok(fs.existsSync(bridgeScriptPath), `built bridge missing at ${bridgeScriptPath}`);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schegent-acp-electron-host-'));
  try {
    const fakeCliPath = path.join(workDir, process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(fakeCliPath, '@echo off\r\nexit /b 0\r\n', 'utf8');
    } else {
      fs.writeFileSync(
        fakeCliPath,
        [
          '#!/bin/sh',
          'cat >/dev/null',
          'if [ -n "${ELECTRON_RUN_AS_NODE:-}" ]; then',
          '  echo "ELECTRON_RUN_AS_NODE leaked into child CLI" >&2',
          '  exit 42',
          'fi',
          'printf \'{"type":"system","subtype":"init","session_id":"prov-electron-host-1"}\\n\'',
          'printf \'{"type":"result","session_id":"prov-electron-host-1","stop_reason":"end_turn","result":"ok","usage":{"input_tokens":5,"output_tokens":3}}\\n\''
        ].join('\n') + '\n',
        { mode: 0o755 }
      );
    }

    // Deliberately omit ELECTRON_RUN_AS_NODE and nodeExecPath so resolveAcpProfileLaunch uses the
    // live Electron extension host's `process.execPath` and injects ELECTRON_RUN_AS_NODE=1 itself.
    const launch = resolveAcpProfileLaunch({
      kind: 'claude',
      resolvedCliPath: fakeCliPath,
      cwd: workDir,
      env: {
        HOME: workDir,
        PATH: process.env.PATH ?? '/usr/bin:/bin'
      },
      bridgeScriptPath
    });
    assert.equal(launch.command, process.execPath);
    assert.equal(launch.env['ELECTRON_RUN_AS_NODE'], '1');

    const opened = await openAcpConnection({
      profile: getBuiltinAcpProfile('claude', { platform: { os: 'darwin', arch: 'arm64' } }),
      generation: 1,
      launch: () => spawnStdioTransport(launch)
    });
    if (!opened.ok) {
      assert.fail(
        `openAcpConnection via Electron execPath (${process.execPath}) failed: ${JSON.stringify(opened)}`
      );
    }

    try {
      const desc = opened.connection.describe();
      assert.equal(desc.state, 'ready');
      assert.equal(desc.capabilities?.protocolVersion, 1);

      const session = await opened.connection.newSession(workDir);
      if (!session.ok) {
        assert.fail(`session/new failed: ${JSON.stringify(session)}`);
      }

      if (process.platform !== 'win32') {
        const turn = await opened.connection.prompt({
          sessionId: session.sessionId,
          attemptId: 'att-electron-host-1',
          rootId: 'run-electron-host-1',
          blocks: [{ type: 'text', text: 'verify electron bridge launch' }]
        });
        assert.deepEqual(turn, {
          kind: 'completed',
          turnId: 'turn-1-1',
          stopReason: 'end_turn',
          hostValidationRequired: true
        });
        assert.equal(opened.connection.providerSessionIdOf(session.sessionId), 'prov-electron-host-1');
      }
    } finally {
      await opened.connection.close();
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  console.log(
    `acp-bridge-electron-launch: verified dist/acp-stdio-bridge.js handshake + turn under Electron ${process.versions.electron}`
  );
}

