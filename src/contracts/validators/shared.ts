import type { SidebarCommand } from '../sidebar-ipc';
export {
  CORRELATION_ID_MAX,
  QUEUE_ID_MAX,
  hasUnexpectedKeys,
  isSafePathSegment
} from './primitives';

export interface IpcValidationError {
  readonly ok: false;
  readonly reason: string;
  readonly code?: string;
  readonly type?: string;
  readonly correlationId?: string;
}

export type IpcValidationResult =
  | { readonly ok: true; readonly command: SidebarCommand }
  | IpcValidationError;

export function ok(command: SidebarCommand): IpcValidationResult {
  return { ok: true, command };
}

export function fail(
  reason: string,
  extra: { code?: string; type?: string; correlationId?: string } = {}
): IpcValidationError {
  return { ok: false, reason, ...extra };
}
