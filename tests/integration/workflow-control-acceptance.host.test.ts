import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { renderDashboardHtml } from '../../src/ui/dashboard/dashboard-html';
import {
  ControlLedgerStore,
  lookupRecord
} from '../../src/services/workflow-execution/control-ledger-store';
import { ControlAttemptAdmissionService } from '../../src/services/workflow-execution/control-attempt-admission';
import { CandidateBlockExecutor } from '../../src/services/workflow-execution/candidate-block-executor';
import { ControlCommandService } from '../../src/services/workflow-execution/control-command-service';
import { RepeatExecutor } from '../../src/services/workflow-execution/repeat-executor';
import { ForEachExecutor } from '../../src/services/workflow-execution/foreach-executor';
import { SqliteApplicationStore } from '../../src/services/sqlite-store';
import { resolveRepeatControlDefaults } from '../../src/contracts/workflow-controls';
import {
  createFixtureMemoryMemento,
  createInjectableControlClock,
  makeFixtureFence
} from '../fixtures/workflow-control/workflow-control-fixtures';

const EXTENSION_ID = 'schegent.schegent';
const CSP_META_RE = /<meta\s+http-equiv=["']Content-Security-Policy["']/i;

const WORKFLOW_CONTROL_BUNDLE_MARKERS = [
  'candidate-block-editor',
  'candidate-block-inspector',
  'toggle-repeat-control',
  'repeat-node-projection-',
  'foreach-node-projection-',
  'foreach-error-summary-'
] as const;

function readJavaScriptTree(root: string): string {
  if (!fs.existsSync(root)) return '';
  const sources: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        sources.push(fs.readFileSync(fullPath, 'utf8'));
      }
    }
  };
  visit(root);
  return sources.join('\n');
}

/**
 * FR-R5-F35 (F35-T05, SPEC-13) — Real VS Code extension-host qualification for
 * Workflow Control Flow, Repetition, and Backend Recovery (`F23`–`F34`).
 */
export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension(EXTENSION_ID);
  assert.ok(ext, `extension '${EXTENSION_ID}' not found in test host`);
  await ext.activate();

  const extensionRoot = ext.extensionPath;
  const bundleDir = path.join(extensionRoot, 'dist', 'webview');

  const panel = vscode.window.createWebviewPanel(
    'schegent.workflowControl.integration.test',
    'Schegent Workflow Control Integration Test',
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.file(bundleDir),
        vscode.Uri.file(path.join(extensionRoot, 'resources'))
      ]
    }
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schegent-wf-control-host-'));

  try {
    const html = await renderDashboardHtml({
      webview: panel.webview,
      extensionRoot,
      nonce: 'wf-control-nonce-' + Date.now().toString(36),
      toLocalUri: (fsPath) => vscode.Uri.file(fsPath),
      webviewBundleDir: bundleDir
    });

    assert.match(html, CSP_META_RE, 'dashboard HTML must carry a Content-Security-Policy <meta>');
    assert.ok(
      !/<(?:script|link)\b[^>]*\bcrossorigin\b/i.test(html),
      'dashboard HTML must not emit crossorigin attributes'
    );
    panel.webview.html = html;

    const bundleSource = readJavaScriptTree(bundleDir);
    assert.ok(bundleSource.length > 0, 'production webview JS bundle must be non-empty');
    for (const marker of WORKFLOW_CONTROL_BUNDLE_MARKERS) {
      assert.ok(
        bundleSource.includes(marker),
        `production webview bundle is missing workflow control marker '${marker}'`
      );
    }

    // Verify real disk-backed SQLite store bootstrap alongside workflow-control execution in Extension Host.
    const sqliteStore = new SqliteApplicationStore({
      databasePath: path.join(tmpDir, 'workflow-control-acceptance.db'),
      journalMode: 'wal'
    });
    try {
      const recordedVersion = Number(
        sqliteStore.writerConnection.scalar<string>(
          "SELECT meta_value FROM schema_meta WHERE meta_key = 'schema_version'"
        )
      );
      assert.ok(typeof sqliteStore.schemaVersion === 'number' && sqliteStore.schemaVersion >= 10);
      assert.equal(recordedVersion, sqliteStore.schemaVersion);
    } finally {
      sqliteStore.close();
    }

    // Host-process control admission, candidate-block command, Repeat & ForEach round-trip
    const clock = createInjectableControlClock();
    const ledgerStore = new ControlLedgerStore(createFixtureMemoryMemento());
    const fence = makeFixtureFence(1, 'host-test');
    const admission = new ControlAttemptAdmissionService({ ledgerStore, clock });
    const candidateExecutor = new CandidateBlockExecutor({
      ledgerStore,
      admissionService: admission,
      clock
    });
    const commandService = new ControlCommandService({ ledgerStore, clock });
    const repeatExecutor = new RepeatExecutor({ ledgerStore, clock });
    const forEachExecutor = new ForEachExecutor({ ledgerStore, clock });

    await admission.prepareRootLink({
      ledgerRunId: 'root-host-1',
      connectedRunId: 'root-host-1',
      rootWorkflowId: 'wf-host-acceptance',
      queueId: 'default',
      fence
    });
    await admission.activateRootLink({
      ledgerRunId: 'root-host-1',
      connectedRunId: 'root-host-1',
      fence
    });

    const invocationId = '44444444-4444-4444-8444-444444444444';
    const initBlock = await candidateExecutor.initializeCandidateBlock({
      rootRunId: 'root-host-1',
      workflowId: 'wf-host-acceptance',
      frameKey: 'frame-host-block',
      invocationId,
      nodeId: 'node-host-block',
      selectionPolicy: 'first-ready',
      candidates: [
        {
          candidateId: 'cand-primary',
          nodeId: 'node-cand-1',
          backend: 'claude',
          priority: 1,
          authoredOrder: 0,
          maxAttempts: 2
        },
        {
          candidateId: 'cand-fallback',
          nodeId: 'node-cand-2',
          backend: 'codex',
          priority: 2,
          authoredOrder: 1,
          maxAttempts: 2
        }
      ],
      fence
    });
    assert.equal(initBlock.ok, true);

    const cmdOutcome = await commandService.executeControlCommand({
      version: 1,
      commandId: '55555555-5555-4555-8555-555555555555',
      rootRunId: 'root-host-1',
      queueId: 'default',
      invocationId,
      expectedGeneration: 1,
      action: {
        kind: 'set-policy',
        availabilityPolicy: 'wait-for-selected'
      }
    });
    assert.equal(cmdOutcome.outcome, 'accepted');

    const postCmdRead = ledgerStore.read();
    const postCmdRoot = postCmdRead.ok ? lookupRecord(postCmdRead.ledger.roots, 'root-host-1') : undefined;
    const postCmdFence = postCmdRoot !== undefined ? postCmdRoot.fence : fence;

    const repeatInit = await repeatExecutor.initializeRepeatFrame({
      rootRunId: 'root-host-1',
      parentInvocationId: invocationId,
      workflowId: 'wf-host-acceptance',
      nodeId: 'node-repeat-host',
      control: resolveRepeatControlDefaults({
        version: 1,
        kind: 'repeat',
        maxIterations: 2,
        until: {
          version: 1,
          kind: 'typed',
          test: {
            left: { source: 'node-result', nodeId: 'node-repeat-host', fieldId: 'done' },
            operator: 'equals',
            right: true
          }
        },
        carry: [],
        onExhausted: 'fail'
      }),
      initialChildInvocationId: '66666666-6666-4666-8666-666666666661',
      initialBoundInputs: {},
      fence: postCmdFence
    });
    assert.equal(repeatInit.ok, true);
    assert.equal(repeatInit.frame?.kind, 'repeat');

    const forEachInit = await forEachExecutor.initializeForEachFrame({
      rootRunId: 'root-host-1',
      parentInvocationId: invocationId,
      parentWorkflowId: 'wf-host-acceptance',
      nodeId: 'node-foreach-host',
      control: {
        version: 1,
        kind: 'for-each',
        collection: { source: 'workflow-input', portId: 'items' },
        itemKeyField: 'id',
        itemInputPortId: 'item',
        maxItems: 5,
        onItemError: 'stop'
      },
      collection: {
        version: 1,
        collectionRef: 'workflow-input:items',
        collectionSha256: 'a'.repeat(64),
        sourceBytes: 15,
        itemCount: 1,
        items: [
          {
            index: 0,
            itemKey: 'item-1',
            itemObject: { id: 'item-1' },
            canonicalJson: '{"id":"item-1"}',
            byteLength: 15
          }
        ]
      },
      firstChildInvocationId: '77777777-7777-4777-8777-777777777771'
    });
    assert.equal(forEachInit.ok, true);

    const forEachSettle = await forEachExecutor.settleForEachItem({
      rootRunId: 'root-host-1',
      parentInvocationId: invocationId,
      nodeId: 'node-foreach-host',
      itemIndex: 0,
      childInvocationId: '77777777-7777-4777-8777-777777777771',
      childStatus: 'completed',
      childResultValid: true
    });
    assert.equal(forEachSettle.ok, true);
    assert.equal(forEachSettle.action, 'completed');

    const loaded = ledgerStore.read();
    assert.equal(loaded.ok, true);
    const rootState = lookupRecord(loaded.ledger.roots, 'root-host-1');
    assert.ok(rootState, 'root control state must be persisted in ControlLedgerStore');
    assert.ok(Object.keys(rootState.framesByKey).length >= 3, 'candidate, repeat, and for-each frames must persist');
  } finally {
    panel.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
