// Feature 063 / FR-R3-150 (T1618) — inbound validator coverage for CMD_CLEAR_QUEUE
// and CMD_SET_CONFIRM_SUPPRESSION via the single production ingress `validateInboundMessage`.
import { describe, expect, it } from 'vitest';
import { validateInboundMessage } from '../../../src/contracts/runtime-validators';
import {
  CMD_CLEAR_QUEUE,
  CMD_SET_CONFIRM_SUPPRESSION
} from '../../../src/contracts/sidebar-ipc';

describe('FR-R3-150 (T1618) — CMD_CLEAR_QUEUE inbound validation', () => {
  it('accepts a well-formed payload', () => {
    expect(
      validateInboundMessage({
        type: CMD_CLEAR_QUEUE,
        correlationId: 'c-1',
        payload: { queueId: 'q-beta' }
      }).ok
    ).toBe(true);
  });

  it('rejects a missing payload at ingress', () => {
    expect(
      validateInboundMessage({ type: CMD_CLEAR_QUEUE, correlationId: 'c-1' }).ok
    ).toBe(false);
  });

  it('rejects foreign discriminators', () => {
    expect(
      validateInboundMessage({
        type: 'CMD_UNKNOWN_QUEUE_OP',
        correlationId: 'c-1',
        payload: { queueId: 'q-beta' }
      }).ok
    ).toBe(false);
  });

  it('rejects null, undefined, primitives, and arrays', () => {
    expect(validateInboundMessage(null).ok).toBe(false);
    expect(validateInboundMessage(undefined).ok).toBe(false);
    expect(validateInboundMessage('CMD_CLEAR_QUEUE').ok).toBe(false);
    expect(validateInboundMessage([]).ok).toBe(false);
  });
});

describe('Feature 063 — CMD_SET_CONFIRM_SUPPRESSION inbound validation', () => {
  it('accepts a well-formed payload', () => {
    expect(
      validateInboundMessage({
        type: CMD_SET_CONFIRM_SUPPRESSION,
        correlationId: 'c-1',
        payload: { actionKey: 'queue.clean-all', suppressed: true }
      }).ok
    ).toBe(true);
  });

  it('rejects missing payload', () => {
    expect(
      validateInboundMessage({
        type: CMD_SET_CONFIRM_SUPPRESSION,
        correlationId: 'c-1'
      }).ok
    ).toBe(false);
  });

  it('leaves closed ActionKey membership (including empty strings) to the handler while requiring a string', () => {
    expect(
      validateInboundMessage({
        type: CMD_SET_CONFIRM_SUPPRESSION,
        correlationId: 'c-1',
        payload: { actionKey: '', suppressed: true }
      }).ok
    ).toBe(true);
    expect(
      validateInboundMessage({
        type: CMD_SET_CONFIRM_SUPPRESSION,
        correlationId: 'c-1',
        payload: { suppressed: true }
      }).ok
    ).toBe(false);
  });

  it('rejects non-boolean suppressed values', () => {
    expect(
      validateInboundMessage({
        type: CMD_SET_CONFIRM_SUPPRESSION,
        correlationId: 'c-1',
        payload: { actionKey: 'queue.clean-all', suppressed: 'true' }
      }).ok
    ).toBe(false);
    expect(
      validateInboundMessage({
        type: CMD_SET_CONFIRM_SUPPRESSION,
        correlationId: 'c-1',
        payload: { actionKey: 'queue.clean-all', suppressed: 1 }
      }).ok
    ).toBe(false);
  });

  it('rejects non-string actionKey values', () => {
    expect(
      validateInboundMessage({
        type: CMD_SET_CONFIRM_SUPPRESSION,
        correlationId: 'c-1',
        payload: { actionKey: 42, suppressed: true }
      }).ok
    ).toBe(false);
  });

  it('rejects array payload', () => {
    expect(
      validateInboundMessage({
        type: CMD_SET_CONFIRM_SUPPRESSION,
        correlationId: 'c-1',
        payload: ['queue.clean-all', true]
      }).ok
    ).toBe(false);
  });

  it('rejects mismatched payload on another command discriminator', () => {
    expect(
      validateInboundMessage({
        type: 'CMD_SAVE_GENERAL_SETTINGS',
        correlationId: 'c-1',
        payload: { actionKey: 'queue.clean-all', suppressed: true }
      }).ok
    ).toBe(false);
  });
});
