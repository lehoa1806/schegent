import * as vscode from 'vscode';
import type { Disposable } from '../../state/workspace-state';
import type { SanitizedLogger } from '../../lib/logger';
import type { ProjectorHandle } from '../sidebar/projector-handle';
import {
  formatInvalidIpcMessageWarning,
  type InboundDispatch
} from '../sidebar/sidebar-view-provider';
import type { WorkflowSnapshot } from '../sidebar/snapshot';
import type { PhaseLogBatchPushMessage } from '../../contracts/sidebar-ipc';
import { isSnapshotResyncRequest } from '../../contracts/snapshot-bounds';
import { SnapshotTransport } from '../sidebar/snapshot-transport';
import { validateInboundMessage } from '../sidebar/ipc-validator';
import { generateNonce } from '../sidebar/csp';
import { cspPlaceholderHtml } from '../sidebar/html';
import { renderDashboardHtml } from './dashboard-html';
import { errorMessage } from '../../lib/errors';

export interface DashboardOpenOptions {
  readonly extensionRoot: string;
  readonly projector: ProjectorHandle;
  readonly dispatch: InboundDispatch;
  readonly logger: SanitizedLogger;
  readonly onDispose?: () => void;
  /** FR-R6-F07 — told the panel's visibility on open and on every view-state change. */
  readonly onVisibilityChange?: (visible: boolean) => void;
}

export class DashboardPanel {
  public static readonly viewType = 'schegent.dashboard';
  public static readonly title = 'Schegent Dashboard';
  private static currentPanel: DashboardPanel | null = null;

  private readonly panel: vscode.WebviewPanel;
  private readonly logger: SanitizedLogger;
  private readonly dispatch: InboundDispatch;
  private onDispose: (() => void) | undefined;
  private onVisibilityChange: ((visible: boolean) => void) | undefined;
  private projectorSub: Disposable | null = null;
  private readonly panelDisposables: vscode.Disposable[] = [];
  private latestSnapshot: WorkflowSnapshot | null = null;
  private readonly transport = new SnapshotTransport();
  private disposed = false;
  public readonly htmlReady: Promise<void>;

  public static open(opts: DashboardOpenOptions): DashboardPanel {
    if (DashboardPanel.currentPanel && !DashboardPanel.currentPanel.disposed) {
      if (opts.onDispose) {
        DashboardPanel.currentPanel.onDispose = opts.onDispose;
      }
      if (opts.onVisibilityChange) {
        DashboardPanel.currentPanel.onVisibilityChange = opts.onVisibilityChange;
      }
      DashboardPanel.currentPanel.panel.reveal();
      return DashboardPanel.currentPanel;
    }
    const bundleDir = `${opts.extensionRoot}/dist/webview`;
    const nonce = generateNonce();
    const panel = vscode.window.createWebviewPanel(
      DashboardPanel.viewType,
      DashboardPanel.title,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        localResourceRoots: [
          vscode.Uri.file(bundleDir),
          vscode.Uri.file(`${opts.extensionRoot}/resources`)
        ]
      }
    );
    DashboardPanel.currentPanel = new DashboardPanel(panel, nonce, opts);
    return DashboardPanel.currentPanel;
  }

  public static current(): DashboardPanel | null {
    return DashboardPanel.currentPanel;
  }

  public static __resetForTests(): void {
    if (DashboardPanel.currentPanel) {
      DashboardPanel.currentPanel.dispose();
    }
    DashboardPanel.currentPanel = null;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    nonce: string,
    opts: DashboardOpenOptions
  ) {
    this.panel = panel;
    this.logger = opts.logger;
    this.dispatch = opts.dispatch;
    this.onDispose = opts.onDispose;
    this.onVisibilityChange = opts.onVisibilityChange;

    panel.webview.html = cspPlaceholderHtml(panel.webview, nonce);
    this.htmlReady = renderDashboardHtml({
      webview: panel.webview,
      extensionRoot: opts.extensionRoot,
      nonce,
      toLocalUri: (fsPath: string) => vscode.Uri.file(fsPath)
    }).then(
      (html) => {
        if (!this.disposed) {
          this.panel.webview.html = html;
          this.transport.forceFullResync();
          void this.postIfVisible();
        }
      },
      (err: unknown) => {
        this.logger.warn(`dashboard: renderDashboardHtml failed: ${errorMessage(err)}`);
      }
    );

    try {
      this.latestSnapshot = opts.projector.getCurrentSnapshot();
    } catch (err) {
      this.logger.warn(`dashboard: getCurrentSnapshot failed: ${errorMessage(err)}`);
    }

    this.projectorSub = opts.projector.subscribe((snapshot) => {
      this.latestSnapshot = snapshot;
      void this.postIfVisible();
    });

    this.panelDisposables.push(
      panel.onDidChangeViewState(() => {
        if (this.panel.visible) {
          this.transport.forceFullResync();
        }
        this.reportVisibility();
        void this.postIfVisible();
      }),
      panel.webview.onDidReceiveMessage((raw) => this.handleInbound(raw)),
      panel.onDidDispose(() => {
        this.dispose({ skipPanelDispose: true });
      })
    );

    this.reportVisibility();
    void this.postIfVisible();
  }

  private reportVisibility(): void {
    try {
      this.onVisibilityChange?.(this.panel.visible);
    } catch (err) {
      this.logger.debug(`dashboard: visibility listener threw: ${errorMessage(err)}`);
    }
  }

  private async postIfVisible(): Promise<void> {
    if (this.disposed) return;
    if (!this.panel.visible) return;
    if (!this.latestSnapshot) return;
    const prepared = this.transport.preparePost(this.latestSnapshot);
    try {
      const delivered = await this.panel.webview.postMessage(prepared.message);
      if (delivered === false) prepared.markFailed();
    } catch (err) {
      prepared.markFailed();
      this.logger.debug(`dashboard: postMessage failed: ${errorMessage(err)}`);
    }
  }

  private handleInbound(raw: unknown): void {
    if (this.disposed) return;
    if (isSnapshotResyncRequest(raw)) {
      this.transport.forceFullResync();
      void this.postIfVisible();
      return;
    }
    const result = validateInboundMessage(raw);
    if (!result.ok) {
      // Feature 020 BUG-001 T071: surface type + correlationId so a
      // future drop event can be attributed to the rejected command
      // without source-level inspection. Both fields pass through
      // `SanitizedLogger` unchanged (command names and UUID
      // correlation ids are not secret).
      //
      // FR-R3-102 (FR-037) — raised from `debug` to `warn`, for the reason stated at
      // the sibling site in `sidebar-view-provider.ts`: the default runtime log level
      // is INFO, so a trust-boundary rejection at `debug` was invisible to an
      // operator at default settings. The fields this comment already argued for were
      // being assembled and then filtered out.
      // Round 10 L014 — only log `type` when it is a known command name and
      // `correlationId` when it matches a bounded safe id, preventing log
      // line forgery or flooding from an untrusted webview message.
      this.logger.warn(formatInvalidIpcMessageWarning('dashboard', result));
      return;
    }
    void this.dispatch(result.command, (ack) => this.panel.webview.postMessage(ack));
  }

  /**
   * FR-R6-F07 (FR-004, FR-005) — post one phase-log batch to the dashboard webview.
   * Returns `false`, posting nothing, while the panel is hidden or disposed; the tail
   * session then suspends and replays from its last acknowledged position on reveal.
   * A post that fails after it was handed over is only logged: that batch is never
   * acknowledged (a documented limit). Closing the panel triggers `onDispose`, which releases any
   * dashboard-owned tail session with `webview-dispose`.
   */
  public postPhaseLogBatch(message: PhaseLogBatchPushMessage): boolean {
    if (this.disposed) return false;
    if (!this.panel.visible) return false;
    void this.panel.webview.postMessage(message).then(
      undefined,
      (err: unknown) =>
        this.logger.debug(
          `dashboard: phase-log postMessage failed: ${errorMessage(err)}`
        )
    );
    return true;
  }

  public dispose(opts: { skipPanelDispose?: boolean } = {}): void {
    if (this.disposed) return;
    this.disposed = true;
    this.transport.reset();
    this.projectorSub?.dispose();
    this.projectorSub = null;
    for (const sub of this.panelDisposables.splice(0)) {
      try {
        sub.dispose();
      } catch {
        /* listener disposal must not block panel teardown */
      }
    }
    if (DashboardPanel.currentPanel === this) {
      DashboardPanel.currentPanel = null;
    }
    const onDispose = this.onDispose;
    this.onDispose = undefined;
    this.onVisibilityChange = undefined;
    try {
      onDispose?.();
    } catch {
      /* disposal callbacks must not block panel teardown */
    }
    if (!opts.skipPanelDispose) {
      try {
        this.panel.dispose();
      } catch {
        /* panel may already be disposed */
      }
    }
  }
}
