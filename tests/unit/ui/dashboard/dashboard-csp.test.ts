import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderDashboardHtml } from '../../../../src/ui/dashboard/dashboard-html';
import { FORBIDDEN_TOKENS } from '../../../../src/ui/sidebar/csp';
import type { UriLike } from '../../../../src/ui/sidebar/html';

const cspSource = 'https://w.example.vscode-webview.net';

class FakeWebview {
  readonly cspSource = cspSource;
  asWebviewUri(local: UriLike): { toString(): string } {
    return { toString: () => `${this.cspSource}/${local.fsPath}` };
  }
}

const toLocalUri = (fsPath: string): UriLike => ({ fsPath, scheme: 'file' });

describe('Dashboard webview CSP', () => {
  it('emits the same strict CSP meta as the sidebar (no remote scripts, nonce required)', async () => {
    const nonce = 'a'.repeat(32);
    const html = await renderDashboardHtml({
      webview: new FakeWebview(),
      extensionRoot: '/nonexistent-dashboard-csp-test',
      nonce,
      toLocalUri,
      webviewBundleDir: '/nonexistent-dashboard-csp-test/dist'
    });
    expect(html).toMatch(/<meta\s+http-equiv=["']Content-Security-Policy["']/i);
    expect(html).toContain(`'nonce-${nonce}'`);
    expect(html).toContain(`default-src 'none'`);
    expect(html).toContain(`<meta property="csp-nonce" nonce="${nonce}"/>`);
    for (const token of FORBIDDEN_TOKENS) {
      expect(html, `forbidden token "${token}" present in dashboard HTML`).not.toContain(token);
    }
  });

  it('rejects callers that pass a non-Uri-shaped toLocalUri argument', async () => {
    await expect(
      renderDashboardHtml({
        webview: new FakeWebview(),
        extensionRoot: '/nonexistent',
        nonce: 'b'.repeat(32),
        toLocalUri: undefined as unknown as (fsPath: string) => UriLike,
        webviewBundleDir: '/nonexistent/dist'
      })
    ).rejects.toThrow(/toLocalUri/);
  });

  // Round 10 M066 — dashboard shares the sidebar's CSP nonce helper so
  // `<link rel="preload" as="script">` gets a nonce while non-script links stay untouched.
  it('injects nonce into rel=preload as=script and modulepreload links via shared helper (M066)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'schegent-dash-csp-'));
    try {
      const nonce = 'c'.repeat(32);
      writeFileSync(
        join(dir, 'dashboard.html'),
        [
          '<!doctype html><html><head>',
          '<link rel="preload" as="script" href="./chunk.js">',
          '<link rel="modulepreload" href="./mod.js">',
          '<link rel="stylesheet" href="./style.css">',
          '</head><body>',
          '<script type="module" src="/src/main.ts"></script>',
          '</body></html>'
        ].join(''),
        'utf8'
      );
      const html = await renderDashboardHtml({
        webview: new FakeWebview(),
        extensionRoot: dir,
        nonce,
        toLocalUri,
        webviewBundleDir: dir
      });
      expect(html).toMatch(new RegExp(`<link rel="preload" as="script" href="[^"]+chunk\\.js" nonce="${nonce}">`));
      expect(html).toMatch(new RegExp(`<link rel="modulepreload" href="[^"]+mod\\.js" nonce="${nonce}">`));
      expect(html).toMatch(/<link rel="stylesheet" href="[^"]+style\.css">/);
      expect(html).not.toMatch(/rel="stylesheet"[^>]*nonce=/);
      expect(html).toContain('dashboard.js');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rewrites /src/dashboard/main.ts to dashboard.js alongside /src/main.ts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'schegent-dash-entry-'));
    try {
      const nonce = 'd'.repeat(32);
      writeFileSync(
        join(dir, 'dashboard.html'),
        '<!doctype html><html><head></head><body><script type="module" src="/src/dashboard/main.ts"></script></body></html>',
        'utf8'
      );
      const html = await renderDashboardHtml({
        webview: new FakeWebview(),
        extensionRoot: dir,
        nonce,
        toLocalUri,
        webviewBundleDir: dir
      });
      expect(html).toContain('dashboard.js');
      expect(html).not.toContain('src/dashboard/main.ts');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
