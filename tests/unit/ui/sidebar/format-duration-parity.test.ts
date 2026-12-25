import { describe, expect, it } from 'vitest';
import { SIDEBAR_IPC_SCHEMA_VERSION } from '../../../../src/contracts/sidebar-ipc';
import { SCHEMA_VERSION as HOST_SNAPSHOT_VERSION } from '../../../../src/contracts/generated/snapshot-types';

describe('generated sidebar IPC and snapshot versions (FR-R7-05)', () => {
  it('preserves the distinct envelope and body version values', async () => {
    const { SCHEMA_VERSION: webviewSnapshotVersion } = await import(
      '../../../../webview-ui/src/lib/generated/snapshot-mirror.js'
    );
    expect(SIDEBAR_IPC_SCHEMA_VERSION).toBe(3);
    expect(HOST_SNAPSHOT_VERSION).toBe(4);
    expect(webviewSnapshotVersion).toBe(HOST_SNAPSHOT_VERSION);
  });
});
