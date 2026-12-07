import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';
import StorageAuthorityPanel from '../StorageAuthorityPanel.svelte';
import type { StorageAuthorityDiagnostics } from '../../../../src/contracts/sqlite-store/schema-types';
import type { ReadStorageDetailsResponse } from '../../lib/messages';

const mockRequestStorageDetails = vi.fn<() => Promise<ReadStorageDetailsResponse>>();

vi.mock('../../lib/storage-details-ipc', () => ({
  requestStorageDetails: () => mockRequestStorageDetails()
}));

function makeAuthority(overrides: Partial<StorageAuthorityDiagnostics>): StorageAuthorityDiagnostics {
  return {
    mode: 'sqlite-primary',
    scopeId: 'scope-abc',
    cutoverAt: 1_700_000_000_000,
    reason: null,
    corruptKvKeys: [],
    overDepthTerminalIntentCount: 0,
    integrity: {
      status: 'passed',
      shutdownStateAtOpen: 'clean',
      checkedAt: 1_700_000_001_000,
      offloaded: true,
      reason: null
    },
    ...overrides
  };
}

describe('StorageAuthorityPanel (FR-R9-02)', () => {
  beforeEach(() => {
    mockRequestStorageDetails.mockReset();
  });

  it.each([
    ['pre-cutover', 'Pre-cutover legacy Memento'],
    ['sqlite-primary', 'SQLite primary (read/write)'],
    ['sqlite-readonly', 'SQLite read-only snapshot'],
    ['sqlite-unavailable-post-cutover', 'SQLite unavailable (fail-closed)']
  ] as const)('renders authority mode %s distinctly', async (mode, expectedLabel) => {
    const authority = makeAuthority({
      mode,
      reason: mode === 'sqlite-primary' ? null : `reason-${mode}`,
      corruptKvKeys: mode === 'sqlite-primary' ? ['schegent.watchdog'] : [],
      overDepthTerminalIntentCount: mode === 'sqlite-readonly' ? 2 : 0
    });
    mockRequestStorageDetails.mockResolvedValueOnce({
      ok: false,
      refusal: { code: 'unavailable', message: 'not attached' },
      authority
    });

    const { findByTestId, getByTestId } = render(StorageAuthorityPanel);
    const chip = await findByTestId('storage-authority-mode');
    expect(chip.getAttribute('data-mode')).toBe(mode);
    expect(chip.textContent).toContain(expectedLabel);
    if (mode !== 'sqlite-primary') {
      expect(getByTestId('storage-authority-reason').textContent).toContain(`reason-${mode}`);
    }
    if (mode === 'sqlite-primary') {
      expect(getByTestId('storage-authority-corrupt-kv').textContent).toContain('1 (schegent.watchdog)');
    }
    if (mode === 'sqlite-readonly') {
      expect(String(getByTestId('storage-authority-over-depth').textContent).trim()).toBe('2');
    }
    expect(getByTestId('storage-authority-integrity').textContent).toContain('passed');
  });

  it('handles unavailable authority and refreshes on button click', async () => {
    mockRequestStorageDetails
      .mockResolvedValueOnce({
        ok: false,
        refusal: { code: 'unavailable', message: 'offline' }
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          pressure: {} as never,
          page: {} as never,
          authority: makeAuthority({
            integrity: {
              status: 'failed',
              shutdownStateAtOpen: 'dirty',
              checkedAt: 1_700_000_002_000,
              offloaded: true,
              reason: 'quick_check(1)'
            }
          })
        }
      });

    const { findByTestId, getByTestId } = render(StorageAuthorityPanel);
    await findByTestId('storage-authority-unavailable');

    await fireEvent.click(getByTestId('storage-authority-refresh'));
    const chip = await findByTestId('storage-authority-mode');
    expect(chip.getAttribute('data-mode')).toBe('sqlite-primary');
    expect(getByTestId('storage-authority-integrity').textContent).toContain('quick_check(1)');
  });
});
