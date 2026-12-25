// FR-R6-F05 (T025; AC-08, FR-020) — storage pressure.
//
// Over the target with only protected content, the report shows the pressure
// and the protected bytes, nothing is reclaimable, and no deletion target is
// planned: recovery dependencies are never evicted. Admission falls to the
// shared F02 pin-quota check and F03 backpressure.

import { describe, expect, it, vi } from 'vitest';
import type { StoragePressureReport } from '../../../src/contracts/artifact-lifecycle/lifecycle-types';
import { SQLITE_SCHEMA_CURRENT_VERSION } from '../../../src/contracts/sqlite-store/schema-types';
import type { ArtifactLifecycleService } from '../../../src/services/artifact-lifecycle';
import { CHECKPOINT_CLASS, lifecycleFixture, seedCheckpoint } from './lifecycle-fixture';

function report(service: ArtifactLifecycleService): StoragePressureReport {
  const result = service.getPressureReport();
  if (!result.ok) throw new Error(`pressure refused: ${result.refusal.code}`);
  return result.value;
}

describe('FR-R6-F05 storage pressure (FR-020)', () => {
  it('reports pressure with only protected content, plans no target, and defers to shared admission', () => {
    const fx = lifecycleFixture();
    const service = fx.build({ storageTargetBytes: 50, pinnedRunIds: new Set(['run-2']) });
    seedCheckpoint(service, fx.fs, 'art-held');
    seedCheckpoint(service, fx.fs, 'art-run', { ownerRunId: 'run-2' });
    service.addReference({ artifactId: 'art-held', ownerType: 'run', ownerId: 'run-1', purpose: 'active-recovery', protective: true });

    const value = report(service);
    expect(value.totalBytes).toBe(80);
    expect(value.overTarget).toBe(true);
    expect(value.targetBytes).toBe(50);
    expect(value.perClass).toEqual([
      { retentionClass: CHECKPOINT_CLASS, totalBytes: 80, reclaimableBytes: 0, protectedBytes: 80 }
    ]);
    expect(value.admission.behavior).toBe('shared-admission');
    expect(value.admission.evictsRecoveryDependencies).toBe(false);
    expect(value.admission.settlementReservePreserved).toBe(true);
    expect(value.admission.sharedAdmission).toContain('checkPinQuotaAdmission');
    expect(value.admission.sharedAdmission).toContain('backpressure');

    const preview = service.previewDeletion({});
    if (!preview.ok) throw new Error('preview refused');
    expect(preview.value.summary.affectedCount).toBe(0);
    expect(preview.value.summary.protectedCount).toBe(2);
    expect(preview.value.summary.protectedBytes).toBe(80);
    expect(fx.fs.unlinked).toEqual([]);
  });

  it('reclaims eligible content only when some is reclaimable', () => {
    const fx = lifecycleFixture();
    const service = fx.build({ storageTargetBytes: 50 });
    seedCheckpoint(service, fx.fs, 'art-free');
    seedCheckpoint(service, fx.fs, 'art-held');
    service.addReference({ artifactId: 'art-held', ownerType: 'run', ownerId: 'run-1', purpose: 'paused-recovery', protective: true });
    const value = report(service);
    expect(value.admission.behavior).toBe('reclaim-eligible-only');
    expect(value.perClass.at(0)).toMatchObject({ reclaimableBytes: 40, protectedBytes: 40 });
  });

  it('admits under the target and reports no target when none is configured', () => {
    const fx = lifecycleFixture();
    const under = fx.build({ storageTargetBytes: 1_000 });
    seedCheckpoint(under, fx.fs, 'art-free');
    expect(report(under)).toMatchObject({ overTarget: false, admission: { behavior: 'admit' } });
    expect(report(fx.build())).toMatchObject({ targetBytes: null, overTarget: false });
  });

  it('batches active protection checks in O(1) reference queries across many artifacts while preserving fail-closed semantics (Round 10 L170)', () => {
    const fx = lifecycleFixture();
    const service = fx.build({ storageTargetBytes: 100, pinnedRunIds: new Set(['run-pinned']) });
    fx.owners.set('run:run-unresolved', 'unresolved');

    for (let i = 0; i < 40; i += 1) {
      seedCheckpoint(service, fx.fs, `art-free-${i}`);
    }
    seedCheckpoint(service, fx.fs, 'art-protective');
    service.addReference({
      artifactId: 'art-protective',
      ownerType: 'run',
      ownerId: 'run-live',
      purpose: 'active-recovery',
      protective: true
    });
    seedCheckpoint(service, fx.fs, 'art-unresolved');
    service.addReference({
      artifactId: 'art-unresolved',
      ownerType: 'run',
      ownerId: 'run-unresolved',
      purpose: 'phase-context',
      protective: false
    });
    seedCheckpoint(service, fx.fs, 'art-released');
    service.addReference({
      artifactId: 'art-released',
      ownerType: 'run',
      ownerId: 'run-live',
      purpose: 'active-recovery',
      protective: true
    });
    service.releaseReference({
      artifactId: 'art-released',
      ownerType: 'run',
      ownerId: 'run-live',
      purpose: 'active-recovery',
      reason: 'owner-durable'
    });
    seedCheckpoint(service, fx.fs, 'art-pinned-run', { ownerRunId: 'run-pinned' });

    const allSpy = vi.spyOn(fx.conn, 'all');
    const scalarSpy = vi.spyOn(fx.conn, 'scalar');
    const value = report(service);

    // 44 artifacts * 40 bytes = 1760 bytes; 3 protected (protective, unresolved, pinned-run) = 120 bytes; 41 reclaimable = 1640 bytes.
    expect(value.totalBytes).toBe(44 * 40);
    expect(value.perClass).toEqual([
      {
        retentionClass: CHECKPOINT_CLASS,
        totalBytes: 44 * 40,
        reclaimableBytes: 41 * 40,
        protectedBytes: 3 * 40
      }
    ]);

    const refQueries = allSpy.mock.calls.filter(([sql]) => sql.includes('FROM artifact_references'));
    const schemaQueries = scalarSpy.mock.calls.filter(([sql]) => sql.includes('FROM schema_migrations'));
    const perArtifactLifecycleChecks = scalarSpy.mock.calls.filter(([sql]) =>
      sql.includes('SELECT 1 FROM artifact_lifecycle')
    );
    expect(refQueries).toHaveLength(1);
    expect(schemaQueries).toHaveLength(1);
    expect(perArtifactLifecycleChecks).toHaveLength(0);

    // Newer-build store fails closed in batched snapshot too.
    fx.conn.run(
      `INSERT INTO schema_migrations (version, name, checksum_sha256, applied_at_ms) VALUES (?, 'future', '00', 1)`,
      SQLITE_SCHEMA_CURRENT_VERSION + 1
    );
    const futureReport = report(service);
    expect(futureReport.perClass).toEqual([
      {
        retentionClass: CHECKPOINT_CLASS,
        totalBytes: 44 * 40,
        reclaimableBytes: 0,
        protectedBytes: 44 * 40
      }
    ]);
  });
});
