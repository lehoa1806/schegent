/**
 * L151 — shared, strongly-typed host fakes for status bar, notifier, and workspace lock,
 * alongside the canonical `FakeMemento`, `ManualClock`, and `ManualScheduler` re-exports from
 * `tests/fixtures/state/ownership-harness.ts`.
 *
 * Every fake constructs the real production class over a typed in-memory port instead of casting
 * a partial object literal with `as unknown as ...`, so interface changes fail at compile time.
 */
import { vi, type MockInstance } from 'vitest';
import { WorkspaceLockManager } from '../../src/state/lock';
import { WorkspaceStateStore } from '../../src/state/workspace-state';
import { Notifier, type NotificationApi } from '../../src/ui/notifications';
import { SchegentStatusBar, type StatusBarItemLike } from '../../src/ui/status-bar';
import { FakeMemento, ManualClock, ManualScheduler } from './state/ownership-harness';

export { FakeMemento, ManualClock, ManualScheduler };

export interface FakeStatusBarHandle {
  readonly statusBar: SchegentStatusBar;
  readonly item: StatusBarItemLike & {
    readonly show: ReturnType<typeof vi.fn<() => void>>;
    readonly hide: ReturnType<typeof vi.fn<() => void>>;
    readonly dispose: ReturnType<typeof vi.fn<() => void>>;
  };
  readonly updateSpy: MockInstance<SchegentStatusBar['update']>;
  readonly disposeSpy: MockInstance<SchegentStatusBar['dispose']>;
}

/** Build a real `SchegentStatusBar` over an in-memory `StatusBarItemLike` with spies. */
export function createFakeStatusBar(): FakeStatusBarHandle {
  const item: FakeStatusBarHandle['item'] = {
    text: '',
    tooltip: undefined,
    command: undefined,
    show: vi.fn<() => void>(),
    hide: vi.fn<() => void>(),
    dispose: vi.fn<() => void>()
  };
  const statusBar = new SchegentStatusBar(item);
  const updateSpy = vi.spyOn(statusBar, 'update');
  const disposeSpy = vi.spyOn(statusBar, 'dispose');
  return { statusBar, item, updateSpy, disposeSpy };
}

export interface FakeNotifierHandle {
  readonly notifier: Notifier;
  readonly api: NotificationApi;
  readonly infos: string[];
  readonly warnings: string[];
  readonly errors: string[];
  readonly infoSpy: MockInstance<Notifier['info']>;
  readonly warnSpy: MockInstance<Notifier['warn']>;
  readonly errorSpy: MockInstance<Notifier['error']>;
}

/** Build a real `Notifier` over a recording `NotificationApi` with spies and zero unsafe casts. */
export function createFakeNotifier(options?: {
  readonly onWarn?: (message: string, ...items: string[]) => string | undefined;
}): FakeNotifierHandle {
  const infos: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const api: NotificationApi = {
    showInformationMessage: (message: string) => {
      infos.push(message);
      return Promise.resolve(undefined);
    },
    showWarningMessage: (message: string, ...items: string[]) => {
      warnings.push(message);
      return Promise.resolve(options?.onWarn ? options.onWarn(message, ...items) : undefined);
    },
    showErrorMessage: (message: string) => {
      errors.push(message);
      return Promise.resolve(undefined);
    }
  };
  const notifier = new Notifier(api);
  const infoSpy = vi.spyOn(notifier, 'info');
  const warnSpy = vi.spyOn(notifier, 'warn');
  const errorSpy = vi.spyOn(notifier, 'error');
  return { notifier, api, infos, warnings, errors, infoSpy, warnSpy, errorSpy };
}

export interface FakeWorkspaceLockHandle {
  readonly lock: WorkspaceLockManager;
  readonly store: WorkspaceStateStore;
  readonly clock: ManualClock;
  readonly scheduler: ManualScheduler;
  readonly tryAcquireSpy: MockInstance<WorkspaceLockManager['tryAcquire']>;
  readonly releaseSpy: MockInstance<WorkspaceLockManager['release']>;
  readonly heartbeatSpy: MockInstance<WorkspaceLockManager['heartbeat']>;
}

/**
 * Build a real `WorkspaceLockManager` backed by a `ManualClock` and `ManualScheduler`
 * (no real `setInterval` timers) with spies on its lifecycle methods.
 */
export function createFakeWorkspaceLock(options?: {
  readonly store?: WorkspaceStateStore;
  readonly ownerId?: string;
  readonly clock?: ManualClock;
  readonly scheduler?: ManualScheduler;
}): FakeWorkspaceLockHandle {
  const store = options?.store ?? new WorkspaceStateStore(new FakeMemento());
  const ownerId = options?.ownerId ?? 'test-window';
  const clock = options?.clock ?? new ManualClock();
  const scheduler = options?.scheduler ?? new ManualScheduler();
  const lock = new WorkspaceLockManager(store, ownerId, clock, scheduler);
  const tryAcquireSpy = vi.spyOn(lock, 'tryAcquire');
  const releaseSpy = vi.spyOn(lock, 'release');
  const heartbeatSpy = vi.spyOn(lock, 'heartbeat');
  return { lock, store, clock, scheduler, tryAcquireSpy, releaseSpy, heartbeatSpy };
}
