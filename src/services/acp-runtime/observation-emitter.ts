/**
 * FR-R6-F13 — builds and delivers the observations of one ACP connection.
 *
 * Each observation takes the next host receive sequence and the clock's time, with or without a
 * listener. A listener fault never reaches the protocol or a prompt outcome.
 *
 * Zero `vscode` imports.
 */
import type {
  AcpClock,
  AcpFailureReason,
  AcpObservation,
  AcpRateLimitInfo,
  AcpStopReason
} from '../../contracts/acp-runtime';
import type { AcpNormalizedEvent } from '../phase-log/acp-live-projection';
import type { AcpUsageUpdate } from '../usage-accounting/acp-usage-mapping';
import type { Attribution } from './session-state';

export type ObservationBody =
  | { readonly kind: 'turn-started'; readonly requestId: number }
  | { readonly kind: 'turn-completed'; readonly requestId: number; readonly stopReason: AcpStopReason }
  | { readonly kind: 'display'; readonly event: AcpNormalizedEvent }
  | { readonly kind: 'usage'; readonly usage: AcpUsageUpdate }
  | { readonly kind: 'rate-limit'; readonly rateLimitInfo: AcpRateLimitInfo }
  | { readonly kind: 'permission-requested'; readonly permissionRequestId: string }
  | { readonly kind: 'permission-resolved'; readonly permissionRequestId: string; readonly granted: boolean }
  | { readonly kind: 'turn-canceled'; readonly reason?: AcpFailureReason | 'cancelled' }
  | { readonly kind: 'turn-uncertain'; readonly reason: AcpFailureReason }
  | { readonly kind: 'transport-disconnected'; readonly reason: AcpFailureReason };

export class ObservationEmitter {
  private receiveSeq = 0;

  constructor(
    private readonly generation: number,
    private readonly clock: AcpClock,
    private readonly listener: ((observation: AcpObservation) => void) | undefined
  ) {}

  emit(sessionId: string, attribution: Attribution, build: (seq: number, at: string) => ObservationBody): void {
    this.receiveSeq += 1;
    const seq = this.receiveSeq;
    const at = this.clock.nowUtc();
    const observation: AcpObservation = {
      generation: this.generation,
      hostReceiveSeq: seq,
      observedAtUtc: at,
      origin: attribution.origin,
      acpSessionId: sessionId,
      turnId: attribution.turnId,
      attemptId: attribution.attemptId,
      binding: attribution.binding,
      ...build(seq, at)
    };
    if (this.listener === undefined) return;
    try {
      this.listener(observation);
    } catch {
      // An observer fault never reaches the protocol or the prompt outcome.
    }
  }
}
