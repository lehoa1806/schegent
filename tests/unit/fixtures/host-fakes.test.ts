import { describe, expect, it } from 'vitest';
import {
  FakeMemento,
  createFakeNotifier,
  createFakeStatusBar,
  createFakeWorkspaceLock
} from '../../fixtures/host-fakes';

describe('L151 — typed shared host fakes (no unsafe casts)', () => {
  it('createFakeStatusBar wraps a real SchegentStatusBar and records updates/disposal', () => {
    const { statusBar, item, updateSpy, disposeSpy } = createFakeStatusBar();
    expect(item.text).toBe('schegent: idle');
    expect(item.show).toHaveBeenCalledTimes(1);

    statusBar.update('run-1', { kind: 'running', phase: 'implement', iteration: 1 });
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(item.text).toBe('schegent: implement');

    statusBar.dispose();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(item.dispose).toHaveBeenCalledTimes(1);
  });

  it('createFakeNotifier records info, warn (with action choice), and error notifications', async () => {
    const { notifier, infos, warnings, errors, infoSpy, warnSpy, errorSpy } = createFakeNotifier({
      onWarn: (_msg, ...items) => items.at(0)
    });

    notifier.info('started');
    const choice = await notifier.warn('retry?', 'Retry', 'Cancel');
    notifier.error('boom');

    expect(infos).toEqual(['started']);
    expect(warnings).toEqual(['retry?']);
    expect(errors).toEqual(['boom']);
    expect(choice).toBe('Retry');
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('createFakeWorkspaceLock provides a real WorkspaceLockManager with ManualClock/ManualScheduler', async () => {
    const { lock, scheduler, tryAcquireSpy, releaseSpy } = createFakeWorkspaceLock({
      ownerId: 'window-a'
    });
    expect(lock.id).toBe('window-a');

    const acquired = await lock.tryAcquire();
    expect(acquired.acquired).toBe(true);
    expect(tryAcquireSpy).toHaveBeenCalledTimes(1);
    expect(scheduler.intervals.length).toBeGreaterThan(0);

    await lock.release();
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(scheduler.intervals.length).toBe(0);
  });

  it('re-exports the canonical FakeMemento from ownership-harness', async () => {
    const memento = new FakeMemento();
    expect(memento.get<string>('k')).toBeUndefined();
    await memento.update('k', 'v');
    expect(memento.get<string>('k')).toBe('v');
    await memento.update('k', undefined);
    expect(memento.get<string>('k')).toBeUndefined();
  });
});
